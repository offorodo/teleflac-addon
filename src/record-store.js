// Where the song index lives. On Node 22.13+ it is a SQLite file (built into Node, no dependency), so the
// index does not sit in the JavaScript heap. Older Node, or INDEX_STORE=memory, falls back to plain Maps.
//
// The database is working storage only. The durable copies are unchanged: index-v1.json in DATA_DIR and the
// snapshot in Telegram Saved Messages. It is rebuilt from those on every start.
//
// The `records` table also carries derived, indexed columns (normalized title, artist contributors, an FTS5
// trigram text index) so the cache manager can answer searches with bounded, indexed queries. None of these
// columns is ever written to index-v1.json or the snapshot: they are recomputed from each record on insert.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { artistKeys, titleKey, normalize, prefixEnd } from "./cache/keys.js";
import { formatInfo } from "./util.js";

let serial = 0;

function openDatabase(dir) {
  const emit = process.emitWarning;
  let DatabaseSync;
  try {
    process.emitWarning = (w, ...rest) => (/SQLite is an experimental/.test(String(w)) ? undefined : emit.call(process, w, ...rest));
    ({ DatabaseSync } = createRequire(import.meta.url)("node:sqlite"));
  } finally {
    process.emitWarning = emit;
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `index-work-${process.pid}-${++serial}.db`);
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-4096;");
  // The open handle keeps the file alive; unlinking now means a crash or restart leaves nothing behind.
  if (process.platform !== "win32") fs.rmSync(file, { force: true });
  return db;
}

/** The subset of the Map interface the addon uses, backed by one SQLite table. Insertion order is kept. */
class SqliteMap {
  static clears = 0;
  constructor(db, table, { extraColumns = "" } = {}) {
    this.db = db;
    db.exec(`CREATE TABLE ${table} (k TEXT UNIQUE NOT NULL, v TEXT NOT NULL, hay TEXT${extraColumns})`);
    const p = (sql) => db.prepare(sql.replaceAll("$t", table));
    this.q = {
      get: p("SELECT v FROM $t WHERE k = ?"),
      has: p("SELECT 1 FROM $t WHERE k = ?"),
      set: p("INSERT INTO $t (k, v, hay) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, hay = excluded.hay"),
      del: p("DELETE FROM $t WHERE k = ?"),
      clear: p("DELETE FROM $t"),
      count: p("SELECT count(*) AS n FROM $t"),
      page: p("SELECT rowid AS r, k, v FROM $t WHERE rowid > ? ORDER BY rowid LIMIT 500"),
    };
    this.table = table;
    this._size = 0;
    this.epoch = `${process.pid}-${Date.now()}-${table}`; // identifies this working database; rowids are only comparable within one epoch
    this.q.pageN = p("SELECT rowid AS r, v FROM $t WHERE rowid > ? ORDER BY rowid LIMIT ?");
  }
  /** Keyset page for readers outside the addon's own flow (the backup comparer): { cursor, value } rows after a rowid. */
  pageAfter(after = 0, limit = 500) {
    return this.q.pageN.all(Number(after) || 0, Math.max(1, Math.min(5000, limit | 0))).map((row) => ({ cursor: row.r, value: JSON.parse(row.v) }));
  }
  get size() { return this._size; }
  /** Exact row count straight from the database (not the in-process counter). */
  countRows() { return Number(this.q.count.get().n); }


