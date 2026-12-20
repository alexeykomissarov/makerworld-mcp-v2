import * as z from "zod/v4";
import { fold } from "../lib/text.js";
import { MakerWorldApiError, type MakerWorldClient } from "../mw/client.js";
import { diameter, type Reports, type Snapshot } from "../mw/telemetry.js";
import type { Instance } from "../mw/types.js";
import { requireAccount } from "./account.js";
import { type AvailableSpool, availableSpools } from "./filament-match.js";
import { type Mounts, readInventory, type Spool } from "./filaments.js";
import { toolInput } from "./input.js";
import { InputError, READ, safe, type ToolEnv, text } from "./util.js";

const bind = z.object({
  devices: z.array(
    z.object({
      dev_id: z.string().min(1),
      dev_product_name: z.string().nullish(),
      dev_model_name: z.string().nullish(),
      online: z.boolean().nullish(),
      nozzle_diameter: z.union([z.number(), z.string()]).nullish(),
    }),
  ),
});
const configured = z.object({
  model: z.string().trim().min(1).max(64),
  nozzles: z.array(z.number().min(0.1).max(2)).min(1),
  ams_slots: z.number().int().min(0).max(32).optional(),
});

type Tray = Snapshot["external"][number];
interface Printer {
  number: number;
  model: string;
  source: "cloud" | "configured" | "manual";
  online: boolean | null;
  installed_nozzles: Snapshot["nozzles"];
  nozzle_source: "report" | "cloud" | "unknown";
  available_nozzles_mm: number[];
  ams_slots: number | null;
  ams: Snapshot["ams"];
  external: Tray[];
  observed_at: string | null;
  library_slots: {
    spool_number: number;
    ams_id: string;
    slot_id: string;
    material?: string;
    colors: string[];
    remaining_g: number | null;
  }[];
}
function manual(model: string): Printer {
  return {
    number: 0,
    model,
    source: "manual",
    online: null,
    installed_nozzles: [],
    nozzle_source: "unknown",
    available_nozzles_mm: [],
    ams_slots: null,
    ams: null,
    external: [],
    observed_at: null,
    library_slots: [],
  };
}

export async function readHardware(c: MakerWorldClient, signal: AbortSignal, profile?: string) {
  const mounts: Mounts = new Map();
  const warnings: string[] = [];
  const inventory = await readInventory(c, signal, mounts).catch((error) => {
    signal.throwIfAborted();
    if (error instanceof MakerWorldApiError && [401, 429].includes(error.status)) throw error;
    mounts.clear();
    warnings.push("Filament inventory unavailable.");
    return [];
  });
  let devices: z.infer<typeof bind>["devices"] = [];
  let cloudCount: number | null = null;
  try {
    devices = bind.parse(await c.boundPrinters(signal)).devices;
    cloudCount = devices.length;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof MakerWorldApiError && [401, 429].includes(error.status)) throw error;
    warnings.push("Cloud printer list unavailable.");
  }

  let reports: Reports = new Map();
  try {
    reports = await c.printerReports(
      devices.filter((d) => d.online === true).map((d) => d.dev_id),
      signal,
    );
  } catch {
    signal.throwIfAborted();
  }
  const printers = devices.map((d, i): Printer => {
    const report = reports.get(d.dev_id);
    const mm = diameter(d.nozzle_diameter);
    const nozzles = report?.nozzles.length
      ? report.nozzles
      : mm
        ? [{ id: 0, diameter_mm: mm, type: null }]
        : [];
    const ams = report?.ams ?? null;
    const library_slots: Printer["library_slots"] = [];
    for (const [number, mount] of mounts) {
      if (mount.device !== d.dev_id) continue;
      const s = inventory[number - 1]!;
      const clean = (v: string) => (/^-?\d{1,3}$/.test(v) ? v : "");
      library_slots.push({
        spool_number: number,
        ams_id: clean(mount.ams),
        slot_id: clean(mount.slot),
        material: s.material,
        colors: s.colors,
        remaining_g: s.remaining_g,
      });
    }
    const model = (d.dev_product_name || d.dev_model_name || "unknown").replace(/^Bambu Lab +/i, "").trim();
    return {
      ...manual(model),
      number: i + 1,
      source: "cloud",
      online: d.online ?? null,
      installed_nozzles: nozzles,
      nozzle_source: report?.nozzles.length ? "report" : mm ? "cloud" : "unknown",
      ams_slots: ams?.every((u) => u.slots.length > 0) ? ams.reduce((n, u) => n + u.slots.length, 0) : null,
      ams,
      external: report?.external ?? [],
      observed_at: report?.observed_at ?? null,
      library_slots,
    };
  });
  if (printers.some((p) => !p.observed_at))
    warnings.push("Printer report unavailable for some devices. Cloud records may be stale.");
  if (printers.some((p) => p.observed_at && (!p.installed_nozzles.length || p.ams_slots == null)))
    warnings.push("Partial printer report. Check missing nozzle or AMS data before printing.");
  if (!printers.length && profile) {
    try {
      const preset = configured.parse(JSON.parse(profile));
      printers.push({
        ...manual(preset.model),
        number: 1,
        source: "configured",
        available_nozzles_mm: preset.nozzles,
        ams_slots: preset.ams_slots ?? null,
      });
      warnings.push("Using configured equipment. Installed nozzle and slot contents are unverified.");
    } catch {
      throw new InputError("Invalid MW_PRINTER_PROFILE configuration.");
    }
  }
  if (!printers.length) warnings.push("No printer detected. Hardware compatibility is unverified.");
  return { printers, inventory, cloudCount, warnings };
}

