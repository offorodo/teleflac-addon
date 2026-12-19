// The three-tier index cache manager.
//
//   Hot   - records with proven, recent, repeated successful streams (metadata only, never audio).
//   Warm  - records that were searched recently or streamed occasionally, plus recent query results.
//   Cold  - the complete catalogue in the SQLite index. This is the source of truth; Hot and Warm are copies.
//
// Tiers are labels on bounded in-memory entries. Their sizes are not fixed splits: they follow usage scores that decay
// over time and a byte budget derived from the container's real, measured headroom. Evicting an entry only drops the
// in-memory copy; nothing in this module ever deletes or rewrites an index record.
import path from "node:path";
import { DEFAULTS, UsageStat, costOf, memoCost, Samples, sanitizeTunables, MB, HOUR } from "./stats.js";
import { createColdIndex } from "./cold-index.js";
import { MemoryMonitor } from "./memory-monitor.js";
import { EventLog } from "./events.js";
import { artistKeys, normalize, tokens, rankCandidates, scoreRecord, encodeCursor, decodeCursor } from "./keys.js";
import { serializeStats, parseStats, writeStatsFile, readStatsFile, STATS_TAG, STATS_FILE } from "./persist.js";

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const monotonic = () => performance.now();
const NEG_COST = 160;
const GRANT_TTL = 3 * HOUR; // matches the lifetime of a delivery link
const GRANT_MAX = 1000;
const SEEN_MAX = 2000;

export class CacheManager {
  /**
   * @param records  the index store's `records` (SQLite-backed table or plain Map)
   * @param songs    the index store's `songs` table/Map
   * @param opts.dataDir      where cache-stats-v1.json lives ("" disables the local file)
   * @param opts.stateDocs    { save(tag, text), load(tag) } for the Saved Messages copy, or null
   * @param opts.monitor      a MemoryMonitor (injectable for tests)
   * @param opts.now          wall clock (injectable)
   * @param opts.perf         high-resolution clock for latency (injectable)
   */
  constructor(records, songs, { dataDir = "", stateDocs = null, config = {}, monitor = null, now = Date.now, perf = monotonic, safetyPercent = () => 15, limitFallback = () => null, log = (line) => console.log(line), measure = null } = {}) {
    this.records = records;
    this.songs = songs;
    this.dataDir = dataDir;
    this.stateDocs = stateDocs;
    this.now = now;
    this.perf = perf;
    this.measure = typeof measure === "function" ? measure : null;
    this.cfg = { ...DEFAULTS, ...config, weights: { ...DEFAULTS.weights, ...config.weights }, memory: { ...DEFAULTS.memory, ...config.memory } };
    this.cold = createColdIndex(records, songs, { candidateCap: this.cfg.candidateCap, now });
    this.events = new EventLog(this.cfg.eventsMax, { level: () => this.cfg.logLevel, out: log, now });
    this.monitor = monitor || new MemoryMonitor({ limitFallback, safetyPercent, thresholds: () => this.cfg.memory, now });
    this.monitor.onChange((prev, next, snap) => this._onPressure(prev, next, snap));

    this.hot = new Map(); this.warm = new Map(); // id -> { id, rec, cost, tier, since }
    this.hotBytes = 0; this.warmBytes = 0;
    this.ledger = new Map(); // id -> UsageStat (usage history; survives eviction)
    this.artists = new Map(); // artist key -> { name, count, at } (decayed search demand)
    this.artistCache = new Map(); // artist key -> { name, songs, at } (bounded LRU of metadata)
    this.memo = new Map(); // normalized query -> { ids, matched, nextCursor, qt, qNorm, at, hits }
    this.negative = new Map(); // normalized query -> { qt, qNorm, at }
    this.active = new Map(); // id -> number of streams in flight (pinned)
    this.inflight = new Map(); // single-flight: query key -> Promise
    this.pending = []; this.pendingAll = false;
    this.version = 0;
    this.ceiling = null; // gradual-growth ceiling in bytes (null until the first measurement)
    this.allowed = Math.min(this.cfg.maxCacheBytes, 16 * MB);
    this.budget = this.allowed;
    this.counters = {
      searches: 0, searchHot: 0, searchWarm: 0, searchCold: 0, searchNegative: 0, singleFlightShared: 0, failedCold: 0,
      lookupHot: 0, lookupWarm: 0, lookupCold: 0,
      promotions: 0, promotionsHot: 0, demotions: 0, evictions: 0, invalidations: 0, admissionsRefused: 0,
      streamsOk: 0, streamsPartial: 0, streamsFailed: 0, deliveryMatched: 0, deliveryUnmatched: 0, warmedRecords: 0,
    };
    this.samples = { hot: new Samples(), warm: new Samples(), cold: new Samples(), negative: new Samples(), lookupCold: new Samples() };
    this.grants = new Map(); this.seen = new Set(); this.lastDelivery = 0;
    this.dirty = false; this.dirtyEvents = 0; this.lastFlush = now(); this.lastSaved = 0; this.lastSavedMessages = now();
    this.timers = []; this.fetchDelivery = null; this.warmedAt = null; this.started = false;
    this.tunables = {};
    this.envLocked = config.enabled === false; // CACHE_MANAGER=off cannot be overridden from the dashboard
  }

  get enabled() { return this.cfg.enabled !== false; }
  get halfLifeMs() { return this.cfg.halfLifeHours * HOUR; }
  get cachedBytes() { return this.hotBytes + this.warmBytes; }
  get cachedCount() { return this.hot.size + this.warm.size; }
  tierOf(id) { id = String(id); return this.hot.has(id) ? "hot" : this.warm.has(id) ? "warm" : "cold"; }
  _entry(id) { return this.hot.get(id) || this.warm.get(id); }
  _pinned(id) { return (this.active.get(id) || 0) > 0; }

