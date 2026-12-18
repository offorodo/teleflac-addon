import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createIndexStore } from "../src/record-store.js";
import { BackupDb } from "../src/backup/db.js";
import { identityOf } from "../src/backup/identity.js";
import { runComparison } from "../src/backup/comparer.js";
import { writeSnapshotFile, validateSnapshotFile } from "../src/backup/snapshots.js";
import { tmpDir, silent } from "./helpers/backup-fakes.mjs";

const MB = 1048576;
const rec = (i) => ({ id: `100_${i}`, peerId: "100", msgId: i, title: `Song ${i}`, artist: `A${i % 900}`, duration: 180 + (i % 90), fileName: `Song ${i}.flac`, mime: "audio/flac", size: 20_000_000 + i * 7, hay: "x" });

test("memory-bounded at scale: compare 80k main records against 40k archived, then stream a snapshot", async () => {
  const N = 80_000, dir = tmpDir();
  const store = createIndexStore(dir, "sqlite");
  for (let i = 1; i <= N; i++) store.records.set(`100_${i}`, rec(i));
  const db = new BackupDb(path.join(dir, "b.db"));
  for (let i = 1; i <= N / 2; i += 2000) db.tx(() => { for (let j = i; j < i + 2000; j++) { const id = identityOf(rec(j)); db.upsertArchive({ channel_id: "A", message_id: j, variant_key: id.variantKey, match_key: id.matchKey, format: id.format, size: id.size, duration: id.duration, title: `Song ${j}`, quality: id.quality }); } });

  const pages = [];
  const real = store.records.pageAfter.bind(store.records);
  store.records.pageAfter = (a, l) => { const p = real(a, l); pages.push(p.length); return p; };
  global.gc?.();
  const rss0 = process.memoryUsage().rss;
  let peak = rss0;
  const t = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
  const st = await runComparison({ db, store, log: silent(), destChannel: "A", batchSize: () => 400, force: true });
  assert.equal(st.checked, N);
  assert.equal(st.matched, N / 2);
  assert.equal(st.queued, N / 2);
  assert.ok(Math.max(...pages) <= 400, "never more than one batch of the main index in memory");
  assert.ok(pages.length >= N / 400);

  const file = path.join(dir, "s.gz");
  const w = await writeSnapshotFile(db, file, { batch: 500 });
  assert.equal(w.archive, N / 2);
  assert.equal(w.queue, N / 2);
  await validateSnapshotFile(file, { sha256: w.sha256 });
  clearInterval(t);
  assert.ok(peak - rss0 < 60 * MB, `memory grew ${((peak - rss0) / MB).toFixed(0)} MB; records are streamed, not accumulated`);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