export function registerPrinters(env: ToolEnv) {
  env.server.registerTool(
    "list_my_printers",
    {
      title: "List my printers and loaded filaments",
      description:
        "MakerWorld: list bound Bambu Lab printers, nozzle diameters, AMS slots and loaded materials. Report data can be up to five minutes old. Configured equipment is shown separately when no cloud device is found.",
      inputSchema: toolInput(z.object({})),
      annotations: READ,
    },
    safe(async (_, ctx) => {
      const { printers, cloudCount, warnings } = await readHardware(
        requireAccount(env.client()),
        ctx.mcpReq.signal,
        env.config.printerProfile,
      );
      const lines = [`Cloud printers: ${cloudCount ?? "unknown"}.`, ...warnings];
      for (const p of printers) {
        lines.push(
          `#${p.number} ${p.model} (${p.source}, ${p.online == null ? "status unknown" : p.online ? "online" : "offline"}). Installed nozzles: ${p.installed_nozzles.map((n) => `${n.diameter_mm} mm`).join(", ") || "unknown"}. AMS slots: ${p.ams_slots ?? "unknown"}.`,
        );
        if (p.available_nozzles_mm.length)
          lines.push(`Available nozzles (mm): ${p.available_nozzles_mm.join(", ")}`);
        for (const s of [...(p.ams ?? []).flatMap((u) => u.slots), ...p.external])
          lines.push(
            `${s.ams_id == null ? "External" : `AMS ${s.ams_id}`} slot ${s.slot_id ?? "?"}: ${s.loaded === false ? "empty" : (s.material ?? "unknown")} ${s.colors.join("/")} ${s.remaining_percent == null ? "" : `${s.remaining_percent}%`}`,
          );
        for (const s of p.library_slots)
          lines.push(
            `Library #${s.spool_number}: AMS ${s.ams_id || "?"} slot ${s.slot_id || "?"}, ${s.material ?? "?"} ${s.colors.join("/")}`,
          );
      }
      return text(lines.join("\n"), { structuredContent: { cloud_count: cloudCount, printers, warnings } });
    }),
  );
}

