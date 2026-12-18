import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeService, addMain, drain, mainRec, FakeTransport, BackupDb, ARCHIVE, SRC, tmpDir, silent } from "./helpers/backup-fakes.mjs";
import { runArchiveScan, scanState } from "../src/backup/scanner.js";
import { runComparison, compareState, pageMain } from "../src/backup/comparer.js";
import { createIndexStore } from "../src/record-store.js";
import { identityOf } from "../src/backup/identity.js";

const ctxFor = (c, extra = {}) => ({ db: c.svc.db, transport: c.transport, log: silent(), channelId: ARCHIVE, batchSize: () => 50, ...extra });

test("initial scan indexes an archive that already has music, ignores non-audio, and is complete only after verification", async () => {
  const c = makeService();
  for (let i = 1; i <= 120; i++) c.transport.addArchive(ARCHIVE, mainRec(i));
  c.transport.addArchive(ARCHIVE, null, { audio: false }); // a text post in the channel
  const st = await runArchiveScan(ctxFor(c));
  assert.equal(st.status, "complete");
  assert.equal(st.verified, true);
  assert.equal(st.indexed, 120);
  assert.equal(c.svc.db.archiveCounts().present, 120);
  assert.ok(st.seen >= 121, "non-audio messages are read but not stored");
});

test("scan batches stay within the configured bound", async () => {
  const c = makeService();
  for (let i = 1; i <= 300; i++) c.transport.addArchive(ARCHIVE, mainRec(i));
  await runArchiveScan(ctxFor(c, { batchSize: () => 40 }));
  assert.ok(c.transport.calls.fetchBatch.length >= 8);
  assert.ok(c.transport.calls.fetchBatch.every((n) => n <= 40));
});

test("scan checkpoints survive a restart and resume without re-reading finished batches", async () => {
  const dir = tmpDir(), file = path.join(dir, "b.db");
  const t = new FakeTransport();
  for (let i = 1; i <= 200; i++) t.addArchive(ARCHIVE, mainRec(i));
  const a = makeService({ dir, dbFile: file, transport: t });
  let calls = 0;
  const first = await runArchiveScan(ctxFor(a, { batchSize: () => 50, shouldStop: () => ++calls > 2 })); // stops after two batches
  assert.equal(first.status, "paused");
  assert.equal(a.svc.db.archiveCounts().present, 100);
  a.svc.db.close(); // "restart"
  const b = makeService({ dir, dbFile: file, transport: t });
  t.calls.fetchBatch.length = 0;
  const done = await runArchiveScan(ctxFor(b));
  assert.equal(done.status, "complete");
  assert.equal(b.svc.db.archiveCounts().present, 200);
  assert.equal(t.calls.fetchBatch.length, 3, "only the remaining 100 messages were fetched (two pages plus the end marker)");
});

test("duplicate Telegram messages and duplicate variants are detected and kept, not deleted", async () => {
  const c = makeService();
  const r = mainRec(1);
  c.transport.addArchive(ARCHIVE, r);
  c.transport.addArchive(ARCHIVE, r); // the same file posted twice
  c.transport.addArchive(ARCHIVE, mainRec(2));
  const st = await runArchiveScan(ctxFor(c));
  assert.equal(st.duplicates, 1);
  const counts = c.svc.db.archiveCounts();
  assert.equal(counts.present, 3);
  assert.equal(counts.duplicates, 1);
  // rescanning the same messages must not create more rows (message-level uniqueness)
  await runArchiveScan(ctxFor(c, { resume: false }));
  assert.equal(c.svc.db.archiveCounts().present, 3);
});

test("a message already in the ledger is not inserted twice; unidentifiable files are counted, not guessed", async () => {
  const c = makeService();
  c.transport.addArchive(ARCHIVE, { ...mainRec(1), size: 0 });
  c.transport.addArchive(ARCHIVE, mainRec(2));
  const st = await runArchiveScan(ctxFor(c));
  assert.equal(st.unidentifiable, 1);
  assert.equal(st.indexed, 1);
});

