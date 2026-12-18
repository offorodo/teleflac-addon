// Daily snapshots of the backup index, kept in a separate private Telegram channel. Never the live database:
// the database is the source of truth, and a snapshot is only what lets a wiped disk (Render Free) come back.
//
// File format: gzip of NDJSON. First line a header, last line a footer, with record counts and a SHA-256 of every
// line in between. The gzip file's own SHA-256 goes in the Telegram caption. Generation and restore stream through
// keyset pages, so no snapshot ever exists as one in-memory object.
import fs from "node:fs";
import zlib from "node:zlib";
import crypto from "node:crypto";
import readline from "node:readline";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { SCHEMA_VERSION } from "./db.js";

export const SNAPSHOT_VERSION = 1;
export const SNAP_TAG = "tfbs1";
const MIN_VALID_KEPT = 3;
const tick = () => new Promise((r) => setImmediate(r));

export const captionOf = (m) => `${SNAP_TAG} v${m.version} a=${m.archive} q=${m.queue} sha=${m.sha256} t=${m.createdAt}`;
export function parseSnapshotCaption(c) {
  const m = new RegExp(`^${SNAP_TAG} v(\\d+) a=(\\d+) q=(\\d+) sha=([a-f0-9]{64}) t=(\\d+)`).exec(String(c || "").trim());
  return m ? { version: +m[1], archive: +m[2], queue: +m[3], sha256: m[4], createdAt: +m[5] } : null;
}
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** Generator of NDJSON lines, pulling rows by keyset in bounded batches. Collects the counts and content hash as it goes. */
function* lines(db, batch, summary) {
  const hash = crypto.createHash("sha256");
  const emit = (obj) => { const l = JSON.stringify(obj) + "\n"; hash.update(l); return l; };
  summary.archive = 0; summary.queue = 0;
  const header = JSON.stringify({ t: "header", format: "teleflac-backup-snapshot", version: SNAPSHOT_VERSION, schema: SCHEMA_VERSION, createdAt: summary.createdAt }) + "\n";
  hash.update(header); yield header;
  const cfg = db.kvGet("config", null);
  if (cfg) yield emit({ t: "config", v: { ...cfg } });
  for (let after = 0; ;) {
    const rows = db.all("SELECT * FROM archive_records WHERE id > ? ORDER BY id LIMIT ?", after, batch);
    if (!rows.length) break;
    for (const r of rows) { summary.archive++; yield emit({ t: "a", r }); }
    after = rows[rows.length - 1].id;
  }
  // Only unfinished jobs: finished work is already represented by its archive record.
  for (let after = 0; ;) {
    const rows = db.all("SELECT * FROM queue WHERE job_id > ? AND status NOT IN ('completed') ORDER BY job_id LIMIT ?", after, batch);
    if (!rows.length) break;
    for (const r of rows) { summary.queue++; yield emit({ t: "q", r }); }
    after = rows[rows.length - 1].job_id;
  }
  summary.contentSha256 = hash.digest("hex");
  yield JSON.stringify({ t: "footer", archive: summary.archive, queue: summary.queue, contentSha256: summary.contentSha256 }) + "\n";
}

/** Write a snapshot file. Returns { file, bytes, sha256, archive, queue, createdAt }. */
export async function writeSnapshotFile(db, file, { batch = 500, now = Date.now() } = {}) {
  const summary = { createdAt: now };
  const gz = sha_stream();
  const src = Readable.from((function* () { for (const l of lines(db, batch, summary)) yield l; })(), { objectMode: false, highWaterMark: 64 * 1024 });
  await pipeline(src, zlib.createGzip({ level: 6 }), gz.transform, fs.createWriteStream(file));
  return { file, bytes: fs.statSync(file).size, sha256: gz.digest(), archive: summary.archive, queue: summary.queue, createdAt: now };
}
function sha_stream() {
  const h = crypto.createHash("sha256");
  return { transform: new Transform({ transform(c, _e, cb) { h.update(c); cb(null, c); } }), digest: () => h.digest("hex") };
}
export async function fileSha256(file) {
  const h = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file), new Transform({ transform(c, _e, cb) { h.update(c); cb(); } }));
  return h.digest("hex");
}