  // ---- usage statistics ---------------------------------------------------------------------------------------------
  _stat(id, create = true) {
    let s = this.ledger.get(id);
    if (!s && create) {
      s = new UsageStat(id);
      this.ledger.set(id, s);
      if (this.ledger.size > this.cfg.ledgerMax) this._pruneLedger();
    }
    return s;
  }
  _pruneLedger() {
    const now = this.now(), hl = this.halfLifeMs, cutoff = now - this.cfg.retentionDays * 24 * HOUR;
    const rows = [];
    for (const [id, s] of this.ledger) {
      if (this._entry(id) || this._pinned(id)) continue;
      if (s.touched && s.touched < cutoff) { this.ledger.delete(id); continue; }
      rows.push([s.utility(now, hl), id]);
    }
    const over = this.ledger.size - Math.floor(this.cfg.ledgerMax * 0.9);
    if (over > 0) { rows.sort((a, b) => a[0] - b[0]); for (const [, id] of rows.slice(0, over)) this.ledger.delete(id); }
    this.dirty = true;
  }
  _qualifiesHot(s, already) {
    if (!s) return false;
    const now = this.now(), hl = this.halfLifeMs, r = already ? this.cfg.hotDemoteRatio : 1; // hysteresis: harder to lose Hot than to win it
    return s.okNow(now, hl) >= this.cfg.hotMinSuccessScore * r && s.utility(now, hl) >= this.cfg.hotMinScore * r;
  }
  _touchSearch(id) {
    const s = this._stat(id), now = this.now();
    s.search++; s.lastSearch = now;
    s.bump(this.cfg.weights.search, now, this.halfLifeMs);
    this.dirty = true;
    return s;
  }

  // ---- tier movement ------------------------------------------------------------------------------------------------
  _setTier(e, tier) {
    if (e.tier === tier) return;
    const from = e.tier;
    (from === "hot" ? this.hot : this.warm).delete(e.id);
    if (from === "hot") this.hotBytes -= e.cost; else this.warmBytes -= e.cost;
    e.tier = tier; e.since = this.now();
    (tier === "hot" ? this.hot : this.warm).set(e.id, e);
    if (tier === "hot") this.hotBytes += e.cost; else this.warmBytes += e.cost;
  }
  _promoteHot(e, reason) {
    this._setTier(e, "hot");
    this.counters.promotions++; this.counters.promotionsHot++;
    this.events.add("promotion", { id: e.id, title: e.rec.title, artist: e.rec.artist, from: "warm", to: "hot", reason });
  }
  _demoteWarm(e, reason) {
    this._setTier(e, "warm");
    this.counters.demotions++;
    this.events.add("demotion", { id: e.id, title: e.rec.title, artist: e.rec.artist, from: "hot", to: "warm", reason });
  }
  _mayGrow() {
    const st = this.monitor.state;
    return (st === "normal" || st === "unmonitored") && this.cachedCount < this.cfg.maxEntries && this.cachedBytes < this.allowed;
  }
  /** Copy a record into Warm (or straight to Hot when its stats already qualify). Returns the entry, or null if refused. */
  _admit(rec, { force = false, reason = "" } = {}) {
    if (!this.enabled || !rec || rec.id === undefined) return null;
    const id = String(rec.id);
    let e = this._entry(id);
    if (e) return e;
    if (!force && !this._mayGrow()) { this.counters.admissionsRefused++; return null; }
    e = { id, rec, cost: costOf(rec), tier: "warm", since: this.now() };
    this.warm.set(id, e); this.warmBytes += e.cost;
    this.counters.promotions++;
    this.events.add("promotion", { id, title: rec.title, artist: rec.artist, from: "cold", to: "warm", reason });
    if (this._qualifiesHot(this.ledger.get(id), false)) this._promoteHot(e, "usage history");
    if (this.cachedBytes > this.allowed * 1.05 || this.cachedCount > this.cfg.maxEntries) this._shrink(this.allowed * 0.9, "over budget");
    return e;
  }
  _drop(e, reason, { count = true } = {}) {
    (e.tier === "hot" ? this.hot : this.warm).delete(e.id);
    if (e.tier === "hot") this.hotBytes -= e.cost; else this.warmBytes -= e.cost;
    if (count) this.counters.evictions++;
    if (reason) this.events.add("eviction", { id: e.id, title: e.rec.title, artist: e.rec.artist, from: e.tier, to: "cold", reason });
  }

  /**
   * Free memory until the cache holds at most `target` bytes. Order: lowest-value Warm entries first; then, only if that is
   * not enough, the lowest-value Hot entries are demoted to Warm and evicted. Value is decayed usage per byte, so a rarely
   * used, expensive record goes before a popular, cheap one. Entries with an active stream are never touched.
   */
  _shrink(target, reason) {
    if (this.cachedBytes <= target && this.cachedCount <= this.cfg.maxEntries) return 0;
    const now = this.now(), hl = this.halfLifeMs, value = (e) => (this.ledger.get(e.id)?.utility(now, hl) || 0) / e.cost;
    let freed = 0, evicted = 0;
    const evictFrom = (map, demote) => {
      const rows = [];
      for (const e of map.values()) if (!this._pinned(e.id)) rows.push([value(e), e]);
      rows.sort((a, b) => a[0] - b[0]);
      for (const [, e] of rows) {
        if (this.cachedBytes <= target && this.cachedCount <= this.cfg.maxEntries) break;
        if (demote) this._demoteWarm(e, reason);
        freed += e.cost; evicted++;
        this._drop(e, reason);
      }
    };
    evictFrom(this.warm, false);
    if (this.cachedBytes > target || this.cachedCount > this.cfg.maxEntries) evictFrom(this.hot, true);
    return evicted;
  }

  // ---- search -------------------------------------------------------------------------------------------------------
  _expired(entry, ttl) { return this.now() - entry.at > ttl; }