test("scan verification failure leaves the scan incomplete", async () => {
  const c = makeService();
  for (let i = 1; i <= 30; i++) c.transport.addArchive(ARCHIVE, mainRec(i));
  const orig = c.transport.getMessages.bind(c.transport);
  c.transport.getMessages = async (id, ids) => { const m = await orig(id, ids); for (const k of m.keys()) m.set(k, null); return m; }; // read-back fails
  await assert.rejects(runArchiveScan(ctxFor(c)), /verification failed/);
  const st = scanState(c.svc.db);
  assert.equal(st.status, "failed");
  assert.equal(st.verified, false);
});

test("a full rescan marks messages deleted from the archive as missing", async () => {
  const c = makeService();
  const ids = [1, 2, 3].map((i) => c.transport.addArchive(ARCHIVE, mainRec(i)));
  await runArchiveScan(ctxFor(c));
  c.transport.deleteFromArchive(ARCHIVE, ids[1]);
  const st = await runArchiveScan(ctxFor(c, { resume: false }));
  assert.equal(st.markedMissing, 1);
  assert.equal(c.svc.db.archiveCounts().missing, 1);
});

test("comparison queues only missing variants and never re-queues what the archive already holds", async () => {
  const c = makeService();
  const recs = [1, 2, 3, 4, 5].map((i) => mainRec(i));
  addMain(c, recs);
  for (const r of recs.slice(0, 3)) c.transport.addArchive(ARCHIVE, r); // 1-3 already archived
  await runArchiveScan(ctxFor(c));
  const cmp = await runComparison({ db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 2 });
  assert.equal(cmp.status, "complete");
  assert.equal(cmp.checked, 5);
  assert.equal(cmp.matched, 3);
  assert.equal(cmp.missingFound, 2);
  assert.equal(cmp.queued, 2);
  assert.equal(c.svc.db.queueCounts().pending, 2);
  // a second full pass finds the same two, already queued: nothing duplicated
  const again = await runComparison({ db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 2, force: true });
  assert.equal(again.queued, 0);
  assert.equal(again.alreadyQueued, 2);
  assert.equal(c.svc.db.queueCounts().total, 2);
});

test("a song with FLAC, MP3 and Opus copies is tracked as independent variants", async () => {
  const c = makeService();
  const flac = mainRec(1, { title: "One", fmt: "flac", size: 30e6 });
  const mp3 = mainRec(2, { title: "One", fmt: "mp3", size: 9e6, peerId: "101" });
  const opus = mainRec(3, { title: "One", fmt: "opus", mime: "audio/ogg", fileName: "One.opus", size: 4e6, peerId: "102" });
  addMain(c, [flac, mp3, opus]);
  c.transport.addArchive(ARCHIVE, flac); // only the FLAC is archived
  await runArchiveScan(ctxFor(c));
  const cmp = await runComparison({ db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 10 });
  assert.equal(cmp.matched, 1);
  assert.equal(cmp.queued, 2);
  const formats = c.svc.db.all("SELECT format FROM queue ORDER BY format").map((r) => r.format);
  assert.deepEqual(formats, ["mp3", "opus"]);
});

test("the archive channel itself and records without a size are excluded from comparison", async () => {
  const c = makeService();
  addMain(c, [mainRec(1), mainRec(2, { peerId: ARCHIVE }), { ...mainRec(3), size: 0 }]);
  await runArchiveScan(ctxFor(c));
  const cmp = await runComparison({ db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, excludePeers: new Set([ARCHIVE]), batchSize: () => 10 });
  assert.equal(cmp.queued, 1);
  assert.equal(cmp.skipped, 2);
});

test("incremental: newly indexed audio is picked up without re-checking old records", async () => {
  const c = makeService();
  addMain(c, [1, 2, 3].map((i) => mainRec(i)));
  await runArchiveScan(ctxFor(c));
  const args = { db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 2 };
  const first = await runComparison(args);
  assert.equal(first.checked, 3);
  addMain(c, [mainRec(4), mainRec(5)]);
  const second = await runComparison(args);
  assert.equal(second.checked, 5, "cursor continued: only the two new records were read");
  assert.equal(second.queued, 5);
  assert.equal(c.svc.db.queueCounts().pending, 5);
});

