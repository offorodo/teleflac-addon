import test from "node:test";
import assert from "node:assert/strict";
import { makeService, addMain, drain, mainRec, FakeTransport, FloodWait, BackupError, BackupDb, ARCHIVE, SNAPS, T0, OUTSIDE, tmpDir, silent } from "./helpers/backup-fakes.mjs";
import path from "node:path";
import { runArchiveScan } from "../src/backup/scanner.js";
import { runComparison } from "../src/backup/comparer.js";
import { runAudit } from "../src/backup/audit.js";
import { captionFor, parseCaption } from "../src/backup/identity.js";

const HOUR = 3600_000;
/** Main index with n records, archive scanned, comparison done: n jobs pending. */
async function prepared(n, o = {}) {
  const c = makeService(o);
  const recs = Array.from({ length: n }, (_, i) => mainRec(i + 1));
  addMain(c, recs);
  for (const r of recs.slice(0, o.archived || 0)) c.transport.addArchive(ARCHIVE, r);
  await runArchiveScan({ db: c.svc.db, transport: c.transport, log: silent(), channelId: ARCHIVE, batchSize: () => 100 });
  await runComparison({ db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 100, requeueMissing: true });
  return { ...c, recs };
}

test("end to end: scan, compare, then incremental transfer of only what is missing, each verified into the ledger", async () => {
  const c = makeService();
  const recs = [1, 2, 3, 4, 5].map((i) => mainRec(i));
  addMain(c, recs);
  c.transport.addArchive(ARCHIVE, recs[0]);
  c.svc.startScan();
  const ran = await drain(c.svc);
  assert.ok(ran.includes("archive_scan") && ran.includes("comparison") && ran.includes("transfer"), ran.join(","));
  assert.equal(c.transport.sent.length, 4, "only the four missing files were sent");
  const counts = c.svc.db.archiveCounts();
  assert.equal(counts.present, 5);
  assert.equal(counts.verified, 5);
  assert.equal(c.svc.db.queueCounts().completed, 4);
  const row = c.svc.db.get("SELECT * FROM archive_records WHERE source_id=?", "100_3");
  assert.equal(row.verification, "verified");
  assert.ok(row.backed_up_at > 0 && row.doc_id && row.source_peer === "100");
  assert.equal(parseCaption(c.transport.ch(ARCHIVE).messages.get(row.message_id).caption), row.variant_key, "identity tag is written into the archive message");
  // new music arrives later: only it is transferred
  addMain(c, [mainRec(6)]);
  c.clock.t += 10 * 60_000;
  await drain(c.svc);
  assert.equal(c.transport.sent.length, 5);
  // and a verified backup is never sent again, however many passes run
  c.clock.t += 10 * 60_000;
  await drain(c.svc); await c.svc.startComparison(); await drain(c.svc);
  assert.equal(c.transport.sent.length, 5);
});

test("transfer concurrency is one", async () => {
  const c = await prepared(6);
  let live = 0, peak = 0;
  const orig = c.transport.copyAudio.bind(c.transport);
  c.transport.copyAudio = async (...a) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 2)); try { return await orig(...a); } finally { live--; } };
  await drain(c.svc);
  assert.equal(c.transport.sent.length, 6);
  assert.equal(peak, 1);
});

test("backup window: nothing is transferred outside it, work starts when it opens, and a closing window stops new jobs", async () => {
  const c = await prepared(3, { clock: { t: OUTSIDE } });
  let r = await c.svc.worker.step();
  assert.equal(r.state, "waiting_window");
  assert.ok(r.opensInMs > 8 * HOUR);
  assert.equal(c.transport.calls.copy, 0);
  assert.equal(c.svc.status().activity.waitingWindow, 3, "dashboard counts them as waiting for the window");
  assert.equal(c.svc.status().eta.windowOpen, false);

  c.clock.t = T0; // window open
  // the window closes while the first job is in flight: that job finishes, the next one is not started
  c.transport.afterCopy = async () => { c.clock.t = Date.UTC(2026, 11, 19, 0, 20); };
  r = await c.svc.worker.step();
  assert.equal(r.outcome, "completed");
  c.transport.afterCopy = null;
  r = await c.svc.worker.step();
  assert.equal(r.state, "waiting_window");
  assert.equal(c.transport.sent.length, 1);
  assert.equal(c.svc.db.queueCounts().pending, 2, "the rest stay queued");

  c.clock.t = Date.UTC(2026, 11, 19, 19, 0); // next night
  while ((await c.svc.worker.step()).state === "worked");
  assert.equal(c.transport.sent.length, 3);
});

