// The Cold tier: the complete catalogue, read through bounded queries. It is the source of truth; the Hot and Warm
// caches are copies of small parts of it. Two interchangeable implementations:
//   SqliteColdIndex  - indexed queries against the SQLite record table (artist links, FTS5 trigram, title key).
//   MemoryColdIndex  - the same interface over the plain-Map fallback store (INDEX_STORE=memory or no SQLite).
// Both rank with the addon's original relevance rule (see keys.js), so a search returns the same songs in the same
// order whichever store is behind it.
import { artistKeys, normalize, tokens, rankCandidates, prefixEnd } from "./keys.js";

const DEFAULT_CAP = 300;
const ARTIST_MEMO_MAX = 2000;

/** Bounded Map used as an LRU: the least recently used key is dropped first. */
class Lru {
  constructor(max) { this.max = max; this.map = new Map(); }
  get(k) { if (!this.map.has(k)) return undefined; const v = this.map.get(k); this.map.delete(k); this.map.set(k, v); return v; }
  set(k, v) { this.map.delete(k); this.map.set(k, v); while (this.map.size > this.max) this.map.delete(this.map.keys().next().value); }
  delete(k) { this.map.delete(k); }
  clear() { this.map.clear(); }
  get size() { return this.map.size; }
  keys() { return this.map.keys(); }
}

class ColdBase {
  constructor(records, songs, { candidateCap = DEFAULT_CAP, now = Date.now } = {}) {
    this.records = records;
    this.songs = songs;
    this.cap = candidateCap;
    this.now = now;
    this.known = new Lru(ARTIST_MEMO_MAX); // artist key -> boolean, so a non-artist word costs one lookup once
    this._count = { at: 0, n: 0 };
  }

  /** A new or changed record can make a remembered "no such artist" wrong; forget those keys. */
  noteChange(rec) {
    if (rec) for (const key of artistKeys(rec.artist)) this.known.delete(key);
    this._count.at = 0;
  }
  reset() { this.known.clear(); this._count.at = 0; }

  /** Longest run of leading or trailing query words that is a known artist key, or null. */
  detectArtist(qt) {
    for (let len = Math.min(qt.length, 4); len >= 1; len--) {
      for (const start of len === qt.length ? [0] : [0, qt.length - len]) {
        const key = qt.slice(start, start + len).join(" ");
        if (key.length >= 3 && this.artistKnown(key)) return { key, start, len };
      }
    }
    return null;
  }
  artistKnown(key) {
    let v = this.known.get(key);
    if (v === undefined) { v = this._artistExists(key); this.known.set(key, v); }
    return v;
  }

  /** Total indexed audio files, read from the store itself (not from any cache). Re-read at most every `ttl` ms. */
  count(ttl = 2000) {
    const t = this.now();
    if (t - this._count.at > ttl) this._count = { at: t, n: this._countRows() };
    return this._count.n;
  }
  get(id) { return this.records.get(id); }
}

export class SqliteColdIndex extends ColdBase {
  get kind() { return "sqlite"; }
  _countRows() { return this.records.countRows(); }
  _artistExists(key) { return this.records.artistCount(key, 1) > 0; }
  getMany(ids) { return this.records.getMany(ids); }
  distinctSongs() { return this.records.distinctSongs(); }
  dbBytes() { return this.records.dbBytes(); }
  get features() { return this.records.features; }

