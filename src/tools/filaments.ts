/** Read-only Bambu Lab Filament Manager inventory, separate from slicer presets and live AMS data. */
import * as z from "zod/v4";
import type { MakerWorldClient } from "../mw/client.js";
import { oneLine } from "../mw/mappers.js";
import { requireAccount } from "./account.js";
import { toolInput } from "./input.js";
import { limitArg, listResult, offsetArg, READ, safe, type ToolEnv } from "./util.js";

// Keep a strict selection of fields. The wire object also contains RFID, device IDs and free-form notes.
const spool = z.object({
  id: z.union([z.number(), z.string()]).nullish(),
  filamentVendor: z.string().nullish(),
  filamentType: z.string().nullish(),
  category: z.string().nullish(),
  filamentName: z.string().nullish(),
  colors: z.array(z.string()).nullish(),
  color: z.string().nullish(),
  netWeight: z.number().nullish(),
  totalNetWeight: z.number().nullish(),
  devId: z.string().nullish(),
  amsId: z.union([z.number(), z.string()]).nullish(),
  slotId: z.union([z.number(), z.string()]).nullish(),
  inPrinter: z.boolean().nullish(),
  depleted: z.boolean().nullish(),
});
const inventoryResponse = z.object({ hits: z.array(spool), total: z.number().int().nonnegative().nullish() });

function summary(s: z.infer<typeof spool>) {
  const colors = s.colors?.length ? s.colors : s.color ? [s.color] : [];
  return {
    vendor: oneLine(s.filamentVendor),
    material: oneLine(s.filamentType) ?? oneLine(s.category),
    name: oneLine(s.filamentName),
    colors: colors.filter((c) => /^#[\da-f]{6}([\da-f]{2})?$/i.test(c)),
    remaining_g: s.netWeight ?? null,
    capacity_g: s.totalNetWeight ?? null,
    in_printer: s.inPrinter ?? null,
    depleted: s.depleted ?? null,
  };
}

export type Spool = ReturnType<typeof summary>;

// The cloud can ignore limit/offset and return the entire inventory without a total.
// Only request another page if the service explicitly reports more rows.
export type Mounts = Map<number, { device: string; ams: string; slot: string }>;
export async function readInventory(client: MakerWorldClient, signal: AbortSignal, mounts?: Mounts) {
  const rows: Spool[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < 20; page++) {
    const result = inventoryResponse.safeParse(await client.myFilaments(rows.length, signal));
    if (!result.success) throw new Error("Unexpected Bambu Lab filament inventory response.");
    const { hits, total } = result.data;
    const before = rows.length;
    for (const hit of hits) {
      if (hit.id != null) {
        const id = String(hit.id);
        if (seen.has(id)) continue;
        seen.add(id);
      }
      rows.push(summary(hit));
      if (hit.inPrinter && hit.devId)
        mounts?.set(rows.length, {
          device: hit.devId,
          ams: String(hit.amsId ?? ""),
          slot: String(hit.slotId ?? ""),
        });
    }
    if (total == null || rows.length >= total) return rows;
    if (rows.length === before) break;
  }
  throw new Error("Bambu Lab returned an incomplete filament inventory. Try again later.");
}

export function registerFilamentTools(env: ToolEnv) {
  env.server.registerTool(
    "list_my_filaments",
    {
      title: "List my filament spools",
      description:
        "MakerWorld: read the signed-in Bambu Lab Filament Manager inventory with materials, RGB/RGBA colors, remaining grams and printer status. Cloud records may differ from actual weights or live AMS slots. Includes depleted spools.",
      inputSchema: toolInput(
        z.object({
          material: z
            .string()
            .trim()
            .min(1)
            .max(80)
            .optional()
            .describe("Exact material, ignoring case, e.g. PLA or PETG."),
          in_printer: z.boolean().optional().describe("Filter by recorded loading status."),
          limit: limitArg(100, 50),
          offset: offsetArg,
        }),
      ),
      annotations: READ,
    },
    safe(async (args, ctx) => {
      const inventory = await readInventory(requireAccount(env.client()), ctx.mcpReq.signal);
      const material = args.material?.toLowerCase();
      const matches = inventory.filter(
        (s) =>
          (!material || s.material?.toLowerCase() === material) &&
          (args.in_printer === undefined || s.in_printer === args.in_printer),
      );
      const { offset = 0, limit = 50 } = args;
      const items = matches.slice(offset, offset + limit);
      return listResult({
        noun: "filament spools",
        key: "spools",
        items,
        page: { offset, limit, raw: items.length, total: matches.length },
        prefix: "Bambu Lab cloud inventory (recorded weights). ",
        line: (s, i) =>
          `${i}. ${[
            s.vendor,
            s.name ?? s.material ?? "Unknown material",
            s.colors.join(" / "),
            s.remaining_g == null ? "weight unknown" : `${s.remaining_g} g remaining`,
            s.capacity_g == null ? undefined : `${s.capacity_g} g capacity`,
            s.in_printer == null ? undefined : s.in_printer ? "in printer" : "not loaded",
            s.depleted && "depleted",
          ]
            .filter(Boolean)
            .join(" · ")}`,
      });
    }),
  );
}
