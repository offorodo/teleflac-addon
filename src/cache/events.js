import { recordActivity } from "../activity.js";
// Cache event log: a fixed-size ring for the dashboard plus optional console output.
// Only whitelisted, non-secret fields are ever stored or printed (song and artist labels, counts, timings, states).
// Telegram credentials, session strings, links and tokens never pass through here.

const SAFE_KEYS = ["id", "title", "artist", "query", "tier", "from", "to", "count", "ms", "state", "prevState", "bytes", "budget", "reason", "records", "artists", "strategy", "error"];

/** Events that reach the console at the default log level. Hits and lookups are frequent, so they stay in the ring. */
const NOTABLE = new Set(["promotion", "demotion", "eviction", "memory_pressure", "cache_warmed", "search_failed", "cache_invalidated", "cache_cleared", "stats_loaded", "stats_saved", "settings_changed"]);

export const EVENT_LABELS = {
  hot_hit: "Hot cache hit", warm_hit: "Warm cache hit", negative_hit: "Known miss", cold_lookup: "Cold index lookup",
  promotion: "Promotion", demotion: "Demotion", eviction: "Eviction", memory_pressure: "Memory pressure",
  cache_warmed: "Cache warmed", search_failed: "Search failed", cache_invalidated: "Cache invalidated", cache_cleared: "Cache cleared",
  stats_loaded: "Usage statistics loaded", stats_saved: "Usage statistics saved", settings_changed: "Settings changed",
};

export class EventLog {
  constructor(max = 500, { level = () => "events", out = (line) => console.log(line), now = Date.now } = {}) {
    this.max = max; this.level = level; this.out = out; this.now = now;
    this.ring = []; this.counts = new Map(); this.total = 0;
  }
  add(type, details = {}) {
    const safe = {};
    for (const k of SAFE_KEYS) if (details[k] !== undefined && details[k] !== null) safe[k] = typeof details[k] === "string" ? details[k].slice(0, 160) : details[k];
    const event = { n: ++this.total, at: new Date(this.now()).toISOString(), type, label: EVENT_LABELS[type] || type, ...safe };
    this.ring.push(event);
    if (this.ring.length > this.max) this.ring.splice(0, this.ring.length - this.max);
    this.counts.set(type, (this.counts.get(type) || 0) + 1);
    recordActivity("cache", type, { ...safe, level: "info" }, Boolean(safe.error));
    const level = this.level();
    if (level === "verbose" || (level === "events" && NOTABLE.has(type))) this.out(this.format(event));
    return event;
  }
  format(e) {
    const bits = [];
    const song = [e.title, e.artist].filter(Boolean).join(" — ");
    if (song) bits.push(song); else if (e.id) bits.push(`#${e.id}`);
    if (e.query) bits.push(`query "${e.query}"`);
    if (e.from && e.to) bits.push(`${e.from} → ${e.to}`); else if (e.tier) bits.push(e.tier);
    if (e.count !== undefined) bits.push(`${e.count} records`);
    if (e.state) bits.push(e.prevState ? `${e.prevState} → ${e.state}` : e.state);
    if (e.ms !== undefined) bits.push(`${e.ms} ms`);
    if (e.reason) bits.push(e.reason);
    if (e.error) bits.push(e.error);
    return `[Cache · ${e.label}]${bits.length ? " · " + bits.join(" · ") : ""}`;
  }
  /** Newest first. */
  list({ limit = 100, type = "" } = {}) {
    const out = [];
    for (let i = this.ring.length - 1; i >= 0 && out.length < limit; i--) if (!type || this.ring[i].type === type) out.push(this.ring[i]);
    return out;
  }
  clear() { this.ring.length = 0; }
  summary() { return Object.fromEntries(this.counts); }
}