  /**
   * One ranked, bounded page for a text query. Candidate sources, each capped: exact title (indexed), the artist
   * named in the query (its own index range), and the FTS5 trigram text index. They are merged and ranked with the
   * original rule, so with fewer than `cap` matches the result equals a full scan.
   */
  search(q, { limit = 25, cursor = null } = {}) {
    const qt = tokens(q);
    if (!qt.length) return { rows: [], ids: [], nextCursor: null, matched: 0, strategy: "empty", artist: null };
    const qNorm = normalize(q);
    const found = new Map();
    const add = (list) => { for (const c of list) if (!found.has(c.rid)) found.set(c.rid, c); };
    const minHits = Math.ceil(qt.length * 0.6);
    const art = this.detectArtist(qt);
    if (art) {
      add(this.records.artistFilter(art.key, qt, qt.length, this.cap));
      if (found.size < limit && minHits < qt.length) add(this.records.artistFilter(art.key, qt, minHits, this.cap));
    }
    const { candidates, strategy } = this.records.searchCandidates(qNorm, qt, { cap: this.cap, wantRelaxed: found.size < limit });
    add(candidates);
    const ranked = rankCandidates([...found.values()], q, { limit, cursor });
    return { ...ranked, strategy: art ? `artist+${strategy}` : strategy, artist: art ? art.key : null };
  }

  /** One keyset page of a single artist's songs: exact key, or every artist key starting with it. */
  browseArtist(key, { prefix = false, cursor = null, limit = 25 } = {}) {
    const raw = this.records.artistPage(key, { prefix, after: cursor, limit: limit + 1 });
    const seen = new Set(), rows = [];
    for (const r of raw) if (!seen.has(r.rid)) { seen.add(r.rid); rows.push(r); }
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { rows: page.map((r) => r.rec), nextCursor: rows.length > limit && last ? { key: last.key, rid: last.rid } : null };
  }
  artistTotal(key, cap = 100000) { return this.records.artistCount(key, cap); }
}

export class MemoryColdIndex extends ColdBase {
  get kind() { return "memory"; }
  _countRows() { return this.records.size; }
  _artistExists(key) { for (const rec of this.records.values()) if (artistKeys(rec.artist).includes(key)) return true; return false; }
  getMany(ids) { const out = new Map(); for (const id of ids) { const r = this.records.get(id); if (r) out.set(id, r); } return out; }
  distinctSongs() { return this.songs.size; }
  dbBytes() { return 0; }
  get features() { return { fts: false, ftsError: "in-memory index" }; }

  search(q, { limit = 25, cursor = null } = {}) {
    const qt = tokens(q);
    if (!qt.length) return { rows: [], ids: [], nextCursor: null, matched: 0, strategy: "empty", artist: null };
    const min = Math.ceil(qt.length * 0.6);
    const cands = [];
    let rid = 0;
    for (const rec of this.records.values()) {
      rid++;
      const hay = rec.hay || "";
      let hit = 0;
      for (const t of qt) if (hay.includes(t)) hit++;
      if (hit >= min) cands.push({ rid, rec });
    }
    return { ...rankCandidates(cands, q, { limit, cursor }), strategy: "memory-scan", artist: null };
  }

  browseArtist(key, { prefix = false, cursor = null, limit = 25 } = {}) {
    const hi = prefix ? prefixEnd(key) : key + "\u0000";
    const all = [];
    let rid = 0;
    for (const rec of this.records.values()) {
      rid++;
      for (const k of artistKeys(rec.artist)) if (k >= key && k < hi) all.push({ key: k, rid, rec });
    }
    all.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.rid - b.rid));
    const after = cursor ? all.findIndex((r) => r.key > cursor.key || (r.key === cursor.key && r.rid > cursor.rid)) : 0;
    const from = after === -1 ? all.length : after;
    const seen = new Set(), rows = [];
    for (const r of all.slice(from)) { if (!seen.has(r.rid)) { seen.add(r.rid); rows.push(r); } if (rows.length > limit) break; }
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { rows: page.map((r) => r.rec), nextCursor: rows.length > limit && last ? { key: last.key, rid: last.rid } : null };
  }
  artistTotal(key, cap = 100000) { let n = 0; for (const rec of this.records.values()) { if (artistKeys(rec.artist).includes(key) && ++n >= cap) break; } return n; }
}

/** Picks the implementation from what the store actually is. */
export function createColdIndex(records, songs, opts) {
  return typeof records.searchCandidates === "function" ? new SqliteColdIndex(records, songs, opts) : new MemoryColdIndex(records, songs, opts);
}
