// Three-tier cache manager: unit tests over a mocked catalogue. Nothing here touches Telegram, a real index, or the network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createIndexStore } from "../src/record-store.js";
import { CacheManager } from "../src/cache/manager.js";
import { MemoryMonitor, nextPressureState } from "../src/cache/memory-monitor.js";
import { DEFAULTS, MB, HOUR } from "../src/cache/stats.js";
import { artistKeys } from "../src/cache/keys.js";
import { normalize } from "../src/util.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cache-test-"));
const makeRec = (i, over = {}) => {
  const title = over.title ?? `Song ${i}`, artist = over.artist ?? `Artist ${i % 50}`, fileName = over.fileName ?? `${artist} - ${title}.flac`;
  return { id: `1_${i}`, peerId: "1", msgId: i, date: 1_700_000_000 + i, title, artist, album: "Album", duration: 200, fileName, mime: "audio/flac", size: 30_000_000,
    hay: normalize(`${title} ${artist} ${fileName.replace(/\.[a-z0-9]+$/i, "")}`), ...over };
};

/** Controllable clock, memory reading and store. `kind` is "sqlite" or "memory". */
function rig({ n = 300, kind = "sqlite", config = {}, extra = [], memory = null, measure = null } = {}) {
  const dir = tmp();
  const store = createIndexStore(dir, kind);
  assert.equal(store.kind, kind);
  const end = store.records.beginBatch?.() || (() => {});
  for (let i = 1; i <= n; i++) store.records.set(`1_${i}`, makeRec(i));
  for (const r of extra) store.records.set(r.id, r);
  end(true);
  const clock = { t: 1_800_000_000_000 };
  const mem = memory || { used: 100 * MB, limit: 512 * MB };
  const monitor = new MemoryMonitor({ readContainer: async () => ({ workingSetBytes: mem.used, limitBytes: mem.limit, scope: "test" }), safetyPercent: () => 0, thresholds: () => mgr.cfg.memory, now: () => clock.t });
  const mgr = new CacheManager(store.records, store.songs, { dataDir: dir, monitor, now: () => clock.t, config: { logLevel: "quiet", ...config }, stateDocs: null, measure });
  return { dir, store, mgr, clock, mem, total: n + extra.length };
}
const stream = (mgr, id, times = 1) => { for (let i = 0; i < times; i++) mgr.streamResult(id, { bytesSent: 30_000_000, expectedBytes: 30_000_000, completed: true }); };
test("measured search and stream lookup report mode, tier, duration and memory", async () => {
  const measurements = [];
  const { mgr } = rig({ measure: (event, details) => measurements.push({ event, details }) });
  const result = await mgr.search("Song 42");
  assert.equal(result.tier, "cold");
  mgr.lookup("1_42");
  assert.deepEqual(measurements.map((x) => x.event), ["cache_search_measured", "cache_lookup_measured"]);
  for (const { details } of measurements) {
    assert.equal(details.mode, "ON");
    assert.ok(details.durationMs >= 0);
    assert.ok(details.rssBeforeBytes > 0);
    assert.ok(details.rssAfterBytes > 0);
    assert.ok(details.heapAfterBytes > 0);
    assert.ok(details.cacheBytes >= 0);
  }
  assert.equal(measurements[0].details.tier, "cold");
  assert.equal(measurements[1].details.tier, "warm");
});

test("disabled cache measurements identify OFF mode and direct Cold lookups", async () => {
  const measurements = [];
  const { mgr } = rig({ config: { enabled: false }, measure: (event, details) => measurements.push({ event, details }) });
  const result = await mgr.search("Song 42");
  assert.equal(result.tier, "cold");
  mgr.lookup("1_42");
  assert.equal(measurements.length, 2);
  assert.ok(measurements.every(({ details }) => details.mode === "OFF" && details.tier === "cold"));
  assert.ok(measurements.every(({ details }) => details.durationMs >= 0 && details.rssAfterBytes > 0));
});