/** Check a snapshot file end to end without writing anything: header, footer, counts, content hash. */
export async function validateSnapshotFile(file, expected = {}) {
  if (expected.sha256 && (await fileSha256(file)) !== expected.sha256) throw new Error("snapshot file checksum does not match");
  const hash = crypto.createHash("sha256");
  let header = null, footer = null, archive = 0, queue = 0, prev = null;
  const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    if (prev !== null) hash.update(prev + "\n");
    const o = JSON.parse(line);
    if (o.t === "header") header = o; else if (o.t === "footer") footer = o; else if (o.t === "a") archive++; else if (o.t === "q") queue++;
    prev = line;
    if (o.t === "footer") { prev = null; }
  }
  if (!header || header.format !== "teleflac-backup-snapshot") throw new Error("not a backup snapshot");
  if (header.version > SNAPSHOT_VERSION) throw new Error(`snapshot version ${header.version} is newer than this code understands`);
  if (!footer) throw new Error("snapshot is truncated (no footer)");
  if (footer.archive !== archive || footer.queue !== queue) throw new Error("snapshot record counts do not match its footer");
  if (hash.digest("hex") !== footer.contentSha256) throw new Error("snapshot content checksum does not match");
  return { header, archive, queue };
}

/** Import a validated snapshot into the database in one transaction. Replaces archive records and unfinished jobs. */
export async function importSnapshotFile(db, file, { batch = 500 } = {}) {
  const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let a = 0, q = 0, pending = [];
  // Column names come from a file: accept only columns that really exist, and keep original ids so links between rows stay valid.
  const cols = (t) => new Set(db.all(`PRAGMA table_info(${t})`).map((c) => c.name));
  const allowed = { a: cols("archive_records"), q: cols("queue") };
  const put = (table, kind, row) => {
    const keys = Object.keys(row).filter((k) => allowed[kind].has(k));
    db.run(`INSERT OR REPLACE INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`, ...keys.map((k) => row[k]));
  };
  const flush = () => { for (const o of pending) {
    if (o.t === "a") { put("archive_records", "a", o.r); a++; }
    else if (o.t === "q") { put("queue", "q", o.r); q++; }
    else if (o.t === "config" && !db.kvGet("config", null)) db.kvSet("config", o.v);
  } pending = []; };
  db.db.exec("BEGIN IMMEDIATE"); db.depth = 1;
  try {
    db.run("DELETE FROM archive_records"); db.run("DELETE FROM queue");
    for await (const line of rl) {
      if (!line) continue;
      const o = JSON.parse(line);
      if (o.t === "header" || o.t === "footer") continue;
      pending.push(o);
      if (pending.length >= batch) { flush(); await tick(); }
    }
    flush();
    db.db.exec("COMMIT");
  } catch (e) { try { db.db.exec("ROLLBACK"); } catch { /* none */ } throw e; } finally { db.depth = 0; }
  return { archive: a, queue: q };
}