test("changing the window and timezone in settings takes effect immediately", async () => {
  const c = await prepared(1, { clock: { t: OUTSIDE } });
  assert.equal((await c.svc.worker.step()).state, "waiting_window");
  await c.svc.configure({ windowStart: "15:00", windowEnd: "17:00" }); // 15:45 NPT is now inside
  assert.equal((await c.svc.worker.step()).outcome, "completed");
  await assert.rejects(c.svc.configure({ timezone: "Nowhere/Land" }), /Unknown timezone/);
  await assert.rejects(c.svc.configure({ windowStart: "7pm" }), /Times must look like/);
  await c.svc.configure({ timezone: "UTC", windowStart: "00:00", windowEnd: "00:00" });
  assert.equal(c.svc.publicConfig().timezone, "UTC");
});

test("FloodWait: the exact period is honoured, the job and queue are kept, and nothing is retried early", async () => {
  const c = await prepared(3);
  c.transport.copyErrors.push(new FloodWait(900));
  const r = await c.svc.worker.step();
  assert.equal(r.outcome, "floodwait");
  assert.equal(r.until, T0 + 900_000, "exactly what Telegram asked for");
  const job = c.svc.db.job(r.jobId);
  assert.equal(job.status, "waiting_floodwait");
  assert.equal(job.next_retry_at, T0 + 900_000);
  assert.equal(job.attempts, 0, "a FloodWait is not a failed attempt");
  assert.equal(c.svc.db.queueCounts().total, 3, "queue intact");
  assert.equal(c.svc.status().activity.waitingFloodWait, 3, "pending work is shown as waiting for Telegram");

  c.clock.t = T0 + 899_000;
  assert.equal((await c.svc.worker.step()).state, "floodwait");
  assert.equal(c.transport.calls.copy, 1, "no call was made during the wait");

  c.clock.t = T0 + 900_000;
  while ((await c.svc.worker.step()).state === "worked");
  assert.equal(c.transport.sent.length, 3);
  assert.equal(c.svc.db.queueCounts().completed, 3);
});

test("FloodWait survives a restart and is not forgotten", async () => {
  const dir = tmpDir(), file = path.join(dir, "b.db"), t = new FakeTransport();
  const a = await prepared(2, { dir, dbFile: file, transport: t });
  t.copyErrors.push(new FloodWait(3600));
  await a.svc.worker.step();
  a.svc.db.close();
  const b = makeService({ dir, dbFile: file, transport: t, clock: { t: T0 + 600_000 } });
  await b.svc.init();
  const r = await b.svc.worker.step();
  assert.equal(r.state, "floodwait");
  assert.equal(r.until, T0 + 3600_000);
  assert.equal(t.calls.copy, 1);
});

test("a FloodWait longer than the window resumes in the next permitted window", async () => {
  const c = await prepared(1);
  c.transport.copyErrors.push(new FloodWait(8 * 3600)); // 08:45 NPT, after the window closed
  await c.svc.worker.step();
  c.clock.t = T0 + 8 * 3600_000 + 1;
  assert.equal((await c.svc.worker.step()).state, "waiting_window");
  const eta = c.svc.status().eta;
  assert.equal(eta.windowOpen, false);
  assert.ok(eta.nextWindowAt > c.clock.t);
  c.clock.t = Date.UTC(2026, 11, 19, 19, 0);
  assert.equal((await c.svc.worker.step()).outcome, "completed");
});

test("crash after Telegram accepted the file but before the ledger update: no duplicate upload", async () => {
  const dir = tmpDir(), file = path.join(dir, "b.db"), t = new FakeTransport();
  const a = await prepared(2, { dir, dbFile: file, transport: t });
  t.afterCopy = async () => { a.svc.db.close(); throw new Error("simulated process death"); }; // Telegram has the file; the database is gone
  await assert.rejects(a.svc.worker.step());
  assert.equal(t.sent.length, 1);

  t.afterCopy = null;
  const b = makeService({ dir, dbFile: file, transport: t });
  await b.svc.init(); // restart
  assert.equal(b.svc.db.queueCounts().needs_reconciliation, 1, "the interrupted job is flagged for reconciliation");
  const r = await b.svc.worker.step();
  assert.equal(r.outcome, "completed");
  assert.match(r.how, /recovery/);
  assert.equal(t.sent.length, 1, "the existing archive message was adopted instead of uploading again");
  const rows = b.svc.db.all("SELECT * FROM archive_records WHERE backed_up_at IS NOT NULL");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].message_id, t.sent[0].id);
  // the second file still transfers normally
  assert.equal((await b.svc.worker.step()).outcome, "completed");
  assert.equal(t.sent.length, 2);
});