test("large index: the SQLite main store is paged by keyset, never loaded whole", async () => {
  const dir = tmpDir();
  const store = createIndexStore(dir, "sqlite");
  const N = 5000;
  for (let i = 1; i <= N; i++) store.records.set(`100_${i}`, mainRec(i));
  const seenPages = [];
  const realPage = store.records.pageAfter.bind(store.records);
  store.records.pageAfter = (after, limit) => { const p = realPage(after, limit); seenPages.push(p.length); return p; };
  const c = makeService({ dir, store });
  for (let i = 1; i <= N; i += 2) c.transport.addArchive(ARCHIVE, mainRec(i)); // half already archived
  await runArchiveScan(ctxFor(c, { batchSize: () => 100 }));
  const cmp = await runComparison({ db: c.svc.db, store, log: silent(), destChannel: ARCHIVE, batchSize: () => 250 });
  assert.equal(cmp.checked, N);
  assert.equal(cmp.matched, N / 2);
  assert.equal(cmp.queued, N / 2);
  assert.ok(Math.max(...seenPages) <= 250, "no page larger than the batch size");
  assert.ok(seenPages.length >= N / 250);
  assert.equal(pageMain(store, 0, 3).length, 3);
});

test("main-store epoch change (restart) triggers a clean full pass without duplicating jobs", async () => {
  const c = makeService();
  addMain(c, [1, 2].map((i) => mainRec(i)));
  await runArchiveScan(ctxFor(c));
  const args = { db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 10 };
  await runComparison(args);
  c.svc.db.kvPatch("compare", { epoch: "old-process" }); // pretend the main index was rebuilt
  const again = await runComparison(args);
  assert.equal(again.checked, 2);
  assert.equal(c.svc.db.queueCounts().total, 2);
  assert.equal(compareState(c.svc.db).status, "complete");
});

test("the backup index is independent: clearing one never touches the other", async () => {
  const c = makeService();
  addMain(c, [1, 2, 3].map((i) => mainRec(i)));
  for (const i of [1, 2]) c.transport.addArchive(ARCHIVE, mainRec(i));
  await runArchiveScan(ctxFor(c));
  await runComparison({ db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 10 });
  assert.equal(c.svc.db.archiveCounts().present, 2);
  assert.equal(c.svc.db.queueCounts().pending, 1);
  // wiping the main index leaves every backup row in place
  c.store.records.clear();
  assert.equal(c.store.records.size, 0);
  assert.equal(c.svc.db.archiveCounts().present, 2);
  assert.equal(c.svc.db.queueCounts().pending, 1);
  // resetting the backup index leaves a (re-filled) main index alone
  addMain(c, [1, 2, 3].map((i) => mainRec(i)));
  c.svc.resetArchiveIndex({ confirm: "RESET" });
  assert.equal(c.store.records.size, 3);
  assert.equal(c.svc.db.archiveCounts().total, 0);
  assert.equal(c.svc.db.queueCounts().total, 0);
});

test("destructive reset needs explicit confirmation", () => {
  const c = makeService();
  assert.throws(() => c.svc.resetArchiveIndex({}), (e) => e.status === 409 && e.code === "confirm_required");
  assert.throws(() => c.svc.resetArchiveIndex({ confirm: "yes" }), /RESET/);
});

test("after the main index is cleared and rebuilt (reindex), the next pass starts over instead of skipping reused rowids", async () => {
  const dir = tmpDir();
  const store = createIndexStore(dir, "sqlite");
  for (let i = 1; i <= 5; i++) store.records.set(`100_${i}`, mainRec(i));
  const c = makeService({ dir, store });
  await runArchiveScan(ctxFor(c));
  const args = { db: c.svc.db, store, log: silent(), destChannel: ARCHIVE, batchSize: () => 10 };
  const first = await runComparison(args);
  assert.equal(first.queued, 5);
  const epoch = store.records.epoch;
  store.records.clear(); // what TelegramSource does when it reindexes
  assert.notEqual(store.records.epoch, epoch);
  for (let i = 6; i <= 8; i++) store.records.set(`100_${i}`, mainRec(i)); // rowids 1..3 again
  const second = await runComparison(args);
  assert.equal(second.checked, 3, "a full pass over the rebuilt index, not an incremental one from a stale cursor");
  assert.equal(second.queued, 3);
  assert.equal(c.svc.db.queueCounts().total, 8);
});
