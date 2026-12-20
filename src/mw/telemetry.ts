/** On-demand Bambu Cloud status. The only request is the fixed pushall status query. */
import { TtlCache } from "../lib/cache.js";

type RecordValue = Record<string, unknown>;
function object(v: unknown): RecordValue {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as RecordValue) : {};
}
function array(v: unknown) {
  return Array.isArray(v) ? v.map(object) : [];
}
function index(v: unknown) {
  return (typeof v === "string" || typeof v === "number") && /^\d{1,3}$/.test(String(v)) ? Number(v) : null;
}
export function diameter(v: unknown) {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const n = Number(v);
  return n >= 0.1 && n <= 2 ? n : null;
}
function label(v: unknown) {
  return typeof v === "string" && /^[\w .+/-]{1,40}$/.test(v) ? v.trim() : null;
}

function readSlot(t: RecordValue, unit: number | null, occupied?: boolean) {
  const color = (v: unknown) =>
    typeof v === "string" && /^#?[\da-f]{6}([\da-f]{2})?$/i.test(v)
      ? `#${v.replace("#", "").toUpperCase()}`
      : null;
  const colors = (Array.isArray(t.cols) ? t.cols : []).map(color).filter((x): x is string => !!x);
  const primary = color(t.tray_color);
  if (!colors.length && primary) colors.push(primary);
  const material = label(t.tray_type) || null;
  const loaded = occupied ?? (material ? true : null);
  const percent = index(t.remain);
  const weight =
    typeof t.tray_weight === "string" || typeof t.tray_weight === "number" ? Number(t.tray_weight) : 0;
  return {
    ams_id: unit,
    slot_id: index(t.id),
    loaded,
    material: loaded ? material : null,
    colors: loaded ? colors : [],
    remaining_percent: loaded && percent !== null && percent <= 100 ? percent : null,
    capacity_g: loaded && Number.isFinite(weight) && weight > 0 ? weight : null,
  };
}

export function parseReport(raw: unknown) {
  const p = object(object(raw).print);
  const info = array(object(object(p.device).nozzle).info);
  const nozzles = info.flatMap((n) => {
    const id = index(n.id),
      mm = diameter(n.diameter);
    return (id === 0 || id === 1) && mm ? [{ id, diameter_mm: mm, type: label(n.type) }] : [];
  });
  const mm = diameter(p.nozzle_diameter);
  if (!nozzles.length && mm) nozzles.push({ id: 0, diameter_mm: mm, type: label(p.nozzle_type) });
  const a = object(p.ams);
  const bits =
    typeof a.tray_exist_bits === "string" && /^[0-9a-f]{1,16}$/i.test(a.tray_exist_bits)
      ? BigInt(`0x${a.tray_exist_bits}`)
      : null;
  const ams = Array.isArray(a.ams)
    ? array(a.ams).map((u) => {
        const id = index(u.id);
        const trays = array(u.tray);
        return {
          id,
          slots: trays.map((t) => {
            const slot = index(t.id);
            const present =
              bits != null && id != null && id < 16 && trays.length === 4 && slot != null && slot < 4
                ? Boolean(bits & (1n << BigInt(4 * id + slot)))
                : undefined;
            return readSlot(t, id, present);
          }),
        };
      })
    : null;
  const external = Array.isArray(p.vir_slot)
    ? array(p.vir_slot).filter((t) => [254, 255].includes(index(t.id) ?? -1))
    : p.vt_tray
      ? [object(p.vt_tray)]
      : [];
  if (!nozzles.length && !ams && !external.length) return;
  return {
    observed_at: new Date().toISOString(),
    nozzles,
    ams,
    external: external.map((t) => readSlot(t, null)),
  };
}
export type Snapshot = NonNullable<ReturnType<typeof parseReport>>;
export type Reports = Map<string, Snapshot>;
const recent = new TtlCache<Reports>(300_000, 20);

export function readReports(
  scope: string,
  uid: number,
  token: string,
  serials: string[],
  signal: AbortSignal,
) {
  const ids = [...new Set(serials.filter((s) => /^[A-Za-z0-9_-]{1,64}$/.test(s)))].sort();
  if (!ids.length || !Number.isSafeInteger(uid) || uid <= 0)
    return Promise.resolve(new Map<string, Snapshot>());
  return recent.getOrSet(
    JSON.stringify([scope, ids]),
    async (abort) => {
      const { connect } = await import("mqtt");
      const client = connect("mqtts://us.mqtt.bambulab.com:8883", {
        username: `u_${uid}`,
        password: token,
        clean: true,
        connectTimeout: 5000,
        reconnectPeriod: 0,
        rejectUnauthorized: true,
        protocolVersion: 4,
      });
      const topics = new Map(ids.map((id) => [`device/${id}/report`, id]));
      const out: Reports = new Map();
      return new Promise<Reports>((resolve) => {
        let done = false;
        const timer = setTimeout(finish, 8500);
        function finish() {
          if (done) return;
          done = true;
          clearTimeout(timer);
          abort.removeEventListener("abort", finish);
          client.end(true);
          resolve(out);
        }
        client.on("error", finish);
        client.once("close", finish);
        client.on("message", (topic, bytes, packet) => {
          const id = topics.get(topic);
          if (done || !id || packet.retain || bytes.length > 1024 * 1024) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(bytes.toString());
          } catch {
            return;
          }
          const report = parseReport(parsed);
          if (!report) return;
          const old = out.get(id);
          if (old) {
            if (!report.nozzles.length) report.nozzles = old.nozzles;
            report.ams ??= old.ams;
            if (!report.external.length) report.external = old.external;
          }
          out.set(id, report);
          if (ids.every((k) => out.get(k)?.ams && out.get(k)?.nozzles.length)) finish();
        });
        client.once("connect", () => {
          client.subscribe([...topics.keys()], (error, granted) => {
            if (error || done) return finish();
            for (const grant of granted ?? []) {
              const id = topics.get(grant.topic);
              if (id && grant.qos !== 128)
                client.publish(
                  `device/${id}/request`,
                  JSON.stringify({
                    pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 },
                  }),
                );
            }
          });
        });
        abort.addEventListener("abort", finish, { once: true });
        if (abort.aborted) finish();
      });
    },
    signal,
  );
}
