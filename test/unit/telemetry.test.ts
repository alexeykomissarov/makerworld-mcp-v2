import { EventEmitter } from "node:events";
import { connect } from "mqtt";
import { describe, expect, it, vi } from "vitest";
import { parseReport, readReports } from "../../src/mw/telemetry.js";

vi.mock("mqtt", () => ({ connect: vi.fn() }));

describe("printer reports", () => {
  it("selects only installed nozzles, sanitizes AMS data and respects empty bits", () => {
    const tray = {
      id: "0",
      tray_type: "PLA",
      tray_color: "FFFF00FF",
      remain: "52",
      tray_weight: "1000",
      tray_uuid: "private",
    };
    const report = parseReport({
      print: {
        device: {
          nozzle: {
            info: [
              { id: 0, diameter: "0.4", type: "hardened_steel" },
              { id: 1, diameter: 0.6 },
              { id: 16, diameter: 0.2 },
            ],
          },
        },
        ams: {
          tray_exist_bits: "1",
          ams: [{ id: "0", sn: "private", tray: [tray, { ...tray, id: "1" }, { id: "2" }, { id: "3" }] }],
        },
        vir_slot: [{ ...tray, id: "254", remain: -1 }, { id: 3 }],
      },
    });
    expect(report?.nozzles.map((n) => n.diameter_mm)).toEqual([0.4, 0.6]);
    expect(report?.ams?.[0]?.slots[0]).toMatchObject({
      loaded: true,
      colors: ["#FFFF00FF"],
      capacity_g: 1000,
      remaining_percent: 52,
    });
    expect(report?.ams?.[0]?.slots[1]).toMatchObject({ loaded: false, material: null, colors: [] });
    expect(report?.external).toMatchObject([{ slot_id: 254, remaining_percent: null }]);
    expect(JSON.stringify(report)).not.toContain("private");
    expect(parseReport({ print: { nozzle_diameter: "??" } })).toBeUndefined();
    expect(
      parseReport({ print: { vt_tray: { tray_type: "PETG", cols: ["000000", "xxx"] } } })?.external[0]
        ?.colors,
    ).toEqual(["#000000"]);
  });
  it("isolates accounts, ignores retained or foreign data, asks only for status and releases the connection", async () => {
    const end = vi.fn();
    const subscribe = vi.fn(
      (topics: string[], cb: (error: null, grants: { topic: string; qos: number }[]) => void) =>
        cb(
          null,
          topics.map((topic) => ({ topic, qos: 0 })),
        ),
    );
    const publish = vi.fn();
    const client = Object.assign(new EventEmitter(), { end, subscribe, publish });
    vi.mocked(connect).mockReturnValue(client as never);
    const signal = new AbortController().signal;
    const read = (scope: string) => readReports(scope, 123, "test", ["abc", "abc", "+"], signal);
    const result = read("first");
    await vi.waitFor(() => expect(client.listenerCount("connect")).toBe(1));
    client.emit("connect");
    expect(subscribe.mock.calls[0]?.[0]).toEqual(["device/abc/report"]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0]).toBe("device/abc/request");
    expect(JSON.parse(publish.mock.calls[0]?.[1])).toMatchObject({ pushing: { command: "pushall" } });
    const send = (print: unknown, retain = false, id = "abc") =>
      client.emit("message", `device/${id}/report`, Buffer.from(JSON.stringify({ print })), { retain });
    send({ nozzle_diameter: "0.2", ams: { ams: [] } }, true);
    send({ nozzle_diameter: "0.2", ams: { ams: [] } }, false, "def");
    send({ nozzle_diameter: "0.4", nozzle_type: "stainless_steel" });
    send({ ams: { ams: [] } });
    expect((await result).get("abc")?.nozzles[0]?.diameter_mm).toBe(0.4);
    expect(end).toHaveBeenCalledWith(true);
    await read("first");
    expect(connect).toHaveBeenCalledTimes(1);
    const failure = read("second");
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    client.emit("error", new Error("offline"));
    expect((await failure).size).toBe(0);
    expect((await readReports("third", 123, "test", ["#"], signal)).size).toBe(0);
  });
});