for (const kind of ["sqlite", "memory"]) {
  test(`[${kind}] lookup walks Cold -> Warm and the record is served from memory afterwards`, () => {
    const { mgr } = rig({ kind });
    assert.equal(mgr.tierOf("1_7"), "cold");
    assert.equal(mgr.lookup("1_7").title, "Song 7");
    assert.equal(mgr.tierOf("1_7"), "warm");
    assert.equal(mgr.lookup("1_7").title, "Song 7");
    assert.equal(mgr.counters.lookupCold, 1);
    assert.equal(mgr.counters.lookupWarm, 1);
    assert.equal(mgr.lookup("nope"), undefined, "an unknown id is a plain miss, never an error");
  });

  test(`[${kind}] search order is Hot -> Warm -> Cold and a repeat is answered from memory`, () => {
    const { mgr } = rig({ kind });
    const first = mgr.searchSync("Song 42");
    assert.equal(first.tier, "cold");
    assert.equal(first.rows[0].id, "1_42");
    const second = mgr.searchSync("Song 42");
    assert.equal(second.tier, "warm");
    assert.deepEqual(second.rows.map((r) => r.id), first.rows.map((r) => r.id));
    mgr.searchSync("Song 42"); // third identical query: a popular query
    assert.equal(mgr.searchSync("Song 42").tier, "hot");
  });

  test(`[${kind}] artist search, partial search, aliases and featured artists`, () => {
    const extra = [
      makeRec(9001, { title: "Together", artist: "Main Act feat. Guest Star" }),
      makeRec(9002, { title: "Bridge", artist: "Simon & Garfunkel" }),
      makeRec(9003, { title: "Moonlight Sonata Extended", artist: "Beethoven" }),
    ];
    const { mgr } = rig({ kind, extra });
    assert.ok(mgr.searchSync("main act").rows.some((r) => r.id === "1_9001"), "primary artist");
    assert.ok(mgr.searchSync("guest star").rows.some((r) => r.id === "1_9001"), "featured artist");
    assert.ok(mgr.searchSync("garfunkel").rows.some((r) => r.id === "1_9002"), "credited part of a duo");
    assert.ok(mgr.searchSync("simon and garfunkel").rows.some((r) => r.id === "1_9002") || mgr.searchSync("simon garfunkel").rows.some((r) => r.id === "1_9002"), "full credited name");
    assert.ok(mgr.searchSync("moonlight sona").rows.some((r) => r.id === "1_9003"), "partial title");
    assert.ok(mgr.searchSync("beethoven moonlight").rows.some((r) => r.id === "1_9003"), "artist plus title word");
    assert.deepEqual(artistKeys("A feat. B").sort(), ["a", "a feat b", "b"].sort().filter((k) => artistKeys("A feat. B").includes(k)));
  });

  test(`[${kind}] artist browsing is cursor paginated and complete`, () => {
    const { mgr, total } = rig({ kind, n: 500, extra: Array.from({ length: 120 }, (_, i) => makeRec(10_000 + i, { artist: "Prolific", title: `Track ${i}` })) });
    const seen = new Set();
    let cursor = null, pages = 0;
    do {
      const page = mgr.browseArtist("Prolific", { cursor, limit: 25 });
      assert.ok(page.rows.length <= 25);
      for (const r of page.rows) { assert.ok(!seen.has(r.id), "no duplicate across pages"); seen.add(r.id); }
      cursor = page.nextCursor; pages++;
      assert.ok(pages < 20);
    } while (cursor);
    assert.equal(seen.size, 120);
    assert.equal(pages, 5);
    assert.equal(mgr.browseArtist("Prolific").total, 120);
    assert.ok(total > 600);
  });

  test(`[${kind}] search pages by cursor without repeating a record`, () => {
    const { mgr } = rig({ kind, n: 200 });
    const ids = new Set();
    let cursor = null, pages = 0;
    do {
      const r = mgr.searchSync("Song", { limit: 20, cursor });
      for (const row of r.rows) { assert.ok(!ids.has(row.id)); ids.add(row.id); }
      cursor = r.nextCursor; pages++;
    } while (cursor && pages < 30);
    assert.ok(ids.size >= 100, `paged through ${ids.size} songs`);
  });
}

