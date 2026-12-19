import { recordActivity } from "../activity.js";
// Backup logging: one readable line per event, secrets redacted, and a bounded in-memory ring for the dashboard.
const SECRET_KEY = /session|api_?hash|api_?id|secret|token|password|passwd|authorization/i;
const LONG_B64 = /\b[A-Za-z0-9+/_-]{180,}={0,2}\b/g; // StringSession-like blobs

export function redact(value) {
  if (value == null) return value;
  if (typeof value === "string") return value.replace(LONG_B64, "[redacted]");
  return value;
}

/** "Title — Artist (flac, 24.1 MB)" for log lines, so a line identifies the audio record without ids or secrets. */
export function describe(rec) {
  if (!rec) return "unknown record";
  const mb = rec.size ? `${(rec.size / 1048576).toFixed(1)} MB` : "size unknown";
  const name = rec.title || rec.file_name || rec.fileName || "Untitled";
  const artist = rec.artist ? ` — ${rec.artist}` : "";
  return `${name}${artist} (${rec.format || "audio"}, ${mb})`;
}

export class BackupLog {
  constructor({ max = 500, sink = null, print = true } = {}) {
    this.max = max; this.items = []; this.sink = sink; this.print = print;
  }
  write(level, event, details = {}) {
    const clean = {};
    for (const [k, v] of Object.entries(details)) {
      if (v === undefined || v === null) continue;
      clean[k] = SECRET_KEY.test(k) ? "[redacted]" : redact(typeof v === "object" ? JSON.stringify(v) : v);
    }
    const entry = { at: Date.now(), level, event, ...clean };
    this.items.push(entry);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    const fields = Object.entries(clean).map(([k, v]) => (k === "message" ? String(v) : `${k} ${v}`)).join(" · ");
    if (this.print) (level === "error" ? console.error : console.log)(`[Backup ${event.replace(/_/g, " ")}]${fields ? " · " + fields : ""}`);
    try { this.sink?.(entry); } catch { /* logging must never break the worker */ }
    recordActivity("backup", event, { ...clean, level }, level === "error");
    return entry;
  }
  info(event, d) { return this.write("info", event, d); }
  warn(event, d) { return this.write("warn", event, d); }
  error(event, d) { return this.write("error", event, d); }
  recent(limit = 100, level = null) {
    const rows = level ? this.items.filter((e) => e.level === level) : this.items;
    return rows.slice(-limit).reverse();
  }
}