  /** Apply index changes recorded since the last search to the memo and negative caches. */
  _applyPending() {
    if (!this.pending.length && !this.pendingAll) return;
    let dropped = 0;
    if (this.pendingAll) {
      dropped = this.memo.size + this.negative.size;
      this.memo.clear(); this.negative.clear(); this.cold.reset();
    } else {
      for (const ch of this.pending) {
        for (const [key, m] of this.memo) {
          if (m.ids.includes(ch.id) || (ch.rec && scoreRecord(ch.rec, m.qt, m.qNorm) !== null)) { this.memo.delete(key); dropped++; }
        }
        if (ch.rec) for (const [key, n] of this.negative) if (scoreRecord(ch.rec, n.qt, n.qNorm) !== null) { this.negative.delete(key); dropped++; }
      }
    }
    const changed = this.pendingAll ? "many" : this.pending.length;
    this.pending = []; this.pendingAll = false;
    if (dropped) {
      this.counters.invalidations += dropped;
      this.events.add("cache_invalidated", { count: dropped, reason: `index changed (${changed} records)` });
    }
  }

  /** A record was added, replaced or removed in the index. Called by the source; cheap and O(1) per record. */
  noteChange(id, rec) {
    id = String(id);
    this.version++;
    const e = this._entry(id);
    if (e) {
      if (!rec) this._drop(e, "record removed from the index", { count: false });
      else {
        // Cache versioning: the cached copy is refreshed in place, so a renamed or replaced record is never served stale.
        const cost = costOf(rec);
        if (e.tier === "hot") this.hotBytes += cost - e.cost; else this.warmBytes += cost - e.cost;
        e.rec = rec; e.cost = cost;
      }
    }
    if (!rec && this.ledger.delete(id)) this.dirty = true;
    this.cold.noteChange(rec);
    if (this.pending.length < this.cfg.pendingMax) this.pending.push({ id, rec }); else this.pendingAll = true;
  }

  /** Records matching `q` among cached entries of one tier, or null when the tier is too large to scan linearly. */
  _scanTier(map, qt, qNorm) {
    if (!map.size || map.size > this.cfg.tierScanMax) return null;
    const scored = [];
    let rid = 0;
    for (const e of map.values()) {
      rid++;
      const score = scoreRecord(e.rec, qt, qNorm);
      if (score !== null) scored.push({ score, rid, rec: e.rec });
    }
    scored.sort((a, b) => b.score - a.score || a.rid - b.rid);
    return scored;
  }
  /** A tier answers a query by itself only when it holds a full page, or the exact song (title equals the query). */
  _tierAnswers(scored, limit) {
    if (!scored || !scored.length) return false;
    return scored.length >= limit || (this.cfg.tierExactAnswers && scored[0].score >= 150);
  }
  _resolve(ids) {
    const rows = new Array(ids.length), missing = [];
    ids.forEach((id, i) => { const e = this._entry(id); if (e) rows[i] = e.rec; else missing.push(id); });
    if (missing.length) {
      const got = this.cold.getMany(missing);
      ids.forEach((id, i) => { if (!rows[i]) rows[i] = got.get(id); });
    }
    return rows.every(Boolean) ? rows : null; // a memoized id that no longer exists means the memo is stale
  }
  _noteArtists(qNorm, rows) {
    const now = this.now(), hl = this.halfLifeMs, seen = new Set();
    for (const rec of rows.slice(0, 5)) {
      for (const key of artistKeys(rec.artist)) {
        if (key.length < 3 || seen.has(key) || !qNorm.includes(key)) continue;
        seen.add(key);
        const a = this.artists.get(key) || { name: rec.artist, count: 0, at: now };
        a.count = a.count * 2 ** (-(now - a.at) / hl) + 1; a.at = now;
        if (normalize(rec.artist) === key) a.name = rec.artist;
        this.artists.set(key, a);
        this._artistMeta(key, a.name);
      }
    }
    if (this.artists.size > 1500) this._pruneArtists();
  }
  _pruneArtists() {
    const now = this.now(), hl = this.halfLifeMs;
    const rows = [...this.artists].map(([k, a]) => [a.count * 2 ** (-(now - a.at) / hl), k]).sort((a, b) => a[0] - b[0]);
    for (const [, k] of rows.slice(0, this.artists.size - 1000)) this.artists.delete(k);
  }
  /** Bounded LRU of artist metadata: display name and song count (no songs are kept). */
  _artistMeta(key, name) {
    let m = this.artistCache.get(key);
    if (m && !this._expired(m, this.cfg.memoTtlMs)) { this.artistCache.delete(key); this.artistCache.set(key, m); return m; }
    m = { name: name || key, songs: this.cold.artistTotal(key, 100000), at: this.now() };
    this.artistCache.delete(key); this.artistCache.set(key, m);
    while (this.artistCache.size > this.cfg.artistCacheMax) this.artistCache.delete(this.artistCache.keys().next().value);
    return m;
  }

  _finish(tier, t0, result, qNorm, extra = {}) {
    const ms = this.perf() - t0;
    this.samples[tier]?.add(ms);
    return { rows: result.rows, nextCursor: result.nextCursor ? encodeCursor(result.nextCursor) : null, tier, ms, matched: result.matched ?? result.rows.length, ...extra };
  }

  /** Cache-aware search, synchronous. Hot -> Warm -> (known miss) -> Cold. Returns { rows, nextCursor, tier, ms }. */
  searchSync(q, { limit = this.cfg.pageSize, cursor = null } = {}) {
    limit = clamp(Math.floor(limit) || this.cfg.pageSize, 1, 100);
    const t0 = this.perf(), qt = tokens(q);
    if (!qt.length) return { rows: [], nextCursor: null, tier: "cold", ms: 0, matched: 0 };
    const qNorm = normalize(q), key = qt.join(" "), cur = typeof cursor === "string" ? decodeCursor(cursor) : cursor;
    this.counters.searches++;
    if (!this.enabled) return this._coldSearch(q, qt, qNorm, key, limit, cur, t0, { cache: false });
    if (!cur) {
      this._applyPending();
      const hit = this._cachedSearch(q, qt, qNorm, key, limit, t0);
      if (hit) return hit;
    }
    return this._missPath(q, qt, qNorm, key, limit, cur, t0);
  }

