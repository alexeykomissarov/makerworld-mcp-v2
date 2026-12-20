import * as z from "zod/v4";
import { MakerWorldApiError } from "../mw/client.js";
import { modelUrl, oneLine, profileSummary } from "../mw/mappers.js";
import type { DesignDetail } from "../mw/types.js";
import { requireAccount } from "./account.js";
import { resolvePrinter } from "./discovery.js";
import { colorMatch, matchFilaments } from "./filament-match.js";
import { toolInput } from "./input.js";
import { compatibleNozzle, readHardware, selectPrinters, spoolPlans } from "./printers.js";
import { InputError, limitArg, offsetArg, READ, safe, type ToolEnv, text, UNTRUSTED } from "./util.js";

const input = z.object({
  query: z.string().trim().min(1).max(200).optional().describe("Search words. Omit for trending models."),
  model_ids: z
    .array(z.number().int().positive())
    .min(1)
    .max(10)
    .optional()
    .describe("Check these models instead of searching."),
  printer: z.string().trim().min(1).max(60).optional().describe("Printer model, e.g. P2S."),
  nozzle_mm: z.number().min(0.1).max(2).optional(),
  material: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .optional()
    .describe("Restrict all filaments to this material, e.g. PLA."),
  loaded_only: z.boolean().optional(),
  allow_ams: z.boolean().optional().describe("False excludes profiles marked as requiring AMS."),
  color_mode: z
    .enum(["exact", "close", "any"])
    .optional()
    .describe("Default close allows nearby RGB shades. Use any only if recoloring is acceptable."),
  reserve_percent: z
    .number()
    .int()
    .min(0)
    .max(100)
    .optional()
    .describe("Extra weight per color, default 10%."),
  limit: limitArg(10, 5),
  offset: offsetArg,
});