test("successful streams promote to Hot; searches alone never do", () => {
  const { mgr } = rig();
  for (let i = 0; i < 300; i++) mgr.searchSync("Song 5");
  for (let i = 0; i < 300; i++) mgr.searchSync("Song 6");
  assert.notEqual(mgr.tierOf("1_5"), "hot", "300 searches are not playback");
  assert.notEqual(mgr.tierOf("1_6"), "hot");
  assert.equal(mgr.hot.size, 0, "no record reached Hot from searches");

  mgr.lookup("1_5");
  stream(mgr, "1_5", 1);
  assert.equal(mgr.tierOf("1_5"), "warm", "one stream is not enough");
  stream(mgr, "1_5", 2);
  assert.equal(mgr.tierOf("1_5"), "hot");
  assert.ok(mgr.counters.promotionsHot >= 1);
});

test("an interrupted, very short or failed stream does not make a record Hot", () => {
  const { mgr } = rig();
  for (let i = 0; i < 10; i++) assert.equal(mgr.streamResult("1_8", { bytesSent: 1000, expectedBytes: 30_000_000, completed: false }), "none");
  assert.equal(mgr.streamResult("1_8", { bytesSent: 15_000_000, expectedBytes: 30_000_000, completed: false }), "partial");
  stream(mgr, "1_9", 3);
  assert.equal(mgr.tierOf("1_9"), "hot");
  for (let i = 0; i < 4; i++) mgr.streamResult("1_9", { failed: true });
  assert.equal(mgr.tierOf("1_9"), "warm", "repeated failures take a record out of Hot");
});

test("popularity decays over time and idle records leave Hot (with hysteresis)", async () => {
  const { mgr, clock } = rig();
  stream(mgr, "1_3", 3);
  assert.equal(mgr.tierOf("1_3"), "hot");
  clock.t += 12 * HOUR; // well inside one half-life
  await mgr.tick();
  assert.equal(mgr.tierOf("1_3"), "hot");
  clock.t += 30 * 24 * HOUR; // many half-lives
  await mgr.tick();
  assert.equal(mgr.tierOf("1_3"), "warm");
  const s = mgr.ledger.get("1_3");
  assert.ok(s.okNow(clock.t, mgr.halfLifeMs) < 1);
});

test("memory pressure demotes and evicts, active streams stay, regrowth is gradual", async () => {
  const { mgr, mem, store, total } = rig({ n: 2000, config: { minCacheBytes: 20_000 } });
  for (let i = 1; i <= 1500; i++) mgr.lookup(`1_${i}`);
  stream(mgr, "1_1", 3);
  const release = mgr.beginStream("1_2");
  const before = mgr.cachedCount;
  assert.ok(before > 1000);
  await mgr.tick();
  assert.equal(mgr.monitor.state, "normal");

  mem.used = 505 * MB; // 98.6 % of the limit
  await mgr.tick();
  assert.equal(mgr.monitor.state, "critical");
  assert.ok(mgr.cachedCount < before * 0.5, `evicted down to ${mgr.cachedCount}`);
  assert.ok(mgr._entry("1_2"), "the record being streamed is pinned");
  assert.ok(mgr.counters.evictions > 0);
  assert.equal(store.records.countRows(), total, "eviction never deletes index rows");
  assert.equal(store.records.get("1_700").title, "Song 700");

  mem.used = 430 * MB; // 84 %: out of critical but still above the elevated exit -> no growth
  await mgr.tick();
  const frozen = mgr.cachedCount;
  for (let i = 1; i <= 1500; i++) mgr.lookup(`1_${i}`);
  assert.ok(mgr.cachedCount <= Math.max(frozen, mgr.allowed / 700) + 50, "no regrowth while pressure persists");

  mem.used = 100 * MB;
  const ceilings = [];
  for (let k = 0; k < 6; k++) { await mgr.tick(); ceilings.push(mgr.ceiling); }
  assert.ok(ceilings[1] > ceilings[0] || ceilings[0] === mgr.budget, "ceiling rises step by step");
  assert.ok(ceilings.every((c, i) => i === 0 || c >= ceilings[i - 1]));
  release({ failed: true });
  assert.equal(mgr.active.size, 0);
});