  /** Neither Hot nor Warm answered: a recently recorded miss short-circuits, otherwise the persistent index is queried. */
  _missPath(q, qt, qNorm, key, limit, cur, t0) {
    if (!cur) {
      const miss = this.negative.get(key);
      if (miss && !this._expired(miss, this.cfg.negativeTtlMs)) {
        this.counters.searchNegative++;
        this.events.add("negative_hit", { query: key });
        return this._finish("negative", t0, { rows: [], nextCursor: null, matched: 0 }, qNorm);
      }
      if (miss) this.negative.delete(key);
    }
    return this._coldSearch(q, qt, qNorm, key, limit, cur, t0, { cache: true });
  }

  _cachedSearch(q, qt, qNorm, key, limit, t0) {
    // Hot: the exact result of a popular query, then records held in Hot.
    const m = this.memo.get(key);
    const memo = m && !this._expired(m, this.cfg.memoTtlMs) ? m : null;
    if (m && !memo) this.memo.delete(key);
    if (memo && memo.hits + 1 >= this.cfg.hotMemoHits) {
      const rows = this._resolve(memo.ids);
      if (rows) return this._hit("hot", memo, rows, qNorm, t0, "query");
      this.memo.delete(key);
    }
    const hotScan = this._scanTier(this.hot, qt, qNorm);
    if (this._tierAnswers(hotScan, limit)) return this._hit("hot", null, hotScan.slice(0, limit).map((s) => s.rec), qNorm, t0, "record", hotScan.length);
    // Warm: a remembered query result, then records held in Warm.
    if (memo) {
      const rows = this._resolve(memo.ids);
      if (rows) return this._hit("warm", memo, rows, qNorm, t0, "query");
      this.memo.delete(key);
    }
    const warmScan = this._scanTier(this.warm, qt, qNorm);
    if (this._tierAnswers(warmScan, limit)) return this._hit("warm", null, warmScan.slice(0, limit).map((s) => s.rec), qNorm, t0, "record", warmScan.length);
    return null;
  }

  _hit(tier, memo, rows, qNorm, t0, via, matched) {
    if (memo) { memo.hits++; this.memo.delete(memo.key); this.memo.set(memo.key, memo); }
    if (tier === "hot") this.counters.searchHot++; else this.counters.searchWarm++;
    // Search activity: the best matches get their recency and popularity updated; searches alone never reach Hot.
    for (const rec of rows.slice(0, this.cfg.promotePerSearch)) {
      const id = String(rec.id);
      this._touchSearch(id);
      const e = this._entry(id);
      if (e && e.tier === "warm" && this._qualifiesHot(this.ledger.get(id), false)) this._promoteHot(e, "strong demand");
      else if (!e) this._admit(rec, { reason: "search" });
    }
    this._noteArtists(qNorm, rows);
    this.events.add(tier === "hot" ? "hot_hit" : "warm_hit", { query: qNorm, count: rows.length, tier, strategy: via });
    return this._finish(tier, t0, { rows, nextCursor: memo?.nextCursor || null, matched: memo?.matched ?? matched ?? rows.length }, qNorm);
  }

  _coldSearch(q, qt, qNorm, key, limit, cur, t0, { cache }) {
    let res;
    try {
      res = this.cold.search(q, { limit, cursor: cur });
    } catch (e) {
      this.counters.failedCold++;
      this.events.add("search_failed", { query: key, error: e.message });
      throw e;
    }
    this.counters.searchCold++;
    const now = this.now();
    if (cache) {
      this.events.add("cold_lookup", { query: key, count: res.rows.length, strategy: res.strategy });
      if (!res.rows.length) {
        if (!cur) {
          this.negative.set(key, { qt, qNorm, at: now });
          while (this.negative.size > this.cfg.negativeMax) this.negative.delete(this.negative.keys().next().value);
        }
      } else {
        // Only the best, clearly relevant matches (strict matches) are promoted to Warm, not the rest of the page or the artist.
        for (let i = 0; i < Math.min(this.cfg.promotePerSearch, res.rows.length); i++) {
          if ((res.scores?.[i] ?? 0) < 100) break;
          this._touchSearch(String(res.rows[i].id));
          this._admit(res.rows[i], { reason: "relevant cold match" });
        }
        if (!cur) {
          this.memo.set(key, { key, ids: res.rows.map((r) => String(r.id)), matched: res.matched, nextCursor: res.nextCursor, qt, qNorm, at: now, hits: 0 });
          while (this.memo.size > this.cfg.memoMax) this.memo.delete(this.memo.keys().next().value);
        }
        this._noteArtists(qNorm, res.rows);
      }
    }
    return this._finish("cold", t0, res, qNorm, { strategy: res.strategy, artist: res.artist });
  }

  /**
   * Same as searchSync, but identical searches that arrive together share one cold query. The cold lookup is deferred by one
   * event-loop turn, which is what lets concurrent requests find the in-flight one.
   */
  async search(q, opts = {}) {
    const started = this.perf();
    const before = process.memoryUsage();
    let result, failed = false;
    try {
      result = await this._search(q, opts);
      return result;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const after = process.memoryUsage();
      try {
        this.measure?.("cache_search_measured", {
          mode: this.enabled ? "ON" : "OFF", query: String(q || "").slice(0, 100),
          tier: failed ? "error" : result?.tier || "cold", durationMs: Math.round((this.perf() - started) * 100) / 100,
          rssBeforeBytes: before.rss, rssAfterBytes: after.rss, heapBeforeBytes: before.heapUsed, heapAfterBytes: after.heapUsed,
          cacheBytes: this.cachedBytes, resultCount: result?.rows?.length ?? 0,
        });
      } catch {}
    }
  }

  async _search(q, opts = {}) {
    const qt = tokens(q);
    if (!qt.length) return { rows: [], nextCursor: null, tier: "cold", ms: 0, matched: 0 };
    const limit = clamp(Math.floor(opts.limit) || this.cfg.pageSize, 1, 100);
    const qNorm = normalize(q), key = qt.join(" "), cur = typeof opts.cursor === "string" ? decodeCursor(opts.cursor) : opts.cursor || null;
    const t0 = this.perf();
    if (!this.enabled) { this.counters.searches++; return this._coldSearch(q, qt, qNorm, key, limit, cur, t0, { cache: false }); }
    if (!cur) {
      this._applyPending();
      const hit = this._cachedSearch(q, qt, qNorm, key, limit, t0);
      if (hit) { this.counters.searches++; return hit; }
    }
    const flightKey = `${key}|${limit}|${opts.cursor ? JSON.stringify(cur) : ""}`;
    const running = this.inflight.get(flightKey);
    if (running) { this.counters.singleFlightShared++; this.counters.searches++; return running; }
    const job = (async () => {
      await new Promise((r) => setImmediate(r)); // one event-loop turn: identical searches arriving meanwhile join this one
      this.counters.searches++;
      return this._missPath(q, qt, qNorm, key, limit, cur, t0);
    })().finally(() => this.inflight.delete(flightKey));
    this.inflight.set(flightKey, job);
    return job;
  }

