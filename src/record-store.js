// Where the song index lives. On Node 22.13+ it is a SQLite file (built into Node, no dependency), so the
// index does not sit in the JavaScript heap. Older Node, or INDEX_STORE=memory, falls back to plain Maps.
//
// The database is working storage only. The durable copies are unchanged: index-v1.json in DATA_DIR and the
// snapshot in Telegram Saved Messages. It is rebuilt from those on every start.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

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
  constructor(db, table) {
    this.db = db;
    db.exec(`CREATE TABLE ${table} (k TEXT UNIQUE NOT NULL, v TEXT NOT NULL, hay TEXT)`);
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

export function createIndexStore(dir, mode = process.env.INDEX_STORE || "sqlite") {
  if (mode !== "memory") {
    try {
      const db = openDatabase(dir);
      return { kind: "sqlite", records: new SqliteMap(db, "records"), songs: new SqliteMap(db, "songs") };
    } catch (e) {
      console.warn(`[Index] SQLite is unavailable (${e.message}); keeping the index in memory`);
    }
  }
  return { kind: "memory", records: new Map(), songs: new Map() };
}
