// Cache manager benchmark. Builds a synthetic catalogue in the real SQLite index and drives the real CacheManager with a
// skewed (Zipf-like) search and stream workload, then reports memory and latency. Nothing touches Telegram or any real index.
//
//   node --expose-gc scripts/bench-cache.mjs [records=500000] [--json]
//
// Numbers depend on the machine; run it on the target host class before trusting any of them.
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createIndexStore } from "../src/record-store.js";
import { CacheManager } from "../src/cache/manager.js";
import { costOf, MB } from "../src/cache/stats.js";
import { normalize } from "../src/util.js";

const N = Number(process.argv.find((a) => /^\d+$/.test(a)) || 500000);
const JSON_OUT = process.argv.includes("--json");
const mb = (b) => Math.round((b / MB) * 10) / 10;
const mem = () => { global.gc?.(); const m = process.memoryUsage(); return { rssMB: mb(m.rss), heapMB: mb(m.heapUsed), externalMB: mb(m.external), arrayBuffersMB: mb(m.arrayBuffers) }; };
const out = { records: N, node: process.version, cpus: os.cpus().length, platform: `${process.platform}/${process.arch}` };
const say = (...a) => { if (!JSON_OUT) console.log(...a); };

let seed = 20260101;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const WORDS = ["love", "night", "fire", "dream", "blue", "river", "heart", "gold", "shadow", "summer", "rain", "wild", "silent", "echo", "moon", "storm", "glass", "paper", "velvet", "neon"];
const ARTISTS = Math.max(1000, Math.round(N / 25));
const artistOf = () => (rnd() < 0.02 ? 0 : Math.floor(rnd() * ARTISTS)); // artist 0 has thousands of songs
const makeRec = (i) => {
  const a = artistOf(), artist = a % 17 === 3 ? `Artist ${a} feat. Guest ${i % 97}` : `Artist ${a}`, title = `${WORDS[i % 20]} ${WORDS[(i * 7) % 20]} ${i}`;
  const fileName = `${artist} - ${title}.flac`;
  return { id: `-1001_${i}`, peerId: "-1001", msgId: i, date: 1.7e9 + i, title, artist, duration: 180 + (i % 120), fileName, mime: "audio/flac", size: 25_000_000 + (i % 1000) * 1000, hay: normalize(`${title} ${artist} ${fileName.replace(/\.[a-z0-9]+$/i, "")}`) };
};

// ---- 1. baseline -------------------------------------------------------------------------------------------------
out.baseline = mem();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflac-bench-"));
const store = createIndexStore(dir);
say(`store: ${store.kind}, baseline ${JSON.stringify(out.baseline)}`);

// ---- 2. build the index ------------------------------------------------------------------------------------------
let t0 = performance.now();
const end = store.records.beginBatch();
for (let i = 0; i < N; i++) store.records.set(`-1001_${i}`, makeRec(i));
end(true);
out.build = { seconds: Math.round((performance.now() - t0) / 100) / 10, ...mem(), dbMB: mb(store.records.dbBytes()), rows: store.records.countRows() };
say(`built ${N} rows in ${out.build.seconds}s · RSS ${out.build.rssMB} MB · heap ${out.build.heapMB} MB · db ${out.build.dbMB} MB`);

// ---- 3. cost model calibration: measured heap per cached record vs the estimate ------------------------------------
{
  const sample = Array.from({ length: 20000 }, (_, i) => JSON.parse(JSON.stringify(makeRec(i * 3))));
  global.gc?.(); const before = process.memoryUsage().heapUsed;
  const copies = sample.map((r) => JSON.parse(JSON.stringify(r)));
  global.gc?.(); const after = process.memoryUsage().heapUsed;
  const measured = (after - before) / copies.length, estimated = copies.reduce((n, r) => n + costOf(r), 0) / copies.length;
  out.costModel = { measuredBytesPerRecord: Math.round(measured), estimatedBytesPerRecord: Math.round(estimated), note: "estimate includes ~220 B of Map/entry bookkeeping that the measurement of bare records does not" };
  say(`cost model: measured ${out.costModel.measuredBytesPerRecord} B/record (bare object), model ${out.costModel.estimatedBytesPerRecord} B/record (object + entry bookkeeping)`);
  sample.length = 0; copies.length = 0;
}

