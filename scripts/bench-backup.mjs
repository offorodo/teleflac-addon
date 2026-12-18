// Benchmark for the backup index at library scale. Usage: node scripts/bench-backup.mjs [records=200000] [archivedPct=50]
// Builds a SQLite main index and a backup index, then measures the comparison pass at several batch sizes and a streamed snapshot.
// Everything is local: no Telegram. Reports time and memory so batch sizes can be tuned for the target container.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createIndexStore } from "../src/record-store.js";
import { BackupDb } from "../src/backup/db.js";
import { identityOf } from "../src/backup/identity.js";
import { runComparison } from "../src/backup/comparer.js";
import { BackupLog } from "../src/backup/logger.js";
import { writeSnapshotFile, validateSnapshotFile } from "../src/backup/snapshots.js";

const N = Number(process.argv[2]) || 200_000, PCT = Number(process.argv[3]) || 50;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-backup-"));
const mb = (b) => (b / 1048576).toFixed(0) + " MB";
let peakRss = 0; const sample = () => { peakRss = Math.max(peakRss, process.memoryUsage().rss); };
const timer = setInterval(sample, 50); timer.unref();
const rec = (i) => ({ id: `100_${i}`, peerId: "100", msgId: i, title: `Song ${i}`, artist: `Artist ${i % 5000}`, duration: 180 + (i % 120), fileName: `Song ${i}.flac`, mime: "audio/flac", size: 20_000_000 + i * 7, hay: "x" });

console.log(`Records: ${N.toLocaleString()} main, ${Math.round(N * PCT / 100).toLocaleString()} already archived · node ${process.version}`);
let t = Date.now();
const store = createIndexStore(dir, "sqlite");
for (let i = 1; i <= N; i++) store.records.set(`100_${i}`, rec(i));
console.log(`built main index in ${((Date.now() - t) / 1000).toFixed(1)}s · rss ${mb(process.memoryUsage().rss)}`);

const db = new BackupDb(path.join(dir, "backup.db"));
t = Date.now();
const archived = Math.round(N * PCT / 100);
for (let i = 1; i <= archived; i += 2000) db.tx(() => { for (let j = i; j < Math.min(i + 2000, archived + 1); j++) { const id = identityOf(rec(j)); db.upsertArchive({ channel_id: "A", message_id: j, variant_key: id.variantKey, match_key: id.matchKey, format: id.format, size: id.size, duration: id.duration, title: `Song ${j}`, artist: "x", quality: id.quality }); } });
console.log(`built backup index (${archived.toLocaleString()} rows) in ${((Date.now() - t) / 1000).toFixed(1)}s`);

console.log("\nComparison pass (main vs backup), one full pass per batch size:");
const log = new BackupLog({ print: false });
for (const batch of [50, 200, 500, 1000]) {
  db.run("DELETE FROM queue"); db.kvSet("compare", null);
  global.gc?.(); const rss0 = process.memoryUsage().rss; peakRss = rss0; t = Date.now();
  const st = await runComparison({ db, store, log, destChannel: "A", batchSize: () => batch, force: true });
  const s = (Date.now() - t) / 1000;
  console.log(`  batch ${String(batch).padStart(4)}: ${s.toFixed(1)}s · ${Math.round(N / s).toLocaleString()} rec/s · peak rss ${mb(peakRss)} (+${mb(peakRss - rss0)}) · queued ${st.queued.toLocaleString()}`);
}

console.log("\nStreamed snapshot of the backup index + queue:");
global.gc?.(); const rss0 = process.memoryUsage().rss; peakRss = rss0; t = Date.now();
const f = path.join(dir, "snap.gz");
const w = await writeSnapshotFile(db, f, { batch: 500 });
console.log(`  write: ${((Date.now() - t) / 1000).toFixed(1)}s · ${w.archive.toLocaleString()} archive + ${w.queue.toLocaleString()} queued rows · ${mb(w.bytes)} gzip · peak rss +${mb(peakRss - rss0)}`);
t = Date.now(); peakRss = process.memoryUsage().rss;
await validateSnapshotFile(f, { sha256: w.sha256 });
console.log(`  validate: ${((Date.now() - t) / 1000).toFixed(1)}s`);
console.log(`\nfinal rss ${mb(process.memoryUsage().rss)}`);
db.close(); fs.rmSync(dir, { recursive: true, force: true });
