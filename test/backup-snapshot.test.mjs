import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { makeService, addMain, mainRec, FakeTransport, BackupDb, ARCHIVE, SNAPS, T0, tmpDir, silent } from "./helpers/backup-fakes.mjs";
import { runArchiveScan } from "../src/backup/scanner.js";
import { runComparison } from "../src/backup/comparer.js";
import { createSnapshot, restoreFromSnapshots, writeSnapshotFile, validateSnapshotFile, parseSnapshotCaption, applyRetention } from "../src/backup/snapshots.js";

const DAY = 86_400_000;
async function populated(n = 40, o = {}) {
  const c = makeService(o);
  const recs = Array.from({ length: n }, (_, i) => mainRec(i + 1));
  addMain(c, recs);
  for (const r of recs.slice(0, Math.floor(n / 2))) c.transport.addArchive(ARCHIVE, r);
  await runArchiveScan({ db: c.svc.db, transport: c.transport, log: silent(), channelId: ARCHIVE, batchSize: () => 100 });
  await runComparison({ db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 100 });
  return c;
}
const snapCtx = (c, extra = {}) => ({ db: c.svc.db, transport: c.transport, log: silent(), channelId: SNAPS, dir: c.dir, retain: 7, now: () => c.clock.t, ...extra });

test("snapshot: created, uploaded, verified in Telegram, and recorded with version, counts and checksums", async () => {
  const c = await populated(40);
  const r = await createSnapshot(snapCtx(c));
  assert.equal(r.ok, true);
  assert.equal(r.archive, 20);
  assert.equal(r.queue, 20);
  const [listed] = await c.transport.listSnapshots(SNAPS);
  const meta = parseSnapshotCaption(listed.caption);
  assert.equal(meta.version, 1);
  assert.equal(meta.archive, 20);
  assert.equal(meta.queue, 20);
  assert.equal(meta.sha256, r.sha256);
  assert.equal(meta.createdAt, T0);
  const row = c.svc.db.snapshots()[0];
  assert.equal(row.status, "verified");
  assert.ok(row.verified_at > 0 && row.message_id === listed.messageId);
  assert.equal(fs.readdirSync(c.dir).filter((f) => f.endsWith(".gz")).length, 0, "temp file removed");
});

test("snapshot is not marked successful when the upload cannot be verified, and existing snapshots survive", async () => {
  const c = await populated(10);
  await createSnapshot(snapCtx(c));
  const goodMessage = (await c.transport.listSnapshots(SNAPS))[0].messageId;
  c.transport.verifySnapshot = async () => false;
  c.clock.t += DAY;
  await assert.rejects(createSnapshot(snapCtx(c)), /could not be verified/);
  const rows = c.svc.db.snapshots();
  assert.equal(rows[0].status, "failed");
  assert.equal(rows.filter((s) => s.status === "verified").length, 1);
  assert.ok((await c.transport.listSnapshots(SNAPS)).some((m) => m.messageId === goodMessage), "the earlier verified snapshot is untouched");
  assert.equal(c.svc.status().snapshots.verification, "failed");
});

test("snapshot generation streams from the database in bounded keyset pages (no giant in-memory object)", async () => {
  const c = makeService();
  const db = c.svc.db;
  db.tx(() => { for (let i = 1; i <= 3000; i++) db.upsertArchive({ channel_id: ARCHIVE, message_id: i, variant_key: `v1:${String(i).padStart(32, "0")}`, match_key: `flac:${i}`, format: "flac", size: i, duration: 200, title: `T${i}`, artist: "A", quality: "lossless" }); });
  const limits = [];
  const realAll = db.all.bind(db);
  db.all = (sql, ...a) => { if (/FROM (archive_records|queue) WHERE (id|job_id) >/.test(sql)) limits.push(a[a.length - 1]); return realAll(sql, ...a); };
  const before = process.memoryUsage().heapUsed;
  const file = path.join(c.dir, "big.gz");
  const out = await writeSnapshotFile(db, file, { batch: 250, now: T0 });
  assert.equal(out.archive, 3000);
  assert.ok(limits.length >= 12 && limits.every((n) => n === 250), `pages of 250 only, got ${[...new Set(limits)]}`);
  assert.ok(process.memoryUsage().heapUsed - before < 60 * 1048576, "heap did not balloon");
  const lines = zlib.gunzipSync(fs.readFileSync(file)).toString().trim().split("\n");
  assert.equal(JSON.parse(lines[0]).t, "header");
  assert.equal(JSON.parse(lines.at(-1)).t, "footer");
  assert.equal(JSON.parse(lines.at(-1)).archive, 3000);
});

