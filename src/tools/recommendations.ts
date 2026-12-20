import * as z from "zod/v4";
import { fold } from "../lib/text.js";
import { MakerWorldApiError } from "../mw/client.js";
import { modelUrl, oneLine, profileSummary } from "../mw/mappers.js";
import type { DesignDetail, Instance } from "../mw/types.js";
import { requireAccount } from "./account.js";
import { resolvePrinter } from "./discovery.js";
import { availableSpools, colorMatch, matchFilaments } from "./filament-match.js";
import { readInventory } from "./filaments.js";
import { toolInput } from "./input.js";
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

function fits(i: Instance, printer: string) {
  const info = i.extention?.modelInfo;
  return [
    info?.compatibility ?? i.compatibility,
    ...(info?.otherCompatibility ?? i.otherCompatibility ?? []),
  ].some((c) => [c?.devProductName, c?.devModelName].some((n) => n && fold(n) === fold(printer)));
}

export function registerRecommendations(env: ToolEnv) {
  env.server.registerTool(
    "recommend_models",
    {
      title: "Find models for my filament spools",
      description:
        "MakerWorld: rank print profiles against the signed-in Bambu Lab filament inventory. Checks up to 10 designs per call, one best profile per design, with separate spool assignments, color substitutions and grams including reserve. Each option is independent.",
      annotations: READ,
      inputSchema: toolInput(input),
    },
    safe(async (a, ctx) => {
      if (a.model_ids && (a.query || a.offset))
        throw new InputError("Use model_ids alone or search with query and offset.");
      const c = requireAccount(env.client()),
        signal = ctx.mcpReq.signal;
      const spools = availableSpools(await readInventory(c, signal), a.material, a.loaded_only);
      if (!spools.length)
        return text(
          "No eligible spools with known remaining weight. Check list_my_filaments and your filters.",
          { structuredContent: { matches: [], checked: 0, next_offset: null } },
        );
      const reserve = a.reserve_percent ?? 10,
        mode = a.color_mode ?? "close";
      const offset = a.offset ?? 0;
      let ids = a.model_ids,
        next: number | null = null;
      if (!ids) {
        const page = await c.searchModels(
          {
            keyword: a.query,
            orderBy: a.query ? "score" : "hotScore",
            designType: 0,
            devModelNames: a.printer ? await resolvePrinter(c, a.printer, signal) : undefined,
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
          if (
            !instance.id ||
            (a.allow_ams === false && instance.needAms) ||
            (a.printer && !fits(instance, a.printer))
          )
            continue;
          profiles++;
          const match = matchFilaments(instance, spools, mode, reserve);
          if (!match) continue;
          const p = profileSummary(instance);
          options.push({
            ...match,
            profile_id: p.profile_id,
            profile_title: p.title,
            printer: a.printer ?? p.printer,
            print_time: p.print_time,
            needs_ams: p.needs_ams,
            rating: p.rating,
            ratings: p.ratings,
          });
        }
        const best = options.sort(
          (a, b) => a.worst - b.worst || (b.rating ?? 0) - (a.rating ?? 0) || a.weight_g - b.weight_g,
        )[0];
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
        .sort((a, b) => a.worst - b.worst)
        .slice(0, a.limit ?? 5)
        .map(({ worst, ...m }) => ({
          ...m,
          color_match: colorMatch(worst),
        }));
      const lines = [
        `Checked ${checked} designs, ${profiles} profiles. ${unavailable} unavailable. ${reserve}% extra per color. Each option uses the same inventory independently. Verify recorded weights and sliced usage before printing.`,
        next === null ? "" : `Next search page: offset ${next}.`,
        matches.length
          ? UNTRUSTED
          : "No verified match in this batch. Profiles require known materials, colors and weights.",
        ...matches.map((m, i) =>
          [
            `${i + 1}. ${m.title ?? m.model_id} · profile ${m.profile_id} ${m.profile_title ?? ""} · ${m.color_match} · ${m.weight_g} g`,
            [m.printer, m.print_time, m.needs_ams && "AMS", m.rating && `★ ${m.rating}`, m.license]
              .filter(Boolean)
              .join(" · "),
            ...m.assignments.map(
              (s) =>
                `${s.material} ${s.profile_color} → spool #${s.spool_number} ${s.spool_name ?? s.material} ${s.spool_colors.join("/") || "unknown color"} (${s.match}): ${s.used_g} g, require ${s.required_g} g, have ${s.remaining_g} g`,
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