test("pressure states use hysteresis", () => {
  const t = DEFAULTS.memory;
  assert.equal(nextPressureState("normal", 0.81, t), "elevated");
  assert.equal(nextPressureState("elevated", 0.78, t), "elevated", "still above the exit threshold");
  assert.equal(nextPressureState("elevated", 0.70, t), "normal");
  assert.equal(nextPressureState("critical", 0.95, t), "critical");
  assert.equal(nextPressureState("critical", 0.91, t), "pressure", "leaves critical only below 0.92, one level at a time");
  assert.equal(nextPressureState("normal", NaN, t), "unmonitored");
});

test("eviction takes low-value Warm records first and keeps proven Hot records", async () => {
  const { mgr, mem } = rig({ n: 400, config: { minCacheBytes: 20_000 } });
  for (let i = 1; i <= 300; i++) mgr.lookup(`1_${i}`);
  stream(mgr, "1_10", 3);
  stream(mgr, "1_11", 3);
  assert.equal(mgr.tierOf("1_10"), "hot");
  mem.used = 450 * MB; // elevated: growth stops
  await mgr.tick();
  mem.used = 470 * MB; // pressure: shrink
  await mgr.tick();
  assert.ok(mgr.cachedCount < 300, `shrunk to ${mgr.cachedCount}`);
  assert.equal(mgr.tierOf("1_10"), "hot", "proven records go last");
  assert.equal(mgr.tierOf("1_11"), "hot");
  assert.ok(mgr.counters.evictions > 0);
});

test("changes to the index invalidate cached results", () => {
  const { mgr, store } = rig({ n: 100 });
  mgr.searchSync("Song 20"); mgr.searchSync("Song 20");
  assert.equal(mgr.searchSync("Song 20").rows[0].title, "Song 20");
  const updated = { ...store.records.get("1_20"), title: "Renamed Wonder", hay: "renamed wonder artist 20" };
  store.records.set("1_20", updated); mgr.noteChange("1_20", updated);
  assert.equal(mgr.searchSync("Song 20").rows.find((r) => r.id === "1_20"), undefined, "old title no longer matches");
  assert.equal(mgr.searchSync("Renamed Wonder").rows[0].id, "1_20");
  assert.equal(mgr.lookup("1_20").title, "Renamed Wonder");
  store.records.delete("1_20"); mgr.noteChange("1_20", null);
  assert.equal(mgr.lookup("1_20"), undefined);
  assert.equal(mgr.searchSync("Renamed Wonder").rows.length, 0);
});

test("negative cache is bounded, expires, and is invalidated by new records", () => {
  const { mgr, store, clock } = rig({ n: 50, config: { negativeMax: 20 } });
  assert.equal(mgr.searchSync("zzqx unknown").tier, "cold");
  assert.equal(mgr.searchSync("zzqx unknown").tier, "negative");
  const coldBefore = mgr.counters.searchCold;
  mgr.searchSync("zzqx unknown");
  assert.equal(mgr.counters.searchCold, coldBefore, "a known miss does not touch the index");
  clock.t += 61_000;
  assert.equal(mgr.searchSync("zzqx unknown").tier, "cold", "expired after the TTL");

  mgr.searchSync("fresh arrival");
  const rec = makeRec(777, { title: "Fresh Arrival", artist: "Newcomer" });
  store.records.set(rec.id, rec); mgr.noteChange(rec.id, rec);
  const found = mgr.searchSync("fresh arrival");
  assert.equal(found.rows[0]?.id, "1_777", "an indexed record is never hidden by an old miss");

  for (let i = 0; i < 100; i++) mgr.searchSync(`nothing${i} missing`);
  assert.ok(mgr.negative.size <= 20);
});

test("identical concurrent searches share one cold lookup (single flight)", async () => {
  const { mgr } = rig({ n: 300 });
  const results = await Promise.all(Array.from({ length: 12 }, () => mgr.search("Song 99")));
  assert.equal(mgr.counters.searchCold, 1);
  assert.equal(mgr.counters.singleFlightShared, 11);
  for (const r of results) assert.equal(r.rows[0].id, "1_99");
  assert.equal(mgr.inflight.size, 0);
});

