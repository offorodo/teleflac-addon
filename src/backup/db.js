// Persistent backup database (SQLite, WAL). It is the source of truth for the backup index and queue, and it is
// deliberately a different file from the main index's working database: clearing or rebuilding one never touches the other.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { sameDuration } from "./identity.js";

export const SCHEMA_VERSION = 1;
export const JOB_STATES = ["pending", "processing", "waiting_floodwait", "waiting_window", "verifying", "completed", "failed", "missing", "needs_reconciliation"];
const ACTIVE_STATES = ["pending", "processing", "waiting_floodwait", "waiting_window", "verifying", "needs_reconciliation"];

function openSqlite(file) {
  const emit = process.emitWarning;
  let DatabaseSync;
  try {
    process.emitWarning = (w, ...r) => (/SQLite is an experimental/.test(String(w)) ? undefined : emit.call(process, w, ...r));
    ({ DatabaseSync } = createRequire(import.meta.url)("node:sqlite"));
  } finally { process.emitWarning = emit; }
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  return new DatabaseSync(file);
}

const ARCHIVE_COLS = ["channel_id", "message_id", "variant_key", "match_key", "format", "size", "duration", "title", "artist", "file_name", "mime",
  "doc_id", "source_peer", "source_msg_id", "source_id", "quality", "status", "verification", "is_duplicate", "duplicate_of", "backed_up_at", "last_reconciled_at", "scan_gen"];

export class BackupDb {
  constructor(file) {
    this.file = file;
    this.db = openSqlite(file);
    this.depth = 0;
    this._stmts = new Map();
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA cache_size=-8192; PRAGMA temp_store=FILE;");
    this.migrate();
  }
  close() { try { this.db.close(); } catch { /* already closed */ } }
  stmt(sql) { let s = this._stmts.get(sql); if (!s) { s = this.db.prepare(sql); this._stmts.set(sql, s); } return s; }
  run(sql, ...a) { return this.stmt(sql).run(...a); }
  get(sql, ...a) { return this.stmt(sql).get(...a); }
  all(sql, ...a) { return this.db.prepare(sql).all(...a); } // dynamic IN lists: not cached

  migrate() {
    this.db.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    const row = this.db.prepare("SELECT v FROM kv WHERE k='schema_version'").get();
    const have = row ? Number(row.v) : 0;
    if (have > SCHEMA_VERSION) throw new Error(`Backup database is newer (v${have}) than this code (v${SCHEMA_VERSION})`);
    if (have < 1) {
      this.db.exec(`
        CREATE TABLE archive_records (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          channel_id TEXT NOT NULL, message_id INTEGER NOT NULL,
          variant_key TEXT NOT NULL, match_key TEXT NOT NULL,
          format TEXT, size INTEGER, duration INTEGER, title TEXT, artist TEXT, file_name TEXT, mime TEXT,
          doc_id TEXT, source_peer TEXT, source_msg_id INTEGER, source_id TEXT, quality TEXT,
          status TEXT NOT NULL DEFAULT 'present',
          verification TEXT NOT NULL DEFAULT 'verified',
          is_duplicate INTEGER NOT NULL DEFAULT 0, duplicate_of INTEGER,
          backed_up_at INTEGER, last_reconciled_at INTEGER,
          scan_gen INTEGER NOT NULL DEFAULT 0,
          UNIQUE(channel_id, message_id)
        );
        CREATE INDEX ar_match ON archive_records(match_key, status);
        CREATE INDEX ar_variant ON archive_records(variant_key, status);
        CREATE INDEX ar_status ON archive_records(status, id);
        CREATE TABLE queue (
          job_id INTEGER PRIMARY KEY AUTOINCREMENT,
          variant_key TEXT NOT NULL, dest_channel TEXT NOT NULL, match_key TEXT NOT NULL,
          format TEXT, size INTEGER, duration INTEGER, title TEXT, artist TEXT, file_name TEXT, quality TEXT,
          source_id TEXT, source_peer TEXT, source_msg_id INTEGER,
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, next_retry_at INTEGER,
          checkpoint TEXT, verification TEXT NOT NULL DEFAULT 'pending',
          lease_until INTEGER, archive_record_id INTEGER,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER,
          UNIQUE(variant_key, dest_channel)
        );
        CREATE INDEX q_status ON queue(status, next_retry_at, job_id);
        CREATE TABLE snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL, message_id INTEGER,
          created_at INTEGER NOT NULL, version INTEGER NOT NULL, archive_count INTEGER, queue_count INTEGER,
          sha256 TEXT, bytes INTEGER, status TEXT NOT NULL, verified_at INTEGER, error TEXT
        );
        CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, level TEXT, event TEXT, body TEXT);
      `);
      this.kvSet("schema_version", SCHEMA_VERSION);
    }
  }