test("validation catches a bad checksum, truncation, tampering, and a newer unknown version", async () => {
  const c = await populated(20);
  const good = path.join(c.dir, "g.gz");
  const w = await writeSnapshotFile(c.svc.db, good, { now: T0 });
  assert.deepEqual((await validateSnapshotFile(good, { sha256: w.sha256 })).archive, 10);
  await assert.rejects(validateSnapshotFile(good, { sha256: "0".repeat(64) }), /checksum does not match/);

  const lines = zlib.gunzipSync(fs.readFileSync(good)).toString().trim().split("\n");
  const write = (name, ls) => { const f = path.join(c.dir, name); fs.writeFileSync(f, zlib.gzipSync(ls.join("\n") + "\n")); return f; };
  await assert.rejects(validateSnapshotFile(write("trunc.gz", lines.slice(0, -1))), /truncated/);
  const tampered = [...lines]; tampered[3] = tampered[3].replace(/"title":"[^"]*"/, '"title":"HACKED"');
  await assert.rejects(validateSnapshotFile(write("tamper.gz", tampered)), /content checksum/);
  const dropped = lines.filter((_, i) => i !== 3);
  await assert.rejects(validateSnapshotFile(write("drop.gz", dropped)), /counts do not match/);
  const newer = [...lines]; newer[0] = newer[0].replace('"version":1', '"version":99');
  await assert.rejects(validateSnapshotFile(write("newer.gz", newer)), /newer than this code/);
  await assert.rejects(validateSnapshotFile(write("junk.gz", ['{"t":"x"}'])), /not a backup snapshot/);
});

test("retention keeps several valid snapshots, prunes older ones only after a new one verifies, and never drops below three", async () => {
  const c = await populated(6);
  for (let i = 0; i < 10; i++) { c.clock.t += DAY; await createSnapshot(snapCtx(c, { retain: 4 })); }
  const verified = c.svc.db.snapshots().filter((s) => s.status === "verified");
  assert.equal(verified.length, 4);
  assert.equal((await c.transport.listSnapshots(SNAPS)).length, 4);
  assert.equal(c.svc.db.snapshots().filter((s) => s.status === "deleted").length, 6);
  await applyRetention(snapCtx(c, { retain: 1 }));
  assert.equal((await c.transport.listSnapshots(SNAPS)).length, 3, "floor of three valid snapshots");
});

test("recovery: a corrupted newest snapshot is skipped and an older valid one is restored", async () => {
  const c = await populated(30);
  await createSnapshot(snapCtx(c)); // A: 15 archive rows
  c.clock.t += DAY;
  await runArchiveScan({ db: c.svc.db, transport: c.transport, log: silent(), channelId: ARCHIVE, batchSize: () => 100, resume: false });
  c.transport.addArchive(ARCHIVE, mainRec(99)); // a 16th record
  await runArchiveScan({ db: c.svc.db, transport: c.transport, log: silent(), channelId: ARCHIVE, batchSize: () => 100, resume: false });
  await createSnapshot(snapCtx(c)); // B: 16 rows
  const list = await c.transport.listSnapshots(SNAPS);
  const newest = list.sort((a, b) => b.messageId - a.messageId)[0];
  const data = c.transport.snaps.get(SNAPS).get(newest.messageId);
  data.data = Buffer.concat([data.data.subarray(0, 40), Buffer.from("corruption"), data.data.subarray(50)]);

  const fresh = makeService({ transport: c.transport });
  const res = await restoreFromSnapshots({ db: fresh.svc.db, transport: c.transport, log: silent(), channelId: SNAPS, dir: fresh.dir });
  assert.equal(res.restored, true);
  assert.equal(res.tried.length, 1, "the corrupted one was tried and rejected");
  assert.equal(fresh.svc.db.archiveCounts().present, 15, "older snapshot's data");
  assert.equal(fresh.svc.db.queueCounts().pending, 15);
  assert.equal(fresh.svc.db.kvGet("recovery").status, "restored");
});