test("a failing cold lookup is reported, not cached, and the next search works", async () => {
  const { mgr } = rig({ n: 20 });
  const real = mgr.cold.search.bind(mgr.cold);
  mgr.cold.search = () => { throw new Error("disk hiccup"); };
  await assert.rejects(() => mgr.search("Song 3"), /disk hiccup/);
  assert.equal(mgr.negative.size, 0);
  assert.equal(mgr.counters.failedCold, 1);
  mgr.cold.search = real;
  assert.equal((await mgr.search("Song 3")).rows[0].id, "1_3");
});

test("statistics survive a restart and only popular records are warmed", async () => {
  const a = rig({ n: 600 });
  for (let i = 1; i <= 500; i++) a.mgr.searchSync(`Song ${i}`); // searched once: not warmed on their own merit
  a.mgr.lookup("1_100"); stream(a.mgr, "1_100", 3);
  stream(a.mgr, "1_101", 3);
  await a.mgr.flush({ force: true });
  assert.ok(fs.existsSync(path.join(a.dir, "cache-stats-v1.json")));

  const mgr2 = new CacheManager(a.store.records, a.store.songs, { dataDir: a.dir, now: () => a.clock.t, config: { logLevel: "quiet", warmMax: 50 }, monitor: a.mgr.monitor });
  const res = await mgr2.warmUp();
  assert.ok(res.records > 0 && res.records <= 50);
  assert.ok(mgr2.cachedCount <= 50, "bounded by warmMax, never the whole index");
  assert.notEqual(mgr2.tierOf("1_100"), "cold");
  assert.notEqual(mgr2.tierOf("1_101"), "cold");
  assert.equal(mgr2.tierOf("1_599"), "cold");
  assert.equal(mgr2.tierOf("1_100"), "hot", "proven playback survives the restart");
});

test("a corrupt or unknown-version stats file is ignored safely", async () => {
  const { mgr, dir } = rig({ n: 20 });
  for (const text of ["{ not json", JSON.stringify({ v: 99, entries: [] }), ""]) {
    fs.writeFileSync(path.join(dir, "cache-stats-v1.json"), text);
    const res = await mgr.warmUp();
    assert.equal(res.records, 0);
  }
});

test("the total count comes from the persistent index and never shrinks with the cache", async () => {
  const { mgr, store, total } = rig({ n: 800 });
  for (let i = 1; i <= 700; i++) mgr.lookup(`1_${i}`);
  let snap = await mgr.snapshot();
  assert.equal(snap.catalogue.totalIndexedFiles, total);
  assert.equal(snap.catalogue.hot + snap.catalogue.warm + snap.catalogue.cold, total);
  mgr.clearTemporary("cache");
  snap = await mgr.snapshot();
  assert.equal(snap.catalogue.totalIndexedFiles, total);
  assert.equal(snap.catalogue.cached, 0);
  assert.equal(store.records.countRows(), total);
  mgr.clearTemporary("stats");
  assert.equal(store.records.countRows(), total, "no control reaches the index");
});

test("memory figures are labelled measured or estimated and exclude secrets", async () => {
  const { mgr } = rig({ n: 50 });
  mgr.lookup("1_1");
  const snap = await mgr.snapshot();
  for (const k of ["rssBytes", "heapUsedBytes", "externalBytes", "arrayBuffersBytes"]) assert.equal(typeof snap.memory.measured[k], "number");
  assert.ok("cacheTotalBytes" in snap.memory.estimated);
  assert.ok(!/session|api_?hash|api_?id|token|password/i.test(JSON.stringify(snap)));
});

test("the event log is bounded, records the tier changes and carries no free-form secrets", () => {
  const lines = [];
  const { mgr } = rig({ n: 40, config: { logLevel: "verbose", eventsMax: 25 } });
  mgr.events.out = (l) => lines.push(l);
  mgr.events.add("promotion", { id: "1_1", title: "T", token: "SECRET-TOKEN", session: "SESSION-STRING", apiHash: "HASHVALUE" });
  for (let i = 0; i < 100; i++) mgr.searchSync(`Song ${i}`);
  assert.ok(mgr.events.list({ limit: 1000 }).length <= 25);
  const blob = JSON.stringify(mgr.events.list({ limit: 1000 })) + lines.join("\n");
  assert.ok(!/SECRET-TOKEN|SESSION-STRING|HASHVALUE/.test(blob));
});