export function selectPrinters(printers: Printer[], model?: string) {
  if (!model) return printers.length ? printers : [manual("")];
  const found = printers.filter((p) => fold(p.model) === fold(model));
  return found.length ? found : [manual(model)];
}

export function compatibleNozzle(instance: Instance, p: Printer, requested?: number) {
  const info = instance.extention?.modelInfo;
  const compat = [
    info?.compatibility ?? instance.compatibility,
    ...(info?.otherCompatibility ?? instance.otherCompatibility ?? []),
  ];
  const allowed = p.installed_nozzles.length
    ? p.installed_nozzles.map((n) => n.diameter_mm)
    : p.available_nozzles_mm;
  if (!p.model && !requested) return { mm: null, preference: 0 };
  for (const mm of allowed.length ? allowed : [requested]) {
    if (requested && mm !== requested) continue;
    const hit = compat.find(
      (c) =>
        c &&
        (!p.model || [c.devModelName, c.devProductName].some((n) => n && fold(n) === fold(p.model))) &&
        (!mm || diameter(c.nozzleDiameter) === mm),
    );
    if (hit)
      return { mm: diameter(hit.nozzleDiameter), preference: mm ? Math.max(0, allowed.indexOf(mm)) : 0 };
  }
}

// A second plan uses only physical slots. An unlinked slot may be a spool already
// counted in the library, so never combine those estimates with loose stock.
export function spoolPlans(
  p: Printer,
  inventory: Spool[],
  material?: string,
  loadedOnly = false,
  hasEquipment = false,
) {
  const stock = availableSpools(inventory, material);
  if (p.source === "manual" && !hasEquipment) return [stock.filter((s) => !loadedOnly || s.in_printer)];
  const slots = [...(p.ams ?? []).flatMap((u) => u.slots), ...p.external];
  const loaded: AvailableSpool[] = [];
  const linked = new Map<Tray, AvailableSpool>();
  for (const s of stock) {
    const mount = p.library_slots.find((m) => m.spool_number === s.spool_number);
    s.in_printer = false;
    if (!mount) continue;
    if (!p.observed_at) {
      s.in_printer = true;
      s.slot = `Recorded AMS ${mount.ams_id || "?"}/${mount.slot_id || "?"}`;
      continue;
    }
    const tray = slots.find(
      (t) =>
        t.slot_id != null &&
        String(t.slot_id) === mount.slot_id &&
        (t.ams_id == null || String(t.ams_id) === mount.ams_id),
    );
    if (!tray?.loaded || linked.has(tray) || tray.material?.toUpperCase() !== s.material.toUpperCase())
      continue;
    const rgba = (v: string) => v.toUpperCase().padEnd(9, "F");
    if (!tray.colors.length || tray.colors.map(rgba).join() !== s.colors.map(rgba).join()) continue;
    linked.set(tray, s);
  }
  for (const t of slots) {
    if (!t.loaded || !t.material || (material && material.toUpperCase() !== t.material.toUpperCase()))
      continue;
    const estimate =
      t.capacity_g != null && t.remaining_percent != null
        ? Math.floor((t.capacity_g * t.remaining_percent) / 100)
        : null;
    const s: AvailableSpool = linked.get(t) ?? {
      material: t.material,
      colors: t.colors,
      name: undefined,
      vendor: undefined,
      capacity_g: t.capacity_g,
      remaining_g: estimate ?? 0,
      in_printer: true,
      depleted: null,
      spool_number: 0,
    };
    s.in_printer = true;
    s.slot = `${t.ams_id == null ? "External" : `AMS ${t.ams_id}`}/${t.slot_id ?? "?"}`;
    if (estimate != null && estimate <= s.remaining_g) {
      s.remaining_g = estimate;
      s.weight_source = "slot_estimate";
    }
    if (s.remaining_g > 0) loaded.push(s);
  }
  return [stock.filter((s) => s.remaining_g > 0 && (!loadedOnly || s.in_printer)), loaded].filter(
    (plan) => plan.length,
  );
}
