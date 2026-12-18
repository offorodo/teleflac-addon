// Backup window arithmetic in an IANA timezone (Asia/Kathmandu is UTC+05:45, so offsets are never assumed).
const fmtCache = new Map();
function parts(ms, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    fmtCache.set(tz, f);
  }
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = Number(p.value);
  return o;
}
export function validTimezone(tz) { try { parts(Date.now(), tz); return true; } catch { return false; } }
export function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || "").trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}
const minuteOfDay = (ms, tz) => { const p = parts(ms, tz); return p.hour * 60 + p.minute; };
export const localDate = (ms, tz) => { const p = parts(ms, tz); return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`; };

/** Is `now` inside the window? start === end means "always open". Windows may cross midnight. */
export function inWindow(now, { timezone, windowStart, windowEnd }) {
  const s = parseHHMM(windowStart), e = parseHHMM(windowEnd);
  if (s === null || e === null) throw new Error("Invalid backup window");
  if (s === e) return true;
  const m = minuteOfDay(now, timezone);
  return s < e ? m >= s && m < e : m >= s || m < e;
}

/** Milliseconds until the window opens (0 if open now). Stepped by the minute so DST or odd offsets are handled by Intl. */
export function msUntilOpen(now, cfg) {
  if (inWindow(now, cfg)) return 0;
  const start = Math.ceil(now / 60000) * 60000;
  for (let t = start, i = 0; i <= 1500; t += 60000, i++) if (inWindow(t, cfg)) return t - now;
  return null;
}
/** Milliseconds left in the current window (0 if closed). Infinity when always open. */
export function msUntilClose(now, cfg) {
  if (!inWindow(now, cfg)) return 0;
  if (parseHHMM(cfg.windowStart) === parseHHMM(cfg.windowEnd)) return Infinity;
  const start = Math.ceil(now / 60000) * 60000;
  for (let t = start, i = 0; i <= 1500; t += 60000, i++) if (!inWindow(t, cfg)) return t - now;
  return Infinity;
}
/** Length of one window in ms (Infinity when always open). */
export function windowLengthMs(cfg) {
  const s = parseHHMM(cfg.windowStart), e = parseHHMM(cfg.windowEnd);
  if (s === e) return Infinity;
  return ((e - s + 1440) % 1440) * 60000;
}
export function validateSchedule(cfg) {
  if (!validTimezone(cfg.timezone)) return "Unknown timezone";
  if (parseHHMM(cfg.windowStart) === null || parseHHMM(cfg.windowEnd) === null) return "Times must look like 00:00";
  return null;
}