  // ---- key/value state (JSON) ----
  kvGet(k, dflt = null) { const r = this.get("SELECT v FROM kv WHERE k=?", k); if (!r) return dflt; try { return JSON.parse(r.v); } catch { return dflt; } }
  kvSet(k, v) { this.run("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, JSON.stringify(v)); }
  kvPatch(k, patch, dflt = {}) { const cur = { ...dflt, ...(this.kvGet(k, {}) || {}), ...patch }; this.kvSet(k, cur); return cur; }

  /** Atomic section. Nested calls join the outer transaction. */
  tx(fn) {
    if (this.depth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth = 1;
    try { const out = fn(); this.db.exec("COMMIT"); return out; }
    catch (e) { try { this.db.exec("ROLLBACK"); } catch { /* nothing to roll back */ } throw e; }
    finally { this.depth = 0; }
  }

  // ---- archive records ----
  /** Insert or refresh one archive message. Returns { id, inserted, duplicate }. Duplicates are kept but flagged, never deleted. */
  /** Generation of the current/last archive scan. A row stamped with it was seen (or written) during that scan. */
  scanGen() { return Number(this.kvGet("scan_gen", 0)) || 0; }
  nextScanGen() { const g = this.scanGen() + 1; this.kvSet("scan_gen", g); return g; }
  upsertArchive(r) {
    const now = Date.now(), gen = r.scan_gen ?? this.scanGen();
    const ex = this.get("SELECT id, is_duplicate FROM archive_records WHERE channel_id=? AND message_id=?", String(r.channel_id), r.message_id);
    if (ex) {
      this.run(`UPDATE archive_records SET variant_key=?, match_key=?, format=?, size=?, duration=?, title=?, artist=?, file_name=?, mime=?,
        doc_id=COALESCE(?,doc_id), quality=?, status='present', verification=?, last_reconciled_at=?, scan_gen=? WHERE id=?`,
        r.variant_key, r.match_key, r.format, r.size, r.duration, r.title, r.artist, r.file_name, r.mime, r.doc_id ?? null, r.quality,
        r.verification || "verified", now, gen, ex.id);
      return { id: ex.id, inserted: false, duplicate: Boolean(ex.is_duplicate) };
    }
    const dup = this.get("SELECT id FROM archive_records WHERE variant_key=? AND status='present' AND is_duplicate=0 ORDER BY id LIMIT 1", r.variant_key);
    const info = this.run(`INSERT INTO archive_records (${ARCHIVE_COLS.join(",")}) VALUES (${ARCHIVE_COLS.map(() => "?").join(",")})`,
      String(r.channel_id), r.message_id, r.variant_key, r.match_key, r.format ?? null, r.size ?? null, r.duration ?? null, r.title ?? null,
      r.artist ?? null, r.file_name ?? null, r.mime ?? null, r.doc_id ?? null, r.source_peer ?? null, r.source_msg_id ?? null, r.source_id ?? null,
      r.quality ?? null, "present", r.verification || "verified", dup ? 1 : 0, dup ? dup.id : null, r.backed_up_at ?? null, now, gen);
    return { id: Number(info.lastInsertRowid), inserted: true, duplicate: Boolean(dup) };
  }
  archiveByMessage(channel, messageId) { return this.get("SELECT * FROM archive_records WHERE channel_id=? AND message_id=?", String(channel), messageId); }
  /** Which of these items already exist in the archive? One indexed query; returns the set of item indexes that match. */
  matchedIndexes(items) {
    if (!items.length) return new Set();
    const keys = [...new Set(items.map((i) => i.matchKey))];
    const rows = this.all(`SELECT match_key, duration FROM archive_records WHERE status='present' AND match_key IN (${keys.map(() => "?").join(",")})`, ...keys);
    const byKey = new Map();
    for (const r of rows) (byKey.get(r.match_key) || byKey.set(r.match_key, []).get(r.match_key)).push(r.duration || 0);
    const hit = new Set();
    items.forEach((it, i) => { if ((byKey.get(it.matchKey) || []).some((d) => sameDuration(d, it.duration))) hit.add(i); });
    return hit;
  }
  /** Keyset page over archive rows of one status. */
  pageArchive(afterId, limit, status = "present") {
    return this.all("SELECT * FROM archive_records WHERE id > ? AND status = ? ORDER BY id LIMIT ?", afterId, status, limit);
  }
  markArchiveMissing(id) { this.run("UPDATE archive_records SET status='missing', verification='failed', last_reconciled_at=? WHERE id=?", Date.now(), id); }
  touchArchive(ids) { if (ids.length) this.db.prepare(`UPDATE archive_records SET last_reconciled_at=? WHERE id IN (${ids.map(() => "?").join(",")})`).run(Date.now(), ...ids); }
  archiveCounts() {
    const r = this.get(`SELECT count(*) total,
      sum(status='present') present, sum(status='present' AND verification='verified') verified,
      sum(status='missing') missing, sum(is_duplicate=1 AND status='present') duplicates FROM archive_records`);
    const n = (x) => Number(x || 0);
    return { total: n(r.total), present: n(r.present), verified: n(r.verified), missing: n(r.missing), duplicates: n(r.duplicates) };
  }
  clearArchive() { this.run("DELETE FROM archive_records"); }

  // ---- queue ----
  enqueue(job) {
    const now = Date.now();
    const info = this.run(`INSERT OR IGNORE INTO queue (variant_key, dest_channel, match_key, format, size, duration, title, artist, file_name, quality,
      source_id, source_peer, source_msg_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)`,
      job.variant_key, String(job.dest_channel), job.match_key, job.format, job.size, job.duration, job.title, job.artist, job.file_name, job.quality,
      job.source_id, String(job.source_peer), job.source_msg_id, now, now);
    return Number(info.changes) > 0;
  }
  job(id) { return this.get("SELECT * FROM queue WHERE job_id=?", id); }
  jobByVariant(variantKey, dest) { return this.get("SELECT * FROM queue WHERE variant_key=? AND dest_channel=?", variantKey, String(dest)); }
  /** variant_key -> job status for the keys that already have a job. */
  jobStatuses(keys, dest) {
    if (!keys.length) return new Map();
    const rows = this.all(`SELECT variant_key, status, job_id FROM queue WHERE dest_channel=? AND variant_key IN (${keys.map(() => "?").join(",")})`, String(dest), ...keys);
    return new Map(rows.map((r) => [r.variant_key, r]));
  }
  /** A completed job whose archive message was deleted. */
  markJobMissing(variantKey, dest) {
    return Number(this.run("UPDATE queue SET status='missing', verification='failed', updated_at=? WHERE variant_key=? AND dest_channel=? AND status='completed'", Date.now(), variantKey, String(dest)).changes);
  }
  /** Put a finished or missing job back in the queue (its backup no longer exists). */
  requeueJob(id) {
    this.run("UPDATE queue SET status='pending', attempts=0, last_error=NULL, next_retry_at=NULL, checkpoint=NULL, verification='pending', archive_record_id=NULL, completed_at=NULL, updated_at=? WHERE job_id=?", Date.now(), id);
  }
  updateJob(id, f) {
    const keys = Object.keys(f);
    this.db.prepare(`UPDATE queue SET ${keys.map((k) => `${k}=?`).join(",")}, updated_at=? WHERE job_id=?`).run(...keys.map((k) => (k === "checkpoint" && f[k] && typeof f[k] === "object" ? JSON.stringify(f[k]) : f[k])), Date.now(), id);
  }
  /** Next job that may run now. Jobs interrupted by a crash come first so they are reconciled before anything new is sent. */
  nextJob(now) {
    return this.get(`SELECT * FROM queue WHERE status IN ('needs_reconciliation','pending','waiting_window','waiting_floodwait')
      AND (next_retry_at IS NULL OR next_retry_at <= ?) ORDER BY (status='needs_reconciliation') DESC, job_id LIMIT 1`, now);
  }
  earliestRetry() { return this.get("SELECT min(next_retry_at) AS t FROM queue WHERE status IN ('pending','waiting_window','waiting_floodwait') AND next_retry_at IS NOT NULL")?.t ?? null; }
  /** After a restart nothing is truly in flight: anything mid-transfer must be checked against the archive before it is retried. */
  recoverInterrupted() {
    const r = this.run("UPDATE queue SET status='needs_reconciliation', lease_until=NULL, updated_at=? WHERE status IN ('processing','verifying')", Date.now());
    return Number(r.changes);
  }
  queueCounts() {
    const out = Object.fromEntries(JOB_STATES.map((s) => [s, 0]));
    for (const r of this.all("SELECT status, count(*) n FROM queue GROUP BY status")) out[r.status] = Number(r.n);
    out.total = Object.values(out).reduce((a, b) => a + b, 0);
    return out;
  }
  failedJobs(limit = 50) { return this.all("SELECT job_id, title, artist, format, size, attempts, last_error, updated_at FROM queue WHERE status='failed' ORDER BY updated_at DESC LIMIT ?", limit); }
  retryFailed(maxAttemptsReset = true) {
    const r = this.run(`UPDATE queue SET status='pending', next_retry_at=NULL, ${maxAttemptsReset ? "attempts=0," : ""} updated_at=? WHERE status='failed' AND (last_error IS NULL OR last_error NOT LIKE 'permanent:%')`, Date.now());
    return Number(r.changes);
  }
  pageQueue(afterId, limit, statuses = ACTIVE_STATES) {
    return this.all(`SELECT * FROM queue WHERE job_id > ? AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY job_id LIMIT ?`, afterId, ...statuses, limit);
  }

  // ---- snapshots ----
  addSnapshot(s) { return Number(this.run("INSERT INTO snapshots(channel_id,message_id,created_at,version,archive_count,queue_count,sha256,bytes,status,verified_at,error) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    String(s.channel_id), s.message_id ?? null, s.created_at, s.version, s.archive_count ?? null, s.queue_count ?? null, s.sha256 ?? null, s.bytes ?? null, s.status, s.verified_at ?? null, s.error ?? null).lastInsertRowid); }
  updateSnapshot(id, f) { const k = Object.keys(f); this.db.prepare(`UPDATE snapshots SET ${k.map((x) => `${x}=?`).join(",")} WHERE id=?`).run(...k.map((x) => f[x]), id); }
  snapshots(limit = 50) { return this.all("SELECT * FROM snapshots ORDER BY created_at DESC, id DESC LIMIT ?", limit); }

  // ---- events (bounded) ----
  addEvent(e) {
    this.run("INSERT INTO events(at,level,event,body) VALUES (?,?,?,?)", e.at, e.level, e.event, JSON.stringify(e));
    if (Math.random() < 0.02) this.run("DELETE FROM events WHERE id <= (SELECT max(id) - 2000 FROM events)");
  }
  events(limit = 100, level = null) {
    const rows = level ? this.all("SELECT body FROM events WHERE level=? ORDER BY id DESC LIMIT ?", level, limit) : this.all("SELECT body FROM events ORDER BY id DESC LIMIT ?", limit);
    return rows.map((r) => JSON.parse(r.body));
  }
}