  /** One keyset page of an artist's songs (bounded, no OFFSET). `prefix` matches every artist name that starts with `name`. */
  browseArtist(name, { prefix = false, cursor = null, limit = this.cfg.pageSize } = {}) {
    const key = normalize(name);
    if (!key) return { rows: [], nextCursor: null };
    const cur = typeof cursor === "string" ? decodeCursor(cursor) : cursor;
    const page = this.cold.browseArtist(key, { prefix, cursor: cur, limit: clamp(Math.floor(limit) || this.cfg.pageSize, 1, 100) });
    return { rows: page.rows, nextCursor: encodeCursor(page.nextCursor), total: this.cold.artistTotal(key) };
  }

  // ---- stream preparation and stream outcomes -------------------------------------------------------------------------
  /** Record by id: Hot, then Warm, then the index. Never fails because of a miss: Cold records are served and admitted to Warm. */
  lookup(id) {
    id = String(id);
    const started = this.perf();
    const before = process.memoryUsage();
    const tier = this.enabled ? this.tierOf(id) : "cold";
    let rec, failed = false;
    try {
      rec = this._lookup(id);
      return rec;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const after = process.memoryUsage();
      try {
        this.measure?.("cache_lookup_measured", {
          mode: this.enabled ? "ON" : "OFF", tier: failed ? "error" : tier,
          title: rec?.title || "", artist: rec?.artist || "",
          durationMs: Math.round((this.perf() - started) * 100) / 100,
          rssBeforeBytes: before.rss, rssAfterBytes: after.rss, heapBeforeBytes: before.heapUsed, heapAfterBytes: after.heapUsed,
          cacheBytes: this.cachedBytes,
        });
      } catch {}
    }
  }
  _lookup(id) {
    id = String(id);
    if (!this.enabled) return this.records.get(id);
    const t0 = this.perf();
    let e = this._entry(id), tier = e?.tier;
    let rec = e?.rec;
    if (!rec) {
      rec = this.records.get(id);
      if (!rec) return rec;
      tier = "cold";
    }
    if (tier === "hot") this.counters.lookupHot++; else if (tier === "warm") this.counters.lookupWarm++; else this.counters.lookupCold++;
    const s = this._stat(id), now = this.now();
    if (now - s.lastReq > 30_000) { // a player issues several range requests per song; count the song once
      s.req++; s.lastReq = now;
      s.bump(this.cfg.weights.streamRequest, now, this.halfLifeMs);
      this.dirty = true;
    }
    if (tier === "cold") { this._admit(rec, { reason: "stream preparation" }); this.samples.lookupCold.add(this.perf() - t0); }
    return rec;
  }
  /** Record by id without touching any statistics. */
  peek(id) { id = String(id); return this._entry(id)?.rec ?? this.records.get(id); }

  /** A stream starts: the record is pinned in memory until `end()` runs. */
  beginStream(id) {
    id = String(id);
    this.active.set(id, (this.active.get(id) || 0) + 1);
    if (this.enabled && !this._entry(id)) { const rec = this.records.get(id); if (rec) this._admit(rec, { force: true, reason: "active stream" }); }
    let done = false;
    return (result = {}) => {
      if (done) return;
      done = true;
      const n = (this.active.get(id) || 1) - 1;
      if (n <= 0) this.active.delete(id); else this.active.set(id, n);
      this.streamResult(id, result);
    };
  }

  /**
   * Classify and record a finished stream. `result`: { bytesSent, expectedBytes, completed, failed }.
   * Only a completed stream, or one that was played past partialStreamMinFraction of the file, counts as success.
   */
  streamResult(id, result = {}) {
    id = String(id);
    if (!this.enabled) return "ignored";
    const { bytesSent = 0, expectedBytes = 0, completed = false, failed = false } = result;
    const fraction = expectedBytes > 0 ? bytesSent / expectedBytes : completed ? 1 : 0;
    let kind = "none";
    if (failed) kind = "fail";
    else if (completed || fraction >= 0.999) kind = "ok";
    else if (fraction >= this.cfg.partialStreamMinFraction) kind = "partial";
    if (kind === "none") return kind;
    const s = this._stat(id), now = this.now(), hl = this.halfLifeMs, w = this.cfg.weights;
    s.lastReq = Math.max(s.lastReq, now);
    if (kind === "fail") {
      s.fail++; this.counters.streamsFailed++;
      s.okScore = s.okNow(now, hl) * this.cfg.failOkFactor; s.okAt = now;
    } else {
      const weight = kind === "ok" ? w.streamSuccess : w.streamPartial;
      if (kind === "ok") { s.ok++; this.counters.streamsOk++; s.lastOk = now; } else { s.partial++; this.counters.streamsPartial++; }
      s.bump(weight, now, hl); s.bumpOk(weight, now, hl);
    }
    this.dirty = true; this.dirtyEvents++;
    this._retier(id);
    return kind;
  }

  _retier(id) {
    const s = this.ledger.get(id), e = this._entry(id);
    if (!e) {
      if (s && s.ok > 0) { const rec = this.records.get(id); if (rec) this._admit(rec, { reason: "successful stream" }); }
      return;
    }
    const hot = this._qualifiesHot(s, e.tier === "hot");
    if (hot && e.tier === "warm") this._promoteHot(e, "repeated successful streams");
    else if (!hot && e.tier === "hot") this._demoteWarm(e, "demand fell");
  }

