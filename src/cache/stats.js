// Usage statistics, time decay, the memory cost model and configuration for the cache manager. Pure and clock-injectable.

export const HOUR = 3_600_000;
export const MB = 1024 * 1024;

/**
 * Every threshold is configurable. None of these numbers is claimed to be right for every deployment: the memory
 * thresholds in particular are fractions of the *usable* container limit and should be tuned from the dashboard
 * after watching real numbers (docs/CACHE-MANAGER.md describes the benchmark used to choose these defaults).
 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  halfLifeHours: 72, // usage loses half its weight every 3 days
  weights: { search: 1, streamRequest: 2, streamSuccess: 10, streamPartial: 3 },
  failOkFactor: 0.5, // a failed stream halves the record's proven-playback score, so a broken file leaves Hot
  promotePerSearch: 3, // at most this many of a cold search's best matches are admitted to Warm
  hotMinSuccessScore: 18, // decayed success score needed for Hot: about two full streams in the last few days
  hotMinScore: 22,
  hotDemoteRatio: 0.5, // hysteresis: Hot is only given up below half of the promotion thresholds
  partialStreamMinFraction: 0.3, // an interrupted stream counts as a (smaller) success past this share of the file
  maxCacheBytes: 48 * MB, // never exceeded, whatever the headroom
  minCacheBytes: 1 * MB,
  budgetFractionOfHeadroom: 0.25, // the cache may use this share of the memory that is still free below the safety line
  maxEntries: 50_000,
  memoMax: 500, memoTtlMs: 10 * 60_000, hotMemoHits: 3,
  negativeMax: 500, negativeTtlMs: 60_000,
  artistCacheMax: 200,
  candidateCap: 300, pageSize: 25,
  memory: { soft: 0.80, softExit: 0.72, pressure: 0.90, pressureExit: 0.84, critical: 0.97, criticalExit: 0.92, tickMs: 5000, growthStep: 0.25 },
  statsFlushMs: 60_000, savedMessagesMs: 30 * 60_000, savedMessagesMinEvents: 10, savedMessages: true,
  ledgerMax: 20_000, persistTop: 2000, retentionDays: 30,
  warmMax: 500, eventsMax: 500, tierScanMax: 4000, tierExactAnswers: true,
  pendingMax: 50,
  deliveryPollMs: 45_000,
  logLevel: "events", // events: notable events reach the console; verbose: every event; quiet: none
});

/** Settings the dashboard may change, with their allowed ranges. Anything else is ignored. */
export const TUNABLE = {
  enabled: { type: "boolean" },
  halfLifeHours: { min: 1, max: 24 * 90 },
  promotePerSearch: { min: 1, max: 10, int: true },
  hotMinSuccessScore: { min: 1, max: 1000 },
  hotMinScore: { min: 1, max: 1000 },
  hotDemoteRatio: { min: 0.1, max: 1 },
  maxCacheBytes: { min: 1 * MB, max: 512 * MB, int: true },
  retentionDays: { min: 1, max: 365, int: true },
  logLevel: { enum: ["quiet", "events", "verbose"] },
};

export function sanitizeTunables(input) {
  const out = {};
  for (const [key, rule] of Object.entries(TUNABLE)) {
    if (!(key in (input || {}))) continue;
    const v = input[key];
    if (rule.type === "boolean") { if (typeof v === "boolean") out[key] = v; continue; }
    if (rule.enum) { if (rule.enum.includes(v)) out[key] = v; continue; }
    const n = Number(v);
    if (!Number.isFinite(n) || n < rule.min || n > rule.max) throw new RangeError(`${key} must be between ${rule.min} and ${rule.max}`);
    out[key] = rule.int ? Math.round(n) : n;
  }
  return out;
}

/** value after `ageMs` with the given half-life. */
export const decay = (value, ageMs, halfLifeMs) => (value <= 0 || ageMs <= 0 ? Math.max(0, value) : value * 2 ** (-ageMs / halfLifeMs));

/**
 * Per-record usage. `score` is all activity; `okScore` is successful streaming only. Both decay. Counters are
 * lifetime counts for the dashboard; only the decayed scores drive tiering.
 */