test("settings are validated, the kill switch is locked by the environment", () => {
  const { mgr } = rig({ n: 10 });
  assert.throws(() => mgr.updateSettings({ halfLifeHours: -5 }), RangeError);
  assert.throws(() => mgr.updateSettings({ maxCacheBytes: 10 * 1024 ** 4 }), RangeError);
  assert.equal(mgr.updateSettings({ halfLifeHours: 24, bogusKey: 1 }).halfLifeHours, 24);
  assert.equal(mgr.cfg.bogusKey, undefined);
  const locked = rig({ n: 10, config: { enabled: false } }).mgr;
  assert.equal(locked.updateSettings({ enabled: true }).enabled, false, "CACHE_MANAGER=off cannot be overridden from the dashboard");
});

test("with the manager disabled every search goes straight to the index and results stay correct", () => {
  const { mgr } = rig({ n: 100, config: { enabled: false } });
  const r = mgr.searchSync("Song 12");
  assert.equal(r.tier, "cold");
  assert.equal(r.rows[0].id, "1_12");
  assert.equal(mgr.cachedCount, 0);
  assert.equal(mgr.lookup("1_12").title, "Song 12");
  assert.equal(mgr.cachedCount, 0);
});

test("results match the original relevance rule (strict matches first, exact title first)", () => {
  const extra = [makeRec(5001, { title: "Blue", artist: "Z" }), makeRec(5002, { title: "Blue Monday Blue", artist: "Y" }), makeRec(5003, { title: "Monday", artist: "Blue Band" })];
  const { mgr } = rig({ n: 30, extra });
  const rows = mgr.searchSync("blue").rows.map((r) => r.id);
  assert.equal(rows[0], "1_5001", "exact title ranks first");
  assert.ok(rows.includes("1_5002") && rows.includes("1_5003"));
});

test("a simulated catalogue far larger than the cache stays bounded and fast", async () => {
  // The benchmark (scripts/bench-cache.mjs) runs the same shape at 500,000 records; this keeps CI quick.
  const N = Number(process.env.CACHE_TEST_RECORDS || 60_000);
  const { mgr, store } = rig({ n: N, config: { maxCacheBytes: 8 * MB } });
  assert.equal(store.records.countRows(), N);
  const zipf = (i) => 1 + Math.floor(2000 * (i / 4000) ** 3);
  let cold = 0, hits = 0;
  for (let i = 0; i < 4000; i++) {
    const r = mgr.searchSync(`Song ${zipf(i)}`);
    if (r.tier === "cold") cold++; else hits++;
    if (i % 5 === 0) { const id = `1_${zipf(i)}`; mgr.lookup(id); if (i % 15 === 0) stream(mgr, id, 1); }
  }
  assert.ok(hits > cold, `hit rate ${hits}/${hits + cold}`);
  assert.ok(mgr.cachedCount < N * 0.25, `only ${mgr.cachedCount} of ${N} records are in memory`);
  assert.ok(mgr.cachedBytes <= 8 * MB);
  const snap = await mgr.snapshot();
  assert.equal(snap.catalogue.totalIndexedFiles, N);
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) mgr.searchSync(`Song ${N - i * 7}`);
  const per = (performance.now() - t0) / 20;
  assert.ok(per < 100, `cold search ${per.toFixed(2)} ms`);
  const page = mgr.browseArtist("Artist 7", { limit: 25 });
  assert.equal(page.rows.length, 25);
  assert.ok(page.nextCursor);
});

test("Deplexo delivery statistics promote the right record without a protocol change", () => {
  const { mgr } = rig({ n: 50 });
  const rec = mgr.lookup("1_5");
  mgr.grant(rec);
  const at = new Date(mgr.now()).toISOString();
  const payload = { recent: [{ at, status: "completed", title: rec.title, artist: rec.artist, bytesSent: rec.size }, { at, status: "completed", title: "Unrelated", artist: "Nobody", bytesSent: 5 }] };
  assert.equal(mgr.ingestDelivery(payload), 1);
  assert.equal(mgr.ingestDelivery(payload), 0, "each finished stream counts once");
  assert.equal(mgr.counters.streamsOk, 1);
  assert.equal(mgr.counters.deliveryUnmatched, 1);
  assert.ok(mgr.ledger.get("1_5").ok === 1);
});