  // ---- Deplexo (split mode): success is learned from Deplexo's own delivery statistics, not from a new protocol ----------
  _grantKey(title, artist) { return `${normalize(title)}|${normalize(artist)}`; }
  /** The addon issued a delivery link for this record. Kept for the lifetime of the link so a finished stream can be attributed. */
  grant(rec) {
    if (!this.enabled || !rec) return;
    const key = this._grantKey(rec.title || rec.fileName || "Unknown track", rec.artist || "");
    const list = (this.grants.get(key) || []).filter((g) => this.now() - g.at < GRANT_TTL && g.id !== String(rec.id));
    list.push({ id: String(rec.id), size: Number(rec.size) || 0, at: this.now() });
    this.grants.delete(key); this.grants.set(key, list.slice(-5));
    while (this.grants.size > GRANT_MAX) this.grants.delete(this.grants.keys().next().value);
  }
  /** Feed Deplexo's /delivery/stats payload. Each finished stream is applied once; unknown ones are ignored. */
  ingestDelivery(stats) {
    const recent = Array.isArray(stats?.recent) ? stats.recent : [];
    let applied = 0;
    for (const item of [...recent].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
      const sig = `${item.at}|${item.title}|${item.artist}|${item.bytesSent}|${item.status}`;
      if (this.seen.has(sig)) continue;
      this.seen.add(sig);
      if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value);
      const at = Date.parse(item.at) || this.now();
      const list = (this.grants.get(this._grantKey(item.title || "", item.artist || "")) || []).filter((g) => g.at <= at + 5000 && at - g.at < GRANT_TTL);
      const g = list[list.length - 1];
      if (!g) { this.counters.deliveryUnmatched++; continue; }
      this.counters.deliveryMatched++;
      const status = String(item.status || "");
      this.streamResult(g.id, { bytesSent: Number(item.bytesSent) || 0, expectedBytes: g.size, completed: status === "completed", failed: status === "failed" });
      applied++;
    }
    return applied;
  }
  attachDelivery(fetchStats) { this.fetchDelivery = fetchStats; }
  async pollDelivery() {
    if (!this.fetchDelivery || !this.grants.size) return 0; // nothing was granted, so there is nothing to learn
    try { const stats = await this.fetchDelivery(); return stats ? this.ingestDelivery(stats) : 0; } catch { return 0; }
  }

  // ---- memory pressure ----------------------------------------------------------------------------------------------
  _onPressure(prev, next, snap) {
    this.events.add("memory_pressure", { state: next, prevState: prev, bytes: snap.workingSetBytes, budget: snap.usableBytes });
    this._applyBudget(snap);
  }
  /** Derive the byte budget from measured headroom and apply the state's rules: freeze, shrink, then regrow gradually. */
  _applyBudget(snap) {
    const m = this.cfg.memory, state = this.monitor.state;
    // The memory that would be free if the cache were empty: stable even though the cache itself is part of "used".
    const potential = snap?.headroomBytes == null ? null : snap.headroomBytes + this.cachedBytes;
    this.budget = potential == null ? Math.min(this.cfg.maxCacheBytes, 16 * MB) : clamp(potential * this.cfg.budgetFractionOfHeadroom, this.cfg.minCacheBytes, this.cfg.maxCacheBytes);
    if (this.ceiling == null) this.ceiling = this.budget;
    if (state === "critical") this.ceiling = this.cfg.minCacheBytes;
    else if (state === "pressure") this.ceiling = Math.max(this.cfg.minCacheBytes, Math.min(this.ceiling, this.cachedBytes * 0.6));
    else if (state === "elevated") this.ceiling = Math.min(this.ceiling, Math.max(this.cachedBytes, this.cfg.minCacheBytes)); // stop growing
    else this.ceiling = Math.min(this.budget, this.ceiling + this.budget * m.growthStep); // resume gradually
    this.allowed = Math.min(this.budget, this.ceiling);
    if (this.cachedBytes > this.allowed) this._shrink(this.allowed * (state === "normal" || state === "unmonitored" ? 0.9 : 0.8), `memory ${state}`);
  }

  /** One housekeeping pass: measure memory, enforce the budget, apply time decay to Hot, prune, persist. */
  async tick() {
    if (!this.enabled) return;
    const snap = await this.monitor.sample();
    this._applyBudget(snap);
    for (const e of [...this.hot.values()]) this._retier(e.id); // decay: records that stopped being streamed leave Hot
    const cutoff = this.now() - this.cfg.retentionDays * 24 * HOUR;
    if (this.ledger.size > this.cfg.ledgerMax * 0.8) this._pruneLedger();
    for (const [k, a] of this.artists) if (a.at < cutoff) this.artists.delete(k);
    await this.flush();
  }

  /** Called by the indexing loop. Slows background indexing while memory is unsafe; never touches streams. */
  async backpressure(maxWaitMs = 10_000) {
    let waited = 0;
    while (this.enabled && waited < maxWaitMs) {
      const st = this.monitor.state;
      if (st === "critical") await sleep(1000), waited += 1000;
      else if (st === "pressure") { await sleep(250); waited += 250; break; }
      else break;
    }
    return waited;
  }

  // ---- persistence and restart warming ------------------------------------------------------------------------------
  get statsFile() { return this.dataDir ? path.join(this.dataDir, STATS_FILE) : ""; }
  _serialize() {
    return serializeStats({ ledger: this.ledger, artists: this.artists, tunables: this.tunables, now: this.now(), halfLifeMs: this.halfLifeMs, top: this.cfg.persistTop });
  }
  /** Write usage statistics if they changed: the local file at most once per statsFlushMs, Saved Messages far less often. */
  async flush({ force = false } = {}) {
    const now = this.now();
    if (!force && (!this.dirty || now - this.lastFlush < this.cfg.statsFlushMs)) return false;
    const text = this._serialize();
    this.lastFlush = now; this.dirty = false;
    if (this.statsFile) { try { writeStatsFile(this.statsFile, text); this.lastSaved = now; } catch (e) { this.events.add("search_failed", { error: `stats file: ${e.message}` }); } }
    const smDue = force ? this.dirtyEvents > 0 : this.dirtyEvents >= this.cfg.savedMessagesMinEvents && now - this.lastSavedMessages >= this.cfg.savedMessagesMs;
    if (this.cfg.savedMessages && this.stateDocs?.save && smDue) {
      try { await this.stateDocs.save(STATS_TAG, text); this.lastSavedMessages = now; this.dirtyEvents = 0; this.events.add("stats_saved", { count: Math.min(this.ledger.size, this.cfg.persistTop), reason: "Saved Messages" }); }
      catch (e) { this.events.add("stats_saved", { error: `Saved Messages: ${e.message}` }); }
    }
    return true;
  }

  async _loadStats() {
    let best = null;
    const consider = (text, from) => {
      if (!text) return;
      try { const parsed = parseStats(text); if (!best || String(parsed.savedAt) > String(best.savedAt)) best = { ...parsed, from }; } catch (e) { this.events.add("stats_loaded", { error: `${from}: ${e.message}` }); }
    };
    if (this.statsFile) consider(readStatsFile(this.statsFile), "local file");
    if (this.stateDocs?.load) { try { consider(await this.stateDocs.load(STATS_TAG), "Saved Messages"); } catch { /* offline: the local copy is used */ } }
    return best;
  }

  /**
   * Restart warming: restore usage statistics and the dashboard-set tunables, then load only the records that were popular
   * (best decayed score, with proven streams first), in bounded chunks, plus a few top artists' metadata. The catalogue is never preloaded.
   */
  async warmUp() {
    const t0 = this.perf();
    const stats = await this._loadStats();
    if (!stats) { this.events.add("stats_loaded", { count: 0, reason: "no saved statistics" }); return { records: 0, artists: 0 }; }
    try { this.tunables = sanitizeTunables(stats.tunables); if (this.envLocked) delete this.tunables.enabled; Object.assign(this.cfg, this.tunables); } catch { this.tunables = {}; }
    const now = this.now(), hl = this.halfLifeMs;
    for (const s of stats.entries.slice(0, this.cfg.ledgerMax)) this.ledger.set(s.id, s);
    for (const a of stats.artists.slice(0, 300)) this.artists.set(a.key, { name: a.name, count: a.count, at: a.at });
    let loaded = 0;
    if (this.enabled) {
      const ranked = [...this.ledger.values()].map((s) => ({ s, u: s.utility(now, hl) })).filter((x) => x.u >= 0.5 || x.s.ok > 0)
        .sort((a, b) => (b.s.okNow(now, hl) > 0) - (a.s.okNow(now, hl) > 0) || b.u - a.u).slice(0, this.cfg.warmMax);
      const ids = ranked.map((x) => x.s.id);
      for (let i = 0; i < ids.length && this._mayGrow(); i += 200) {
        const got = this.cold.getMany(ids.slice(i, i + 200));
        for (const id of ids.slice(i, i + 200)) { const rec = got.get(id); if (rec && this._admit(rec, { reason: "restart warming" })) loaded++; }
        await new Promise((r) => setImmediate(r)); // never hog the event loop while the app is starting
      }
      for (const e of [...this.warm.values()]) this._retier(e.id);
    }
    const topArtists = [...this.artists].sort((a, b) => b[1].count - a[1].count).slice(0, 20);
    for (const [key, a] of topArtists) { try { this._artistMeta(key, a.name); } catch { /* metadata only */ } }
    this.counters.warmedRecords = loaded; this.warmedAt = this.now();
    this.events.add("cache_warmed", { records: loaded, artists: topArtists.length, ms: Math.round(this.perf() - t0), reason: `from ${stats.from}` });
    return { records: loaded, artists: topArtists.length };
  }

  /** Share the indexing guard's safety margin and the configured memory limit, so there is one setting for both. */
  bind({ safetyPercent, limitFallback } = {}) {
    if (safetyPercent) this.monitor.safetyPercent = safetyPercent;
    if (limitFallback) this.monitor.limitFallback = limitFallback;
  }

  // ---- lifecycle ----------------------------------------------------------------------------------------------------
  start({ tickMs = this.cfg.memory.tickMs } = {}) {
    if (this.started) return;
    this.started = true;
    const every = (fn, ms) => { const t = setInterval(() => fn().catch(() => {}), ms); t.unref?.(); this.timers.push(t); };
    every(() => this.tick(), tickMs);
    every(() => this.pollDelivery(), this.cfg.deliveryPollMs);
    this.tick().catch(() => {});
  }
  async stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = []; this.started = false;
    await this.flush({ force: true });
  }
  /** Forget every in-memory cache (the index itself is untouched). Used when the whole index is reloaded. */
  reset() {
    this.hot.clear(); this.warm.clear(); this.hotBytes = 0; this.warmBytes = 0;
    this.memo.clear(); this.negative.clear(); this.artistCache.clear(); this.pending = []; this.pendingAll = false; this.cold.reset();
  }

  // ---- dashboard controls -------------------------------------------------------------------------------------------
  updateSettings(input) {
    const changes = sanitizeTunables(input);
    if (this.envLocked) delete changes.enabled;
    if (!Object.keys(changes).length) return this.settings();
    const wasEnabled = this.enabled;
    Object.assign(this.cfg, changes); Object.assign(this.tunables, changes);
    this.dirty = true;
    if (wasEnabled && !this.enabled) this.reset();
    this.events.add("settings_changed", { reason: Object.entries(changes).map(([k, v]) => `${k}=${v}`).join(", ") });
    if (this.monitor.last) this._applyBudget(this.monitor.last);
    return this.settings();
  }
  settings() {
    const c = this.cfg;
    return { enabled: this.enabled, lockedByEnvironment: this.envLocked, halfLifeHours: c.halfLifeHours, promotePerSearch: c.promotePerSearch, hotMinSuccessScore: c.hotMinSuccessScore, hotMinScore: c.hotMinScore,
      hotDemoteRatio: c.hotDemoteRatio, maxCacheBytes: c.maxCacheBytes, retentionDays: c.retentionDays, logLevel: c.logLevel };
  }
  /**
   * Clear temporary data. scope "cache": Hot, Warm, remembered queries, known misses, artist metadata (entries with an
   * active stream stay). scope "stats": also forget usage history. The index is not reachable from here.
   */
  clearTemporary(scope = "cache") {
    let removed = 0;
    for (const map of [this.hot, this.warm]) for (const e of [...map.values()]) if (!this._pinned(e.id)) { this._drop(e, "", { count: false }); removed++; }
    this.memo.clear(); this.negative.clear(); this.artistCache.clear(); this.cold.reset();
    if (scope === "stats") { this.ledger.clear(); this.artists.clear(); this.dirty = true; }
    this.events.add("cache_cleared", { count: removed, reason: scope === "stats" ? "cache and usage statistics" : "cache" });
    return { removed, scope };
  }

  // ---- reporting ----------------------------------------------------------------------------------------------------
  /** Everything the dashboard shows. Values are marked "measured" (read from the runtime or database) or "estimated" (computed from a model). */
  async snapshot({ topN = 10 } = {}) {
    const total = this.cold.count(0);
    const snap = this.monitor.last || await this.monitor.sample();
    const now = this.now(), hl = this.halfLifeMs;
    const c = this.counters;
    const hits = c.searchHot + c.searchWarm + c.searchNegative, lookups = hits + c.searchCold;
    const topSongs = [...this.ledger.values()].filter((s) => s.ok > 0).sort((a, b) => b.ok - a.ok || b.okNow(now, hl) - a.okNow(now, hl)).slice(0, topN);
    const recs = this.cold.getMany(topSongs.map((s) => s.id));
    const topArtists = [...this.artists].map(([key, a]) => ({ key, name: a.name, score: a.count * 2 ** (-(now - a.at) / hl) })).sort((a, b) => b.score - a.score).slice(0, topN);
    const memoBytes = [...this.memo.values()].reduce((n, m) => n + memoCost(m.ids.length), 0);
    const ledgerBytes = this.ledger.size * 240, negBytes = this.negative.size * NEG_COST, artistBytes = this.artistCache.size * 200;
    const hotCount = this.hot.size, warmCount = this.warm.size;
    return {
      measuredAt: new Date(now).toISOString(), enabled: this.enabled, store: this.cold.kind, indexFeatures: this.cold.features,
      catalogue: {
        totalIndexedFiles: total, source: "persistent index (row count)", distinctSongs: this.cold.distinctSongs(), audioVariants: total,
        hot: hotCount, warm: warmCount, cold: Math.max(0, total - hotCount - warmCount), cached: hotCount + warmCount,
        cachedPercent: total ? Math.round(((hotCount + warmCount) / total) * 10000) / 100 : 0, indexFileBytes: this.cold.dbBytes(),
      },
      performance: {
        searches: c.searches, hotHits: c.searchHot, warmHits: c.searchWarm, negativeHits: c.searchNegative, coldLookups: c.searchCold, failedColdLookups: c.failedCold,
        hitRate: lookups ? Math.round((hits / lookups) * 10000) / 100 : null, singleFlightShared: c.singleFlightShared,
        lookups: { hot: c.lookupHot, warm: c.lookupWarm, cold: c.lookupCold },
        latencyMs: { hot: this.samples.hot.summary(), warm: this.samples.warm.summary(), cold: this.samples.cold.summary(), negative: this.samples.negative.summary(), streamPrepCold: this.samples.lookupCold.summary() },
        promotions: c.promotions, promotionsToHot: c.promotionsHot, demotions: c.demotions, evictions: c.evictions, invalidations: c.invalidations, admissionsRefused: c.admissionsRefused,
        streams: { successful: c.streamsOk, partial: c.streamsPartial, failed: c.streamsFailed, deliveryMatched: c.deliveryMatched, deliveryUnmatched: c.deliveryUnmatched },
        warmedOnStart: c.warmedRecords,
        topArtists: topArtists.map((a) => ({ name: a.name, score: Math.round(a.score * 100) / 100, songs: this.artistCache.get(a.key)?.songs ?? null })),
        topSongs: topSongs.map((s) => ({ id: s.id, title: recs.get(s.id)?.title || null, artist: recs.get(s.id)?.artist || null, streams: s.ok, partial: s.partial, failed: s.fail, tier: this.tierOf(s.id), lastSuccess: s.lastOk ? new Date(s.lastOk).toISOString() : null })),
      },
      memory: {
        state: this.monitor.state, since: new Date(this.monitor.since).toISOString(), transitions: this.monitor.transitions,
        measured: {
          rssBytes: snap.rssBytes, heapUsedBytes: snap.heapUsedBytes, heapTotalBytes: snap.heapTotalBytes, heapLimitBytes: snap.heapLimitBytes,
          externalBytes: snap.externalBytes, arrayBuffersBytes: snap.arrayBuffersBytes, containerWorkingSetBytes: snap.workingSetBytes, containerScope: snap.workingSetScope,
          containerLimitBytes: snap.limitBytes, limitSource: snap.limitSource, safeLimitBytes: snap.usableBytes, headroomBytes: snap.headroomBytes,
          usedFractionOfSafeLimit: snap.fraction == null ? null : Math.round(snap.fraction * 1000) / 1000,
        },
        estimated: {
          hotBytes: this.hotBytes, warmBytes: this.warmBytes, queryMemoBytes: memoBytes, usageStatsBytes: ledgerBytes, negativeCacheBytes: negBytes, artistCacheBytes: artistBytes,
          cacheTotalBytes: this.cachedBytes + memoBytes + ledgerBytes + negBytes + artistBytes,
          streamBuffersBytes: this.active.size * 2 * 256 * 1024, activeStreams: this.active.size,
          telegramClient: "included in RSS / external; not measurable on its own",
        },
        budget: { allowedBytes: Math.round(this.allowed), budgetBytes: Math.round(this.budget), growthCeilingBytes: this.ceiling == null ? null : Math.round(this.ceiling), maxCacheBytes: this.cfg.maxCacheBytes },
      },
      settings: this.settings(),
      events: this.events.summary(),
    };
  }
}
