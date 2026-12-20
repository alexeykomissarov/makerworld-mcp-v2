import { describe, expect, it } from "vitest";
import { availableSpools, matchFilaments } from "../../src/tools/filament-match.js";
import type { Spool } from "../../src/tools/filaments.js";

function spool(color = "#123456", grams = 100, extra: Partial<Spool> = {}): Spool {
  return {
    material: "PLA",
    colors: [color],
    remaining_g: grams,
    capacity_g: 1000,
    depleted: false,
    in_printer: false,
    vendor: "Acme",
    name: "Gloss",
    ...extra,
  };
}
function part(color = "#123456", grams = 10, type = "PLA") {
  return { color, usedG: String(grams), type };
}
const single = { instanceFilaments: [part()] };

describe("filament matching", () => {
  it("normalizes opaque colors and applies the reserve per spool with rounding", () => {
    const s = availableSpools([spool("#123456FF", 11)]);
    const result = matchFilaments(single, s, "exact", 10);
    expect(result?.assignments[0]).toMatchObject({ match: "exact", required_g: 11, used_g: 10 });
    expect(matchFilaments(single, s, "exact", 11)).toBeUndefined();
    expect(
      matchFilaments(single, availableSpools([spool("#123456", 6), spool("#123456", 6)]), "any", 0),
    ).toBeUndefined();
  });
  it("never substitutes a different material, depleted spool or unknown mass", () => {
    const all = [
      spool(undefined, 100, { material: "PLA-CF" }),
      spool(undefined, 100, { depleted: true }),
      spool(undefined, 100, { remaining_g: null }),
      spool(undefined, 0),
    ];
    expect(availableSpools(all, "pla")).toHaveLength(0);
    expect(matchFilaments(single, availableSpools(all), "any", 0)).toBeUndefined();
    expect(
      availableSpools([spool(), spool(undefined, 100, { in_printer: true })], undefined, true)[0]
        ?.spool_number,
    ).toBe(2);
  });
  it("labels color changes and does not treat a dual or translucent spool as opaque", () => {
    const near = availableSpools([spool("#12345a")]);
    expect(matchFilaments(single, near, "exact", 0)).toBeUndefined();
    expect(matchFilaments(single, near, "close", 0)?.assignments[0]?.match).toBe("close");
    for (const colors of [["#12345680"], ["#123456", "#FFFFFF"], ["#FFFFFF"], []]) {
      const available = availableSpools([spool(undefined, 100, { colors })]);
      expect(matchFilaments(single, available, "close", 0)).toBeUndefined();
      expect(matchFilaments(single, available, "any", 0)?.assignments[0]?.match).toBe("substitute");
    }
  });
  it("reserves the heavy spool for a second shade and never double-books", () => {
    const two = { instanceFilaments: [part("#010101", 5), part("#020202", 40)] };
    const s = availableSpools([spool("#010101", 80), spool("#030303", 12)]);
    expect(matchFilaments(two, s, "close", 10)?.assignments.map((a) => a.spool_number)).toEqual([2, 1]);
    expect(matchFilaments(two, s.slice(0, 1), "close", 10)).toBeUndefined();
    expect(
      matchFilaments(two, availableSpools([spool("#010101"), spool("#AAAAAA")]), "close", 0),
    ).toBeUndefined();
  });
  it("adds repeated colors across plates and budgets unexplained weight", () => {
    const plates = [{ filaments: [part()] }, { filaments: [part(), part("#FFFFFF")] }];
    const p = { weight: 33, extention: { modelInfo: { plates } } };
    const s = availableSpools([spool(), spool("#FFFFFF")]);
    const result = matchFilaments(p, s, "exact", 10);
    expect(result?.assignments.map((a) => [a.used_g, a.required_g])).toEqual([
      [20, 26],
      [10, 15],
    ]);
    expect(matchFilaments({ ...p, plateCnt: 3 }, s, "exact", 10)).toBeUndefined();
  });
  it("uses a single-color total but skips missing and ambiguous multi-color data", () => {
    const s = availableSpools([spool(), spool("#000000")]);
    const missing = { type: "PLA", color: "#123456" };
    expect(
      matchFilaments({ weight: 8, instanceFilaments: [missing] }, s, "close", 10)?.assignments[0]?.required_g,
    ).toBe(9);
    for (const instanceFilaments of [
      [],
      [missing],
      [{ type: "PLA", usedG: "10" }],
      [part("#000000"), missing],
    ]) {
      expect(matchFilaments({ instanceFilaments }, s, "any", 10)).toBeUndefined();
    }
    expect(matchFilaments({ ...single, materialColorCnt: 2 }, s, "close", 0)).toBeUndefined();
  });
});
