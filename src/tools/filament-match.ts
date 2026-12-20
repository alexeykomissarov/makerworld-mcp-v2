import type { Instance } from "../mw/types.js";
import type { Spool } from "./filaments.js";

const colorLimits = { exact: 0, close: 48, any: Infinity };
export function colorMatch(distance: number) {
  return distance === 0 ? "exact" : distance <= colorLimits.close ? "close" : "substitute";
}

export type ColorMode = "exact" | "close" | "any";
export type AvailableSpool = Spool & {
  remaining_g: number;
  material: string;
  spool_number: number;
  slot?: string;
  weight_source?: string;
};

export function availableSpools(inventory: Spool[], material?: string, loadedOnly = false) {
  return inventory
    .map((s, i) => ({ ...s, spool_number: i + 1 }))
    .filter(
      (s): s is AvailableSpool =>
        !s.depleted &&
        s.remaining_g != null &&
        s.remaining_g > 0 &&
        !!s.material &&
        (!material || s.material.toUpperCase() === material.toUpperCase()) &&
        (!loadedOnly || s.in_printer === true),
    );
}

function rgba(value?: string) {
  if (!value || !/^#[a-f\d]{6}([a-f\d]{2})?$/i.test(value)) return;
  return value.toUpperCase().padEnd(9, "F");
}

type Need = { material: string; color: string; grams: number };

// Instance totals already cover all plates. Fall back to plate data only when complete.
function requirements(instance: Instance) {
  let parts = instance.instanceFilaments;
  if (!parts?.length) {
    const plates = instance.extention?.modelInfo?.plates;
    if (
      !plates?.length ||
      plates.length < (instance.plateCnt ?? 0) ||
      plates.some((p) => !p.filaments?.length)
    )
      return;
    parts = plates.flatMap((p) => p.filaments ?? []);
  }
  if (parts.length < Math.max(instance.materialColorCnt ?? 0, instance.materialCnt ?? 0)) return;
  const needs = new Map<string, Need>();
  for (const part of parts) {
    const material = part.type?.trim().toUpperCase();
    const color = rgba(part.color);
    const grams = Number(part.usedG) || (parts.length === 1 ? instance.weight : undefined);
    if (!material || !color || !grams || !Number.isFinite(grams) || grams <= 0) return;
    const key = material + color;
    const need = needs.get(key) ?? { material, color, grams: 0 };
    need.grams += grams;
    needs.set(key, need);
  }
  const rows = [...needs.values()];
  // A larger total can include unallocated purge material or rounding. Budget that
  // difference on every spool so even the worst allocation fits.
  const total = rows.reduce((sum, n) => sum + n.grams, 0);
  const extra = Math.max(0, (instance.weight ?? 0) - total);
  return { rows, extra, total: total + extra };
}

// Hex codes are nominal. Equal alpha is required even for close RGB matches.
// A dual-color spool cannot supply either of its component colors in isolation.
function distance(need: Need, spool: AvailableSpool) {
  const b = spool.colors.length === 1 ? rgba(spool.colors[0]) : undefined;
  if (!b || need.color.slice(7) !== b.slice(7)) return 512;
  return Math.hypot(
    ...[1, 3, 5].map(
      (i) => Number.parseInt(need.color.slice(i, i + 2), 16) - Number.parseInt(b.slice(i, i + 2), 16),
    ),
  );
}

// Rectangular Hungarian assignment. Greedy choice can strand the only spool
// heavy enough for the next color. Infinity means the pairing is forbidden.
function assign(cost: number[][]): number[] | undefined {
  const n = cost.length,
    m = cost[0]?.length ?? 0;
  if (!n || n > m) return;
  const u = new Float64Array(n + 1),
    v = new Float64Array(m + 1);
  const owner = new Int32Array(m + 1),
    prev = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    owner[0] = i;
    let j = 0;
    const best = new Float64Array(m + 1).fill(Infinity);
    const used = new Set<number>();
    do {
      used.add(j);
      const row = owner[j]!;
      let delta = Infinity,
        next = 0;
      for (let k = 1; k <= m; k++) {
        if (used.has(k)) continue;
        const value = cost[row - 1]![k - 1]! - u[row]! - v[k]!;
        if (value < best[k]!) {
          best[k] = value;
          prev[k] = j;
        }
        if (best[k]! < delta) {
          delta = best[k]!;
          next = k;
        }
      }
      if (!Number.isFinite(delta)) return;
      for (let k = 0; k <= m; k++) {
        if (used.has(k)) {
          u[owner[k]!]! += delta;
          v[k]! -= delta;
        } else best[k]! -= delta;
      }
      j = next;
    } while (owner[j]);
    while (j) {
      const k = prev[j]!;
      owner[j] = owner[k]!;
      j = k;
    }
  }
  const indexes: number[] = [];
  for (let j = 1; j <= m; j++) if (owner[j]) indexes[owner[j]! - 1] = j - 1;
  return indexes;
}

export function matchFilaments(
  instance: Instance,
  spools: AvailableSpool[],
  mode: ColorMode,
  reserve: number,
) {
  const needs = requirements(instance);
  if (!needs || needs.rows.length > 32 || needs.rows.length > spools.length) return;
  const maxDistance = colorLimits[mode];
  const required = needs.rows.map((n) => Math.ceil(((n.grams + needs.extra) * (100 + reserve)) / 100));
  const costs = needs.rows.map((n, i) =>
    spools.map((s) => {
      if (s.material.toUpperCase() !== n.material || s.remaining_g < required[i]!) return Infinity;
      const d = distance(n, s);
      if (d > maxDistance) return Infinity;
      // Prefer loaded spools, then greater remaining weight, when colors match equally.
      return d + (s.in_printer ? 0 : 0.001) + 0.001 / (1 + s.remaining_g);
    }),
  );
  const indexes = assign(costs);
  if (!indexes) return;
  let worst = 0;
  const assignments = needs.rows.map((n, i) => {
    const s = spools[indexes[i]!]!;
    const d = distance(n, s);
    worst = Math.max(worst, d);
    return {
      material: n.material,
      profile_color: n.color,
      used_g: n.grams,
      required_g: required[i]!,
      spool_number: s.spool_number || null,
      spool_name: s.name,
      spool_vendor: s.vendor,
      spool_colors: s.colors,
      remaining_g: s.remaining_g,
      in_printer: s.in_printer,
      slot: s.slot,
      weight_source: s.weight_source,
      match: colorMatch(d),
    };
  });
  return { assignments, weight_g: needs.total, unallocated_g: needs.extra, worst };
}