  get(k) { const row = this.q.get.get(String(k)); return row ? JSON.parse(row.v) : undefined; }
  has(k) { return Boolean(this.q.has.get(String(k))); }
  set(k, value) {
    const fresh = !this.has(k);
    this.q.set.run(String(k), JSON.stringify(value), typeof value?.hay === "string" ? value.hay : null);
    if (fresh) this._size++;
    return this;
  }
  delete(k) {
    const gone = Number(this.q.del.run(String(k)).changes) > 0;
    if (gone) this._size--;
    return gone;
  }
  clear() { this.q.clear.run(); this._size = 0; this.epoch = `${process.pid}-${Date.now()}-${this.table}-${++SqliteMap.clears}`; } // rowids restart after a clear, so readers must start over
  // Read in pages, so callers may delete entries while iterating and no cursor is held open.
  *entries() {
    for (let after = 0; ;) {
      const rows = this.q.page.all(after);
      if (!rows.length) return;
      for (const row of rows) yield [row.k, JSON.parse(row.v)];
      after = rows[rows.length - 1].r;
    }
  }
  beginBatch() {
    try { this.db.exec("BEGIN"); } catch { return () => {}; }
    let done = false;
    return (commit = true) => { if (done) return; done = true; try { this.db.exec(commit ? "COMMIT" : "ROLLBACK"); } catch {} };
  }
  *values() { for (const [, v] of this.entries()) yield v; }
  *keys() { for (const [k] of this.entries()) yield k; }
  [Symbol.iterator]() { return this.entries(); }

  /** Records whose `hay` contains at least `min` of the words. Filtering in SQL avoids parsing every record. */
  matching(words, min) {
    const hits = words.map(() => "(instr(hay, ?) > 0)").join(" + ");
    const rows = this.db.prepare(`SELECT v FROM ${this.table} WHERE (${hits}) >= ? ORDER BY rowid`).all(...words, min);
    return rows.map((row) => JSON.parse(row.v));
  }
}

const KNOWN_FORMATS = new Set(["flac", "aac", "wav", "mp3", "opus", "m4a", "ogg", "wma", "aif", "aiff"]);
/** The format label the manager shows and filters by. */
export function recordFormat(rec) {
  const ext = String(formatInfo(rec.fileName, rec.mime).ext || "").toLowerCase();
  return KNOWN_FORMATS.has(ext) ? ext : "other";
}

const RECORD_COLUMNS = ", title_key TEXT, title_lc TEXT, artist_norm TEXT, artist_lc TEXT, fname_key TEXT, peer TEXT, fmt TEXT, size INTEGER, dur INTEGER, date INTEGER, msg INTEGER";

/** Column values derived from a record, in the order of RECORD_COLUMNS. */
function derive(rec) {
  return [
    titleKey(rec.title || "Untitled"), String(rec.title || "Untitled").toLowerCase(), normalize(rec.artist || ""), String(rec.artist || "").toLowerCase(), String(rec.fileName || "").toLowerCase(),
    String(rec.peerId ?? ""), recordFormat(rec),
    Number(rec.size) || 0, Number(rec.duration) || 0, Number(rec.date) || 0, Number(rec.msgId) || 0,
  ];
}

// Long, broad queries must stay cheap. At most this many candidate rows are read per query phase.
const DEFAULT_CANDIDATE_CAP = 300;
const FTS_MIN_TOKEN = 3; // the trigram index cannot match words shorter than three characters
const quote = (s) => `"${String(s).replaceAll('"', '""')}"`;

/**
 * The song table, with extra derived columns and indexes for the cache manager's cold tier:
 *   - title_key (indexed): exact-title lookups.
 *   - artist_links (artist_key, rid): one row per credited contributor, so artist, featured-artist and
 *     collaboration searches are indexed prefix-range queries with keyset pagination.
 *   - records_fts (FTS5 trigram over `hay`): indexed substring search, the same semantics as the original `instr` scan.
 * If this SQLite build has no FTS5, search falls back to a bounded scan and `features.fts` is false.
 */