test("crash before the send reached Telegram: the file is sent once on recovery", async () => {
  const dir = tmpDir(), file = path.join(dir, "b.db"), t = new FakeTransport();
  const a = await prepared(1, { dir, dbFile: file, transport: t });
  t.copyErrors.push(new Error("never mind"));
  a.svc.db.updateJob(1, { status: "processing", checkpoint: { preSendMaxId: 0 } }); // as a crash mid-job would leave it
  t.copyErrors.length = 0;
  a.svc.db.close();
  const b = makeService({ dir, dbFile: file, transport: t });
  await b.svc.init();
  assert.equal((await b.svc.worker.step()).outcome, "completed");
  assert.equal(t.sent.length, 1);
});

test("an error after the send is retried with backoff and reconciled, never duplicated", async () => {
  const c = await prepared(1);
  c.transport.afterCopy = async () => { throw new Error("socket hang up"); };
  const r = await c.svc.worker.step();
  assert.equal(r.outcome, "retry");
  assert.equal(r.retryAt, T0 + 30_000);
  const job = c.svc.db.job(1);
  assert.equal(job.status, "needs_reconciliation");
  assert.equal(job.attempts, 1);
  assert.equal((await c.svc.worker.step()).state, "idle", "not before the retry time");
  c.transport.afterCopy = null;
  c.clock.t = T0 + 31_000;
  assert.equal((await c.svc.worker.step()).outcome, "completed");
  assert.equal(c.transport.sent.length, 1);
});

test("queued jobs persist across restarts and processing jobs are never lost", async () => {
  const dir = tmpDir(), file = path.join(dir, "b.db");
  const a = await prepared(4, { dir, dbFile: file });
  a.svc.db.updateJob(2, { status: "processing" });
  a.svc.db.updateJob(3, { status: "verifying" });
  a.svc.db.close();
  const db = new BackupDb(file);
  assert.equal(db.queueCounts().total, 4);
  assert.equal(db.recoverInterrupted(), 2);
  const q = db.queueCounts();
  assert.equal(q.needs_reconciliation, 2);
  assert.equal(q.pending, 2);
  db.close();
});

test("permanent failures: protected content and vanished sources fail once and are not blindly retried", async () => {
  const c = await prepared(2);
  c.transport.protectedPeers.add("100"); // restricted source channel
  const r = await c.svc.worker.step();
  assert.equal(r.outcome, "failed");
  assert.match(c.svc.db.job(r.jobId).last_error, /permanent:protected_content/);
  c.transport.protectedPeers.clear();
  c.transport.sources.get("100:2").exists = false;
  const r2 = await c.svc.worker.step();
  assert.match(c.svc.db.job(r2.jobId).last_error, /permanent:source_missing/);
  assert.equal(c.svc.retryFailed().retried, 0, "permanent failures are not retried automatically");
  assert.equal(c.transport.calls.copy, 0, "nothing was copied from a protected or missing source");
});

test("transient failures retry with backoff up to a limit, then fail; manual retry re-queues them", async () => {
  const c = await prepared(1, { config: { windowStart: "00:00", windowEnd: "00:00" } }); // always open, so only the backoff is under test
  for (let i = 0; i < 5; i++) c.transport.copyErrors.push(new Error("network unreachable"));
  let last;
  for (let i = 0; i < 5; i++) { last = await c.svc.worker.step(); c.clock.t += 2 * HOUR; }
  assert.equal(last.outcome, "failed");
  const job = c.svc.db.job(1);
  assert.equal(job.status, "failed");
  assert.equal(job.attempts, 5);
  assert.equal(c.svc.retryFailed().retried, 1);
  assert.equal((await c.svc.worker.step()).outcome, "completed");
});

test("a destination permission problem blocks all backups instead of failing every job", async () => {
  const c = await prepared(3);
  c.transport.copyErrors.push(new BackupError("CHAT_WRITE_FORBIDDEN", "cannot post", "channel"));
  assert.equal((await c.svc.worker.step()).outcome, "blocked");
  assert.equal((await c.svc.worker.step()).state, "blocked");
  assert.equal(c.svc.db.queueCounts().failed, 0);
  await c.svc.setPaused(false); // operator fixes permissions and resumes
  assert.equal((await c.svc.worker.step()).outcome, "completed");
});