export class UsageStat {
  constructor(id) {
    this.id = id;
    this.search = 0; this.req = 0; this.ok = 0; this.partial = 0; this.fail = 0;
    this.lastSearch = 0; this.lastReq = 0; this.lastOk = 0; this.touched = 0;
    this.score = 0; this.scoreAt = 0; this.okScore = 0; this.okAt = 0;
  }
  scoreNow(now, halfLifeMs) { return decay(this.score, now - this.scoreAt, halfLifeMs); }
  okNow(now, halfLifeMs) { return decay(this.okScore, now - this.okAt, halfLifeMs); }
  /** Value of keeping this record in RAM: all activity plus a bonus for proven playback. */
  utility(now, halfLifeMs) { return this.scoreNow(now, halfLifeMs) + 2 * this.okNow(now, halfLifeMs); }
  bump(weight, now, halfLifeMs) {
    this.score = Math.max(0, this.scoreNow(now, halfLifeMs) + weight);
    this.scoreAt = now; this.touched = now;
  }
  bumpOk(weight, now, halfLifeMs) {
    this.okScore = this.okNow(now, halfLifeMs) + weight;
    this.okAt = now;
  }
  toJSON() {
    return { id: this.id, s: this.search, r: this.req, o: this.ok, p: this.partial, f: this.fail, ls: this.lastSearch, lr: this.lastReq, lo: this.lastOk,
      t: this.touched, sc: [round(this.score), this.scoreAt], oc: [round(this.okScore), this.okAt] };
  }
  static fromJSON(j) {
    const u = new UsageStat(String(j.id));
    u.search = j.s | 0; u.req = j.r | 0; u.ok = j.o | 0; u.partial = j.p | 0; u.fail = j.f | 0;
    u.lastSearch = j.ls || 0; u.lastReq = j.lr || 0; u.lastOk = j.lo || 0; u.touched = j.t || 0;
    u.score = Number(j.sc?.[0]) || 0; u.scoreAt = Number(j.sc?.[1]) || 0; u.okScore = Number(j.oc?.[0]) || 0; u.okAt = Number(j.oc?.[1]) || 0;
    return u;
  }
}
const round = (n) => Math.round(n * 1000) / 1000;

// ---- memory cost model --------------------------------------------------------------------------------------------
// Approximate retained size of one cached record in V8. Constants were fitted against measured heap growth for records
// shaped like the addon's (see scripts/bench-cache.mjs, which re-measures them), and the dashboard labels every value
// derived from them as an estimate.
const OBJECT_BASE = 120; // object header + property slots for the ~12 record fields
const STRING_HEADER = 20; // string object header + allocator rounding
const ENTRY_OVERHEAD = 220; // Entry object, Map slot, usage stat reference, tier bookkeeping
const wide = /[^\u0000-\u00ff]/;
const strBytes = (s) => (s ? STRING_HEADER + s.length * (wide.test(s) ? 2 : 1) : 0);

export function costOf(rec) {
  return ENTRY_OVERHEAD + OBJECT_BASE + strBytes(rec.id) + strBytes(rec.title) + strBytes(rec.artist) + strBytes(rec.fileName) + strBytes(rec.mime) + strBytes(rec.hay) + strBytes(String(rec.peerId || ""));
}
export const memoCost = (n) => 160 + n * 8;

/** Fixed-size reservoir of recent samples (ms) with percentile summaries. Never grows past `size`. */
export class Samples {
  constructor(size = 512) { this.size = size; this.buf = []; this.n = 0; this.total = 0; this.at = 0; }
  add(ms) {
    this.n++; this.total += ms;
    if (this.buf.length < this.size) this.buf.push(ms); else this.buf[this.at++ % this.size] = ms;
  }
  summary() {
    if (!this.buf.length) return { count: this.n, avgMs: null, p50Ms: null, p95Ms: null, maxMs: null };
    const s = [...this.buf].sort((a, b) => a - b);
    const at = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
    return { count: this.n, avgMs: round(this.total / this.n), p50Ms: round(at(0.5)), p95Ms: round(at(0.95)), maxMs: round(s[s.length - 1]) };
  }
}