// ---- 4. workload through the real manager ------------------------------------------------------------------------
const mgr = new CacheManager(store.records, store.songs, { dataDir: dir, config: { logLevel: "quiet" }, limitFallback: () => 512 * MB, savedMessages: false });
const rssBeforeWorkload = mem();
const POP = Math.min(N, 5000); // the working set people actually play
const zipf = () => Math.min(POP - 1, Math.floor(POP * rnd() ** 3)); // heavy skew toward low ranks
const popular = (rank) => (rank * 7919) % N; // spread the popular songs across the catalogue
const exactQuery = (i) => makeRec(i).title;
const SEARCHES = Math.min(20000, Math.max(4000, N / 25));
t0 = performance.now();
for (let n = 0; n < SEARCHES; n++) {
  const roll = rnd();
  let q;
  if (roll < 0.70) q = exactQuery(popular(zipf())); // known song
  else if (roll < 0.85) { const i = Math.floor(rnd() * N); q = `artist ${Math.floor(i % ARTISTS)} ${WORDS[i % 20]}`; } // artist + word
  else if (roll < 0.95) q = WORDS[Math.floor(rnd() * 20)] + " " + WORDS[Math.floor(rnd() * 20)]; // broad
  else q = `zzz nothing ${Math.floor(rnd() * 400)}`; // unknown
  const res = mgr.searchSync(q);
  if (roll < 0.70 && res.rows.length) { // most songs that are found get played; the popular ones get played repeatedly
    const rec = res.rows[0];
    if (rnd() < 0.6) { const end = mgr.beginStream(rec.id); end({ bytesSent: rec.size, expectedBytes: rec.size, completed: true }); }
  }
  if (n % 2000 === 0) await mgr.tick();
}
await mgr.tick();
out.workload = { searches: SEARCHES, seconds: Math.round((performance.now() - t0) / 100) / 10 };
const snap = await mgr.snapshot();
out.afterWorkload = mem();
out.cache = { hot: snap.catalogue.hot, warm: snap.catalogue.warm, cachedPercent: snap.catalogue.cachedPercent, estimatedCacheMB: mb(snap.memory.estimated.cacheTotalBytes), budgetMB: mb(snap.memory.budget.allowedBytes), state: snap.memory.state };
out.heapGrowthMB = Math.round((out.afterWorkload.heapMB - rssBeforeWorkload.heapMB) * 10) / 10;
out.rssGrowthMB = Math.round((out.afterWorkload.rssMB - rssBeforeWorkload.rssMB) * 10) / 10;
out.performance = { hitRatePercent: snap.performance.hitRate, hotHits: snap.performance.hotHits, warmHits: snap.performance.warmHits, negativeHits: snap.performance.negativeHits, coldLookups: snap.performance.coldLookups, promotions: snap.performance.promotions, evictions: snap.performance.evictions };
out.latencyMs = Object.fromEntries(Object.entries(snap.performance.latencyMs).filter(([, v]) => v.count).map(([k, v]) => [k, { count: v.count, p50: v.p50Ms, p95: v.p95Ms, max: v.maxMs }]));
say(`workload ${SEARCHES} searches in ${out.workload.seconds}s · hot ${out.cache.hot} warm ${out.cache.warm} (${out.cache.cachedPercent}% of catalogue) · est. cache ${out.cache.estimatedCacheMB} MB · heap growth ${out.heapGrowthMB} MB · RSS growth ${out.rssGrowthMB} MB`);
say("hit rate", out.performance.hitRatePercent + "%", JSON.stringify(out.performance));
say("latency by tier (ms):", JSON.stringify(out.latencyMs));

// ---- 5. cold-index operations that must stay bounded -----------------------------------------------------------------
const time = (fn, reps = 7) => { fn(); const t = []; for (let i = 0; i < reps; i++) { const s = performance.now(); fn(); t.push(performance.now() - s); } t.sort((a, b) => a - b); return { medianMs: Math.round(t[reps >> 1] * 100) / 100, maxMs: Math.round(t[reps - 1] * 100) / 100 }; };
const cold = mgr.cold;
const rssCold = process.memoryUsage().rss;
out.cold = {
  count: time(() => cold.count(0)),
  artistPrefixPage: time(() => cold.browseArtist("artist 7", { prefix: true, limit: 25 })),
  hotArtistPage: time(() => cold.browseArtist("artist 0", { limit: 25 })),
  titleExact: time(() => cold.search(exactQuery(Math.floor(N / 3)))),
  artistPlusWord: time(() => cold.search("artist 12 love")),
  partialTitle: time(() => cold.search("ove ire")),
  broadTwoWords: time(() => cold.search("love fire")),
  singleBroadWord: time(() => cold.search("love")),
  miss: time(() => cold.search("zzzqqq nothing")),
  dashboardPageDefaultSort: time(() => store.records.listPage({ limit: 50, offset: 0 })),
  dashboardPageDeep: time(() => store.records.listPage({ limit: 50, offset: Math.min(N - 50, 200000) })),
  dashboardSizeSort: time(() => store.records.listPage({ sort: "size", limit: 50 }), 3),
  dashboardFilter: time(() => store.records.listPage({ q: "artist 77", limit: 50 }), 3),
  duplicateReport: time(() => store.records.duplicateGroups(500), 1),
};
out.cold.rssGrowthDuringColdMB = mb(process.memoryUsage().rss - rssCold);
// paging a very large artist: bounded pages, constant memory
{
  let cursor = null, pages = 0, rows = 0; const s = performance.now(), rss0 = process.memoryUsage().rss;
  do { const p = cold.browseArtist("artist 0", { cursor, limit: 100 }); rows += p.rows.length; cursor = p.nextCursor; pages++; } while (cursor && pages < 200);
  out.artistPaging = { artist: "artist 0", pagesRead: pages, rowsRead: rows, totalSeconds: Math.round((performance.now() - s) / 10) / 100, rssGrowthMB: mb(process.memoryUsage().rss - rss0) };
}
say("cold operations:", JSON.stringify(out.cold, null, 1));
say("artist paging:", JSON.stringify(out.artistPaging));

out.final = mem();
out.finalCatalogueCount = (await mgr.snapshot()).catalogue.totalIndexedFiles;
say("final", JSON.stringify(out.final), "catalogue count", out.finalCatalogueCount);
if (JSON_OUT) console.log(JSON.stringify(out, null, 2));
fs.rmSync(dir, { recursive: true, force: true });