test("verification mismatch deletes the bad copy and does not mark the backup verified", async () => {
  const c = await prepared(1);
  const orig = c.transport.getMessages.bind(c.transport);
  let corrupt = true;
  c.transport.getMessages = async (id, ids) => { const m = await orig(id, ids); if (corrupt) for (const [k, v] of m) if (v) m.set(k, { ...v, record: { ...v.record, size: 1 } }); return m; };
  const r = await c.svc.worker.step();
  assert.equal(r.outcome, "retry");
  assert.equal(c.svc.db.archiveCounts().verified, 0);
  assert.equal(c.transport.calls.deleted.length, 1);
  corrupt = false;
  c.clock.t += HOUR;
  assert.equal((await c.svc.worker.step()).outcome, "completed");
});

test("manual archive deletion is detected; the variant is queued again while its source is accessible", async () => {
  const c = await prepared(3);
  while ((await c.svc.worker.step()).state === "worked");
  assert.equal(c.transport.sent.length, 3);
  const victim = c.transport.sent[1];
  c.transport.deleteFromArchive(ARCHIVE, victim.id);
  const audit = await runAudit({ db: c.svc.db, transport: c.transport, log: silent(), channelId: ARCHIVE, batchSize: () => 2 });
  assert.equal(audit.missingFound, 1);
  assert.equal(c.svc.db.archiveCounts().missing, 1);
  assert.equal(c.svc.db.queueCounts().missing, 1);
  await runComparison({ db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 10, force: true, requeueMissing: true });
  assert.equal(c.svc.db.queueCounts().pending, 1, "requeued");
  while ((await c.svc.worker.step()).state === "worked");
  assert.equal(c.transport.sent.length, 4);
  assert.equal(c.svc.db.archiveCounts().present, 3 + 0, "the new copy replaced the lost one");
});

test("missing backups are not requeued when that option is off, or when the source is gone", async () => {
  const c = await prepared(2);
  while ((await c.svc.worker.step()).state === "worked");
  c.transport.deleteFromArchive(ARCHIVE, c.transport.sent[0].id);
  await runAudit({ db: c.svc.db, transport: c.transport, log: silent(), channelId: ARCHIVE, batchSize: () => 10 });
  await runComparison({ db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 10, force: true, requeueMissing: false });
  assert.equal(c.svc.db.queueCounts().missing, 1);
  assert.equal(c.svc.db.queueCounts().pending, 0);
  await runComparison({ db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 10, force: true, requeueMissing: true });
  c.transport.sources.get("100:1").exists = false; // source deleted meanwhile
  const r = await c.svc.worker.step();
  assert.match(c.svc.db.job(r.jobId).last_error, /source_missing/);
  assert.equal(c.transport.sent.length, 2, "no upload without an accessible source");
});

test("playback has priority and memory pressure pauses background transfers", async () => {
  let busy = true, level = "ok";
  const c = await prepared(2, { isBusy: () => busy, memoryLevel: () => level });
  assert.equal((await c.svc.worker.step()).state, "yielding_to_playback");
  busy = false; level = "critical";
  assert.equal((await c.svc.worker.step()).state, "memory_pause");
  assert.equal(c.transport.calls.copy, 0);
  level = "ok";
  assert.equal((await c.svc.worker.step()).outcome, "completed");
});

test("batch size adapts to memory pressure: shrinks fast, recovers slowly, never beyond its bounds", () => {
  let level = "ok";
  const { svc } = makeService({ memoryLevel: () => level, config: { batchSize: 200, minBatch: 25, maxBatch: 500 } });
  const sizes = [];
  for (const l of ["ok", "ok", "high", "high", "critical", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "ok"]) { level = l; sizes.push(svc.batchSize()); }
  assert.ok(sizes.every((n) => n >= 25 && n <= 200));
  assert.ok(sizes[3] < sizes[1], "halved under pressure");
  assert.equal(sizes[4], 25, "minimum when critical");
  assert.ok(sizes[5] > 25 && sizes[5] < 200, "grows back gradually");
  for (let i = 0; i < 30; i++) sizes.push(svc.batchSize());
  assert.equal(sizes.at(-1), 200, "returns to the configured size but never exceeds it");
  assert.ok(sizes.every((n) => n <= 200));
});