type Ranked = {
  worst: number;
  changes: number;
  preference: number;
  online: boolean | null;
  rating?: number | null;
  weight_g: number;
};
function rank(a: Ranked, b: Ranked) {
  return (
    a.worst - b.worst ||
    a.changes - b.changes ||
    a.preference - b.preference ||
    Number(b.online === true) - Number(a.online === true) ||
    (b.rating ?? 0) - (a.rating ?? 0) ||
    a.weight_g - b.weight_g
  );
}
export function registerRecommendations(env: ToolEnv) {
  env.server.registerTool(
    "recommend_models",
    {
      title: "Find models for my filament spools",
      description:
        "MakerWorld: match profiles to printers, nozzles, AMS and filament stock. Prefer loaded spools. Checks up to 10 designs per call, one best profile per design, with separate spool assignments, color substitutions and grams including reserve. Each option is independent.",
      annotations: READ,
      inputSchema: toolInput(input),
    },
    safe(async (a, ctx) => {
      if (a.model_ids && (a.query || a.offset))
        throw new InputError("Use model_ids alone or search with query and offset.");
      const c = requireAccount(env.client()),
        signal = ctx.mcpReq.signal;
      const { printers, inventory, warnings } = await readHardware(c, signal, env.config.printerProfile);
      const targets = selectPrinters(printers, a.printer).map((device) => ({
        device,
        plans: spoolPlans(device, inventory, a.material, a.loaded_only, printers.length > 0),
      }));
      if (a.printer && targets[0]?.device.source === "manual")
        warnings.push("Requested printer model has no matching equipment record.");
      if (!targets.some((t) => t.plans.some((plan) => plan.length)))
        return text(
          [
            ...warnings,
            "No eligible spools with known remaining weight. Check list_my_filaments and your filters.",
          ].join("\n"),
          { structuredContent: { warnings, matches: [], checked: 0, next_offset: null } },
        );
      const reserve = a.reserve_percent ?? 10,
        mode = a.color_mode ?? "close";
      const offset = a.offset ?? 0;
      let ids = a.model_ids,
        next: number | null = null;
      if (!ids) {
        const model = a.printer ?? (targets.length === 1 ? targets[0]?.device.model : undefined);
        const filter = model
          ? await resolvePrinter(c, model, signal).catch((e) => {
              if (!a.printer && e instanceof InputError) return undefined;
              throw e;
            })
          : undefined;
        const page = await c.searchModels(
          {
            keyword: a.query,
            orderBy: a.query ? "score" : "hotScore",
            designType: 0,
            devModelNames: filter,
            nozzleDiameters: a.nozzle_mm?.toString(),
            offset,
            limit: 10,
          },
          signal,
        );
        const hits = (page.hits ?? []).slice(0, 10);
        ids = hits.flatMap((h) => (h.id ? [h.id] : []));
        if (hits.length && (page.total != null ? offset + hits.length < page.total : hits.length === 10))
          next = offset + hits.length;
      }
      const candidates = [];
      let checked = 0,
        profiles = 0,
        unavailable = 0;
      for (const id of new Set(ids)) {
        let design: DesignDetail;
        try {
          design = await c.design(id, signal);
        } catch (e) {
          if (e instanceof MakerWorldApiError && e.status === 404) {
            unavailable++;
            continue;
          }
          throw e;
        }
        checked++;
        if (design.designType === 1 || design.isPrintable === false) continue;
        const options = [];
        for (const instance of design.instances ?? []) {
          if (!instance.id || (a.allow_ams === false && instance.needAms)) continue;
          profiles++;
          for (const { device, plans } of targets) {
            const nozzle = compatibleNozzle(instance, device, a.nozzle_mm);
            if (!nozzle || (instance.needAms && device.ams_slots === 0)) continue;
            for (const plan of plans) {
              const spools = instance.needAms
                ? plan
                    .map((s) => (s.slot?.startsWith("External") ? { ...s, in_printer: false } : s))
                    .filter((s) => !a.loaded_only || s.in_printer)
                : plan;
              const match = matchFilaments(instance, spools, mode, reserve);
              if (
                !match ||
                (instance.needAms && device.ams_slots != null && match.assignments.length > device.ams_slots)
              )
                continue;
              const p = profileSummary(instance);
              options.push({
                ...match,
                profile_id: p.profile_id,
                profile_title: p.title,
                printer: device.model || p.printer,
                printer_number: device.number || null,
                printer_source: device.source,
                online: device.online,
                nozzle_mm: nozzle.mm,
                nozzle_source: device.source === "configured" ? "configured" : device.nozzle_source,
                observed_at: device.observed_at,
                ams_slots: device.ams_slots,
                preference: nozzle.preference,
                changes: match.assignments.filter((s) => !s.in_printer).length,
                print_time: p.print_time,
                needs_ams: p.needs_ams,
                rating: p.rating,
                ratings: p.ratings,
              });
            }
          }
        }
        const best = options.sort(rank)[0];
        if (best)
          candidates.push({
            ...best,
            model_id: id,
            title: oneLine(design.title),
            license: design.license,
            url: `${modelUrl(id, design.slug)}#profileId-${best.profile_id}`,
          });
      }
      const matches = candidates
        .sort(rank)
        .slice(0, a.limit ?? 5)
        .map(({ worst, preference: _preference, ...m }) => ({
          ...m,
          color_match: colorMatch(worst),
        }));
      const lines = [
        ...warnings,
        `Checked ${checked} designs, ${profiles} profiles. ${unavailable} unavailable. ${reserve}% extra per color. Each option uses the same inventory independently. Verify recorded weights and sliced usage before printing.`,
        next === null ? "" : `Next search page: offset ${next}.`,
        matches.length
          ? UNTRUSTED
          : "No verified match in this batch. Profiles require known materials, colors and weights.",
        ...matches.map((m, i) =>
          [
            `${i + 1}. ${m.title ?? m.model_id} · profile ${m.profile_id} ${m.profile_title ?? ""} · ${m.color_match} · ${m.weight_g} g`,
            [
              m.printer,
              m.printer_number && `#${m.printer_number}`,
              m.nozzle_mm && `${m.nozzle_mm} mm (${m.nozzle_source})`,
              `${m.changes} spool changes`,
              m.print_time,
              m.needs_ams && "AMS",
              m.rating && `★ ${m.rating}`,
              m.license,
            ]
              .filter(Boolean)
              .join(" · "),
            ...m.assignments.map(
              (s) =>
                `${s.material} ${s.profile_color} → ${s.spool_number ? `spool #${s.spool_number}` : ""} ${s.slot ?? ""} ${s.spool_name ?? s.material} ${s.spool_colors.join("/") || "unknown color"} (${s.match}): ${s.used_g} g, require ${s.required_g} g, have ${s.remaining_g} g${s.weight_source ? " (estimated)" : ""}`,
            ),
            m.unallocated_g && `${m.unallocated_g} g unallocated, budgeted on every spool.`,
            m.url,
          ]
            .filter(Boolean)
            .join("\n"),
        ),
      ];
      return text(lines.filter(Boolean).join("\n\n"), {
        structuredContent: {
          warnings,
          checked,
          profiles,
          unavailable,
          reserve_percent: reserve,
          next_offset: next,
          matches,
        },
      });
    }),
  );
}