test("recovery fails cleanly (and changes nothing) when no snapshot is valid", async () => {
  const c = await populated(8);
  await createSnapshot(snapCtx(c));
  const only = [...c.transport.snaps.get(SNAPS).values()][0];
  only.data = Buffer.from("not gzip at all");
  const target = makeService({ transport: c.transport });
  target.svc.db.upsertArchive({ channel_id: ARCHIVE, message_id: 1, variant_key: "v1:" + "a".repeat(32), match_key: "flac:1", format: "flac", size: 1, duration: 1 });
  const res = await restoreFromSnapshots({ db: target.svc.db, transport: c.transport, log: silent(), channelId: SNAPS, dir: target.dir });
  assert.equal(res.restored, false);
  assert.equal(target.svc.db.archiveCounts().total, 1, "existing data untouched");
  assert.equal(target.svc.db.kvGet("recovery").status, "failed");
});

test("restore is all-or-nothing: an import error rolls back", async () => {
  const c = await populated(10);
  await createSnapshot(snapCtx(c));
  const target = makeService({ transport: c.transport });
  target.svc.db.upsertArchive({ channel_id: ARCHIVE, message_id: 500, variant_key: "v1:" + "b".repeat(32), match_key: "flac:5", format: "flac", size: 5, duration: 1 });
  const realRun = target.svc.db.run.bind(target.svc.db);
  let n = 0;
  target.svc.db.run = (sql, ...a) => { if (/INSERT OR REPLACE INTO queue/.test(sql) && ++n === 2) throw new Error("disk full"); return realRun(sql, ...a); };
  const res = await restoreFromSnapshots({ db: target.svc.db, transport: c.transport, log: silent(), channelId: SNAPS, dir: target.dir });
  assert.equal(res.restored, false);
  assert.equal(target.svc.db.archiveCounts().total, 1, "rolled back to the pre-restore state");
  assert.equal(target.svc.db.get("SELECT message_id m FROM archive_records").m, 500);
});

test("wiped disk (Render Free restart): settings come back from Saved Messages, the index from the newest snapshot, then the archive is re-scanned", async () => {
  const c = await populated(20, { persistConfig: async () => {} });
  await c.svc.configure({ windowStart: "01:00", windowEnd: "05:00" });
  const savedConfig = JSON.stringify(c.svc.cfg);
  await createSnapshot(snapCtx(c));
  // brand-new empty database and no local config; only Telegram remembers
  const wiped = makeService({ transport: c.transport, loadConfig: async () => JSON.parse(savedConfig), config: {} });
  wiped.svc.cfg = { ...wiped.svc.cfg, archiveChannelId: "", snapshotChannelId: "" };
  wiped.svc.db.kvSet("config", null);
  await wiped.svc.init();
  assert.equal(wiped.svc.cfg.windowStart, "01:00");
  assert.equal(wiped.svc.cfg.archiveChannelId, ARCHIVE);
  assert.equal(wiped.svc.db.archiveCounts().present, 10);
  assert.equal(wiped.svc.db.queueCounts().pending, 10);
  assert.equal(wiped.svc.wants.scan, true, "a catch-up scan is scheduled before any transfer");
  assert.equal((await wiped.svc.worker.step()).state, "awaiting_scan", "no uploads until the archive has been re-verified");
});

test("daily schedule: one snapshot per local day, inside the window, with the right 'due' logic", async () => {
  const c = await populated(6);
  c.svc.cfg = { ...c.svc.cfg, windowStart: "00:00", windowEnd: "00:00" };
  assert.equal(c.svc._snapshotDue(c.clock.t), true);
  await drain1(c);
  assert.equal(c.svc.db.snapshots().filter((s) => s.status === "verified").length, 1);
  c.clock.t += 3 * 3600_000; // same Kathmandu day
  assert.equal(c.svc._snapshotDue(c.clock.t), false);
  c.clock.t += DAY;
  assert.equal(c.svc._snapshotDue(c.clock.t), true);
});
async function drain1(c) { c.svc.db.kvSet("scan", { ...c.svc.db.kvGet("scan"), status: "complete" }); for (let i = 0; i < 10; i++) { const r = await c.svc.tick(); if (r.task === "snapshot") return; } }