/** Create, upload, verify and record one snapshot; then apply retention. ctx: { db, transport, log, channelId, dir, retain, now } */
export async function createSnapshot(ctx) {
  const { db, transport, log, channelId } = ctx;
  const now = ctx.now?.() ?? Date.now();
  const file = `${ctx.dir}/backup-snapshot-${now}.ndjson.gz`;
  const rowId = db.addSnapshot({ channel_id: channelId, created_at: now, version: SNAPSHOT_VERSION, status: "creating" });
  try {
    log.info("snapshot_creating", { archiveRecords: db.archiveCounts().total });
    const w = await writeSnapshotFile(db, file, { batch: ctx.batch || 500, now });
    await validateSnapshotFile(file, { sha256: w.sha256 }); // never upload something we could not read back ourselves
    const caption = captionOf({ version: SNAPSHOT_VERSION, archive: w.archive, queue: w.queue, sha256: w.sha256, createdAt: now });
    db.updateSnapshot(rowId, { status: "uploading", archive_count: w.archive, queue_count: w.queue, sha256: w.sha256, bytes: w.bytes });
    const up = await transport.uploadSnapshot(channelId, file, caption);
    db.updateSnapshot(rowId, { message_id: up.messageId, status: "verifying" });
    const ok = await transport.verifySnapshot(channelId, up.messageId, { bytes: w.bytes, sha256: w.sha256 });
    if (!ok) throw new Error("uploaded snapshot could not be verified in Telegram");
    db.updateSnapshot(rowId, { status: "verified", verified_at: Date.now() });
    log.info("snapshot_verified", { archiveRecords: w.archive, queuedJobs: w.queue, bytes: w.bytes });
    await applyRetention(ctx);
    return { ok: true, id: rowId, messageId: up.messageId, ...w };
  } catch (e) {
    db.updateSnapshot(rowId, { status: "failed", error: String(e.message).slice(0, 300) });
    log.error("snapshot_failed", { error: e.message, message: "Existing snapshots are kept" });
    throw e;
  } finally { fs.rmSync(file, { force: true }); }
}

/** Keep the newest `retain` verified snapshots (never fewer than 3 valid ones); delete the rest, and failed uploads. */
export async function applyRetention(ctx) {
  const { db, transport, log, channelId } = ctx;
  const retain = Math.max(MIN_VALID_KEPT, ctx.retain || 7);
  const all = db.all("SELECT * FROM snapshots WHERE channel_id=? ORDER BY created_at DESC, id DESC", String(channelId));
  const verified = all.filter((s) => s.status === "verified");
  const drop = [...verified.slice(retain), ...all.filter((s) => s.status === "failed" && s.message_id)];
  const ids = drop.map((s) => s.message_id).filter(Boolean);
  if (ids.length) {
    await transport.deleteMessages(channelId, ids);
    for (const s of drop) db.run("UPDATE snapshots SET status='deleted' WHERE id=?", s.id);
    log.info("snapshots_pruned", { deleted: ids.length, kept: Math.min(retain, verified.length) });
  }
}

/** Restore from the newest snapshot that validates; fall back to older ones. Returns { restored, from, tried[] }. */
export async function restoreFromSnapshots(ctx) {
  const { db, transport, log, channelId, dir } = ctx;
  const list = (await transport.listSnapshots(channelId)).map((s) => ({ ...s, meta: parseSnapshotCaption(s.caption) })).filter((s) => s.meta)
    .sort((a, b) => b.meta.createdAt - a.meta.createdAt);
  const tried = [];
  db.kvPatch("recovery", { status: "running", startedAt: Date.now(), error: null });
  for (const s of list) {
    const file = `${dir}/backup-restore-${s.messageId}.ndjson.gz`;
    try {
      log.info("snapshot_restore_trying", { messageId: s.messageId, created: new Date(s.meta.createdAt).toISOString(), archiveRecords: s.meta.archive });
      await transport.downloadSnapshot(channelId, s.messageId, file);
      const v = await validateSnapshotFile(file, { sha256: s.meta.sha256 });
      const out = await importSnapshotFile(db, file);
      db.kvPatch("recovery", { status: "restored", completedAt: Date.now(), from: s.messageId, restoredFrom: new Date(s.meta.createdAt).toISOString(), archive: out.archive, queue: out.queue, skippedNewer: tried.length });
      log.info("snapshot_restored", { messageId: s.messageId, archiveRecords: out.archive, queuedJobs: out.queue, skippedInvalid: tried.length });
      return { restored: true, from: s.messageId, ...out, tried };
    } catch (e) {
      tried.push({ messageId: s.messageId, error: e.message });
      log.warn("snapshot_restore_invalid", { messageId: s.messageId, error: e.message, message: "Trying the next older snapshot" });
    } finally { fs.rmSync(file, { force: true }); }
  }
  db.kvPatch("recovery", { status: list.length ? "failed" : "no_snapshot", completedAt: Date.now(), error: list.length ? "No snapshot passed validation" : "No snapshots found" });
  return { restored: false, tried };
}