class RecordTable extends SqliteMap {
  constructor(db) {
    super(db, "records", { extraColumns: RECORD_COLUMNS });
    db.exec("CREATE INDEX records_title ON records(title_key)");
    db.exec("CREATE INDEX records_sort ON records(title_lc, artist_lc)"); // the manager's default order: pages need no sort
    db.exec("CREATE TABLE artist_links (artist_key TEXT NOT NULL, rid INTEGER NOT NULL, PRIMARY KEY (artist_key, rid)) WITHOUT ROWID");
    this.features = { fts: false, ftsError: null };
    try {
      db.exec("CREATE VIRTUAL TABLE records_fts USING fts5(hay, content='', contentless_delete=1, tokenize='trigram')");
      this.features.fts = true;
    } catch (e) { this.features.ftsError = e.message; }
    const p = (sql) => db.prepare(sql);
    this.r = {
      find: p("SELECT rowid AS rid, v FROM records WHERE k = ?"),
      upsert: p(`INSERT INTO records (k, v, hay, title_key, title_lc, artist_norm, artist_lc, fname_key, peer, fmt, size, dur, date, msg) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(k) DO UPDATE SET v = excluded.v, hay = excluded.hay, title_key = excluded.title_key, title_lc = excluded.title_lc, artist_norm = excluded.artist_norm,
          artist_lc = excluded.artist_lc, fname_key = excluded.fname_key, peer = excluded.peer, fmt = excluded.fmt, size = excluded.size, dur = excluded.dur, date = excluded.date, msg = excluded.msg
        RETURNING rowid AS rid`),
      linkAdd: p("INSERT OR IGNORE INTO artist_links (artist_key, rid) VALUES (?, ?)"),
      linkDel: p("DELETE FROM artist_links WHERE artist_key = ? AND rid = ?"),
      del: p("DELETE FROM records WHERE k = ?"),
      byTitle: p("SELECT rowid AS rid, v FROM records WHERE title_key = ? ORDER BY rowid LIMIT ?"),
      pages: p("SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()"),
    };
    if (this.features.fts) {
      this.r.ftsAdd = p("INSERT INTO records_fts (rowid, hay) VALUES (?, ?)");
      this.r.ftsDel = p("DELETE FROM records_fts WHERE rowid = ?");
    }
  }

  set(k, value) {
    k = String(k);
    const old = this.r.find.get(k);
    if (old) {
      const oldRec = JSON.parse(old.v);
      for (const key of artistKeys(oldRec.artist)) this.r.linkDel.run(key, old.rid);
      if (this.features.fts) this.r.ftsDel.run(old.rid);
    }
    const hay = typeof value?.hay === "string" ? value.hay : null;
    const { rid } = this.r.upsert.get(k, JSON.stringify(value), hay, ...derive(value));
    for (const key of artistKeys(value.artist)) this.r.linkAdd.run(key, rid);
    if (this.features.fts && hay) this.r.ftsAdd.run(rid, hay);
    if (!old) this._size++;
    return this;
  }

  delete(k) {
    k = String(k);
    const old = this.r.find.get(k);
    if (!old) return false;
    const rec = JSON.parse(old.v);
    for (const key of artistKeys(rec.artist)) this.r.linkDel.run(key, old.rid);
    if (this.features.fts) this.r.ftsDel.run(old.rid);
    this.r.del.run(k);
    this._size--;
    return true;
  }

  clear() {
    super.clear(); // empties the table and starts a new epoch, so the backup comparer restarts its pass
    this.db.exec("DELETE FROM artist_links");
    if (this.features.fts) this.db.exec("DELETE FROM records_fts");
  }

  /** Approximate size of the database file in bytes. */
  dbBytes() { return Number(this.r.pages.get().bytes) || 0; }