test("pause stops every background task; resume restarts them", async () => {
  const c = await prepared(2);
  await c.svc.setPaused(true);
  assert.equal((await c.svc.tick()).state, "paused");
  assert.equal((await c.svc.worker.step()).state, "paused");
  await c.svc.setPaused(false);
  await drain(c.svc);
  assert.equal(c.transport.sent.length, 2);
});

test("dashboard figures add up through a whole run", async () => {
  const c = await prepared(10, { archived: 4 });
  c.transport.afterCopy = async () => { c.clock.t += 20_000; }; // each transfer takes 20 s of (fake) time
  let s = c.svc.status();
  assert.equal(s.archive.totalVariants, 4);
  assert.equal(s.archive.verified, 4);
  assert.equal(s.reconciliation.checked, 10);
  assert.equal(s.reconciliation.matched, 4);
  assert.equal(s.reconciliation.missingIdentified, 6);
  assert.equal(s.reconciliation.remaining, 0);
  assert.equal(s.progress.comparison.percent, 100);
  assert.equal(s.progress.archiveIndexing.percent, 100);
  assert.equal(s.activity.queued, 6);
  assert.equal(s.progress.transfer.percent, 0);
  assert.equal(s.progress.transfer.total, 6);

  for (let i = 0; i < 2; i++) await c.svc.worker.step();
  s = c.svc.status();
  assert.equal(s.progress.transfer.done, 2);
  assert.equal(s.progress.transfer.total, 6);
  assert.equal(s.progress.transfer.remaining, 4);
  assert.equal(s.progress.transfer.percent, 33.3);
  assert.equal(s.activity.transferred, 2);
  assert.equal(s.eta.etaMs, null, "needs three measured transfers before estimating");
  await c.svc.worker.step();
  s = c.svc.status();
  assert.ok(s.eta.etaMs > 0 && s.eta.completeAt > c.clock.t);
  assert.ok(["low", "medium", "high"].includes(s.eta.confidence));
  assert.equal(s.eta.recalculatedAt, c.clock.t);
  while ((await c.svc.worker.step()).state === "worked");
  s = c.svc.status();
  assert.equal(s.progress.transfer.percent, 100);
  assert.equal(s.eta.etaMs, 0);
  assert.equal(s.activity.queued, 0);
  assert.equal(s.archive.totalVariants, 10);
});

test("configuring channels: permissions are checked, the two channels must differ, changing the archive needs confirmation", async () => {
  const c = makeService({ config: { archiveChannel: "", archiveChannelId: "", snapshotChannel: "", snapshotChannelId: "" } });
  c.transport.checkChannel = async (ref) => ref === "ro" ? { id: "5", title: "RO", canRead: true, canPost: false } : ref === "nope" ? { id: "6", canRead: false, canPost: false } : { id: String(ref), title: `C${ref}`, canRead: true, canPost: true };
  await assert.rejects(c.svc.configure({ archiveChannel: "ro" }), /cannot post/);
  await assert.rejects(c.svc.configure({ archiveChannel: "nope" }), /cannot read/);
  await c.svc.configure({ archiveChannel: "-100111" });
  assert.equal(c.svc.cfg.archiveChannelId, "-100111");
  await assert.rejects(c.svc.configure({ snapshotChannel: "-100111" }), /different/);
  await c.svc.configure({ snapshotChannel: "-100222" });
  await assert.rejects(c.svc.configure({ archiveChannel: "-100333" }), (e) => e.status === 409 && e.code === "confirm_required");
  await c.svc.configure({ archiveChannel: "-100333" }, { confirm: true });
  assert.equal(c.svc.cfg.archiveChannelId, "-100333");
});

test("a job whose file reached the archive after it was queued is completed without re-uploading", async () => {
  const c = await prepared(2);
  c.transport.addArchive(ARCHIVE, c.recs[0]); // someone (or an earlier crashed run) put it there; the next scan records it
  await runArchiveScan({ db: c.svc.db, transport: c.transport, log: silent(), channelId: ARCHIVE, batchSize: () => 100, resume: false });
  const r = await c.svc.worker.step();
  assert.equal(r.outcome, "completed");
  assert.match(r.how, /already in the backup index/);
  assert.equal(c.transport.calls.copy, 0, "nothing was uploaded for the file that was already archived");
  assert.equal((await c.svc.worker.step()).outcome, "completed");
  assert.equal(c.transport.calls.copy, 1, "only the genuinely missing file was sent");
});