  /** Records by id, in the order given, skipping missing ones. Reads in chunks so the statement stays small. */
  getMany(ids) {
    const out = new Map();
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const rows = this.db.prepare(`SELECT k, v FROM records WHERE k IN (${chunk.map(() => "?").join(",")})`).all(...chunk);
      for (const row of rows) out.set(row.k, JSON.parse(row.v));
    }
    return out;
  }

  /**
   * Candidate rows for a text query, as { rid, rec }, never more than `cap` per phase. The caller ranks them with
   * the original relevance rule. Phases: exact title (indexed), the whole query as a phrase, every word (AND),
   * then, only when words may be missing, any-of with a hit-count filter.
   */
  searchCandidates(qNorm, qt, { cap = DEFAULT_CANDIDATE_CAP, wantRelaxed = true } = {}) {
    const found = new Map();
    const add = (rows) => { for (const row of rows) if (!found.has(row.rid)) found.set(row.rid, { rid: row.rid, rec: JSON.parse(row.v) }); };
    const minHits = Math.ceil(qt.length * 0.6);
    const verify = (words) => `((${words.map(() => "(instr(r.hay, ?) > 0)").join(" + ")}) >= ?)`;
    add(this.r.byTitle.all(qNorm, cap));
    const long = qt.filter((t) => t.length >= FTS_MIN_TOKEN);
    if (!this.features.fts || !long.length) {
      const hits = qt.map(() => "(instr(hay, ?) > 0)").join(" + ");
      add(this.db.prepare(`SELECT rowid AS rid, v FROM records WHERE (${hits}) >= ? ORDER BY rowid LIMIT ?`).all(...qt, wantRelaxed ? minHits : qt.length, cap));
      return { candidates: [...found.values()], strategy: this.features.fts ? "scan-short" : "scan-nofts" };
    }
    const fts = (match, words, min, limit) => this.db.prepare(
      `SELECT r.rowid AS rid, r.v FROM records_fts JOIN records r ON r.rowid = records_fts.rowid WHERE records_fts MATCH ? AND ${verify(words)} LIMIT ?`,
    ).all(match, ...words, min, limit);
    if (qt.length > 1 && qNorm.length >= FTS_MIN_TOKEN) add(fts(quote(qNorm), qt, qt.length, cap));
    add(fts(long.map(quote).join(" AND "), qt, qt.length, cap));
    if (wantRelaxed && found.size < cap && qt.length > 1 && minHits < qt.length) {
      add(fts(long.map(quote).join(" OR "), qt, minHits, cap));
    }
    return { candidates: [...found.values()], strategy: "fts" };
  }

  /**
   * One keyset page of records credited to artists whose normalized key equals `key` (or starts with it).
   * `after` is { key, rid } from the previous page. Rows are ordered by (artist_key, rid), never by OFFSET.
   */
  artistPage(key, { prefix = false, after = null, limit = 25 } = {}) {
    const lo = key, hi = prefix ? prefixEnd(key) : key + "\u0000";
    const cond = after ? "AND (a.artist_key > ? OR (a.artist_key = ? AND a.rid > ?))" : "";
    const args = after ? [lo, hi, after.key, after.key, after.rid, limit] : [lo, hi, limit];
    const rows = this.db.prepare(
      `SELECT a.artist_key AS akey, a.rid AS rid, r.v AS v FROM artist_links a JOIN records r ON r.rowid = a.rid
       WHERE a.artist_key >= ? AND a.artist_key < ? ${cond} ORDER BY a.artist_key, a.rid LIMIT ?`,
    ).all(...args);
    return rows.map((row) => ({ key: row.akey, rid: row.rid, rec: JSON.parse(row.v) }));
  }

  /**
   * Songs credited to one artist key that also contain at least `min` of `words`, as { rid, rec }. Only that artist's
   * index range is read, so a title search inside an artist costs the size of the artist, not of the catalogue.
   */
  artistFilter(key, words, min, cap = DEFAULT_CANDIDATE_CAP) {
    if (!words.length) return [];
    const hits = words.map(() => "(instr(r.hay, ?) > 0)").join(" + ");
    return this.db.prepare(
      `SELECT a.rid AS rid, r.v AS v FROM artist_links a JOIN records r ON r.rowid = a.rid
       WHERE a.artist_key = ? AND (${hits}) >= ? ORDER BY a.rid LIMIT ?`,
    ).all(key, ...words, min, cap).map((row) => ({ rid: row.rid, rec: JSON.parse(row.v) }));
  }

  /** Bounded count of songs credited to one artist key (stops counting at `cap`). */
  artistCount(key, cap = 100000) {
    return Number(this.db.prepare("SELECT count(*) AS n FROM (SELECT 1 FROM artist_links WHERE artist_key = ? LIMIT ?)").get(key, cap).n);
  }

  /**
   * Songs that share normalized title, artist, duration and exact size, as the duplicate report groups them.
   * Grouping runs inside SQLite (spilling to a temp file, not RAM), and only `limit` groups are ever returned.
   */
  duplicateGroups(limit = 500) {
    const where = "title_key != '' AND title_key != 'untitled'", by = "GROUP BY title_key, artist_norm, dur, size HAVING count(*) > 1";
    this.db.exec("PRAGMA temp_store=FILE");
    try {
      const total = this.db.prepare(`SELECT count(*) AS groups, coalesce(sum(n), 0) AS entries FROM (SELECT count(*) AS n FROM records WHERE ${where} ${by})`).get();
      const keys = this.db.prepare(`SELECT title_key, artist_norm, dur, size FROM records WHERE ${where} ${by} ORDER BY min(rowid) LIMIT ?`).all(limit);
      const members = this.db.prepare("SELECT v FROM records WHERE title_key = ? AND artist_norm = ? AND dur = ? AND size = ? ORDER BY rowid");
      return {
        groups: keys.map((k) => members.all(k.title_key, k.artist_norm, k.dur, k.size).map((row) => JSON.parse(row.v))),
        totalGroups: Number(total.groups), totalEntries: Number(total.entries),
      };
    } finally { this.db.exec("PRAGMA temp_store=MEMORY"); }
  }

  /** Total songs indexed under distinct logical-song keys. */
  distinctSongs() { return Number(this.db.prepare("SELECT count(*) AS n FROM songs").get().n); }

  /**
   * The manager's filtered, sorted, paged view as one SQL query. Returns { rows, total }. Only `limit` records are
   * ever parsed. `sort` is one of title | artist | filename | size | duration | newest | oldest.
   */
  listPage({ q = "", format = "all", peer = "", minSize = 0, maxSize = 0, minDuration = 0, maxDuration = 0, peersMatchingQuery = [], sort = "title", limit = 50, offset = 0 }) {
    const where = [], args = [];
    if (format !== "all") { where.push("fmt = ?"); args.push(format); }
    if (peer) { where.push("peer = ?"); args.push(peer); }
    if (minSize) { where.push("size >= ?"); args.push(minSize); }
    if (maxSize) { where.push("size <= ?"); args.push(maxSize); }
    if (minDuration) { where.push("dur >= ?"); args.push(minDuration); }
    if (maxDuration) { where.push("dur <= ?"); args.push(maxDuration); }
    const needle = String(q).trim().toLowerCase();
    if (needle) {
      // Exactly the text the original list matched against: title, artist, album (none), file name, id, message id, peer.
      const parts = ["instr(title_lc || ' ' || artist_lc || ' ' || ' ' || fname_key || ' ' || lower(k) || ' ' || msg || ' ' || peer, ?) > 0"], pargs = [needle];
      if (peersMatchingQuery.length) { parts.push(`peer IN (${peersMatchingQuery.map(() => "?").join(",")})`); pargs.push(...peersMatchingQuery.map(String)); }
      where.push(`(${parts.join(" OR ")})`); args.push(...pargs);
    }
    const order = {
      title: "title_lc, artist_lc, rowid", artist: "artist_lc, title_lc, rowid", filename: "fname_key, title_lc, rowid",
      size: "size DESC, rowid", duration: "dur DESC, rowid", newest: "date DESC, msg DESC, rowid", oldest: "date, msg, rowid",
    }[sort] || "title_lc, artist_lc, rowid";
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = Number(this.db.prepare(`SELECT count(*) AS n FROM records ${clause}`).get(...args).n);
    const rows = this.db.prepare(`SELECT v FROM records ${clause} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, limit, offset).map((row) => JSON.parse(row.v));
    return { rows, total };
  }
}

export function createIndexStore(dir, mode = process.env.INDEX_STORE || "sqlite") {
  if (mode !== "memory") {
    try {
      const db = openDatabase(dir);
      return { kind: "sqlite", records: new RecordTable(db), songs: new SqliteMap(db, "songs") };
    } catch (e) {
      console.warn(`[Index] SQLite is unavailable (${e.message}); keeping the index in memory`);
    }
  }
  return { kind: "memory", records: new Map(), songs: new Map() };
}
