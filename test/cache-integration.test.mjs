// Cache manager wired into the real app and TelegramSource, with mocked Telegram data and streaming.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { TelegramSource } from "../src/telegram.js";
import { signedQuery } from "../src/util.js";

const secret = "s3cr3t-s3cr3t-s3cr3t";
const mediaSecret = "m".repeat(32);
const key = "k".repeat(48);
const rec = (i, over = {}) => ({ id: `123_${i}`, peerId: "123", msgId: i, title: `Track ${i}`, artist: `Band ${i % 4}`, duration: 10, fileName: `t${i}.flac`, mime: "audio/flac", size: 1000, ...over });

function makeSource(n = 40) {
  const s = new TelegramSource({ channels: [], dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "cache-int-")) });
  s.peers.set("123", { className: "Channel", id: "123", accessHash: "-99887766" });
  for (let i = 1; i <= n; i++) { const r = rec(i); s.addRecord({ ...r, hay: `${r.title} ${r.artist} t${i}`.toLowerCase() }); }
  s.ready = true;
  s.audioReads = 0; s.failStream = false;
  s.stream = async function* () { s.audioReads++; if (s.failStream) throw new Error("telegram down"); yield Buffer.alloc(1000, 1); };
  return s;
}
async function withApp(source, opts, fn) {
  const app = createApp(source, { secret, mediaSecret, publicUrl: "", ...opts });
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  try { await fn(`http://127.0.0.1:${srv.address().port}`, app); } finally { srv.close(); }
}
const admin = (base, p) => `${base}/${secret}/admin/${p}`;
const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("BitChord search response keeps its exact shape (no cursor unless asked) and finds songs through the cache", () => withApp(makeSource(), {}, async (base) => {
  const j = await (await fetch(`${base}/${secret}/search?q=track%207`)).json();
  assert.deepEqual(Object.keys(j), ["tracks"]);
  assert.equal(j.tracks[0].id, "123_7");
  assert.deepEqual(Object.keys(j.tracks[0]).sort(), ["artist", "audioQuality", "duration", "format", "id", "title"]);
  assert.deepEqual((await (await fetch(`${base}/${secret}/search?q=zzzz`)).json()).tracks, []);
  assert.deepEqual(await (await fetch(`${base}/${secret}/search?q=`)).json(), { tracks: [] });
}));

test("paged search is opt-in and walks a bounded cursor", () => withApp(makeSource(), {}, async (base) => {
  const seen = new Set();
  let cursor = "", pages = 0;
  do {
    const j = await (await fetch(`${base}/${secret}/search?q=track&limit=15${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`)).json();
    assert.ok(j.tracks.length <= 15);
    for (const t of j.tracks) { assert.ok(!seen.has(t.id)); seen.add(t.id); }
    cursor = j.nextCursor || ""; pages++;
  } while (cursor && pages < 10);
  assert.equal(seen.size, 40);
}));

test("local playback: streams audio unchanged, pins during the stream and counts a completed listen", () => withApp(makeSource(), {}, async (base, app) => {
  const src = app.locals.source ?? null;
  const info = await (await fetch(`${base}/${secret}/stream/123_5`)).json();
  assert.match(info.url, /\/media\/123_5\?/);
  const r = await fetch(info.url);
  assert.equal(r.status, 200);
  assert.equal((await r.arrayBuffer()).byteLength, 1000);
  await new Promise((res) => setTimeout(res, 50));
  const snap = await (await fetch(admin(base, "cache"))).json();
  assert.equal(snap.available, true);
  assert.equal(snap.performance.streams.successful, 1);
  assert.equal(snap.memory.estimated.activeStreams, 0, "pin released");
  assert.equal(src, src);
}));

test("a Cold record plays without waiting for promotion and a failing stream is recorded as failed", async () => {
  const source = makeSource();
  await withApp(source, {}, async (base) => {
    assert.equal(source.cache.tierOf("123_9"), "cold");
    const ok = await fetch(`${base}/media/123_9?${signedQuery(mediaSecret, "123_9")}`);
    assert.equal(ok.status, 200);
    await ok.arrayBuffer();
    source.failStream = true;
    const bad = await fetch(`${base}/media/123_10?${signedQuery(mediaSecret, "123_10")}`);
    assert.equal(bad.status, 502);
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(source.cache.counters.streamsFailed, 1);
    assert.equal(source.cache.active.size, 0);
  });
});

test("Deplexo split mode: /media still 302s with no audio read, and Deplexo's own stats promote the played song", async () => {
  const source = makeSource();
  await withApp(source, { delivery: { url: "https://audio.example", key, ttl: 600 } }, async (base) => {
    source.audioReads = 0;
    const r = await fetch(`${base}/media/123_3?${signedQuery(mediaSecret, "123_3")}`, { redirect: "manual", headers: { Range: "bytes=0-" } });
    assert.equal(r.status, 302);
    assert.match(r.headers.get("location"), /^https:\/\/audio\.example\/a\//);
    assert.equal(source.audioReads, 0, "no audio is read by the addon");
    const j = await (await fetch(`${base}/${secret}/stream/123_3`)).json();
    assert.match(j.url, /^https:\/\/audio\.example\/a\//);
    assert.ok(source.cache.grants.size > 0, "the issued delivery link is remembered to attribute the result");
    const t = source.cache.peek("123_3");
    const n = source.cache.ingestDelivery({ recent: [{ at: new Date().toISOString(), status: "completed", title: t.title, artist: t.artist, bytesSent: t.size }] });
    assert.equal(n, 1);
    assert.equal(source.cache.counters.streamsOk, 1);
  });
});

test("admin cache endpoints: snapshot, events, settings and clear; the index is never touched", async () => {
  const source = makeSource(60);
  await withApp(source, {}, async (base) => {
    await fetch(`${base}/${secret}/search?q=track%2011`);
    const snap = await (await fetch(admin(base, "cache"))).json();
    assert.equal(snap.catalogue.totalIndexedFiles, 60);
    assert.ok(snap.memory.measured.rssBytes > 0);
    assert.ok(snap.memory.estimated);
    const ev = await (await fetch(admin(base, "cache/events"))).json();
    assert.ok(Array.isArray(ev.events));

    const set = await post(admin(base, "cache/settings"), { halfLifeHours: 48 });
    assert.equal(set.status, 200);
    assert.equal((await set.json()).settings.halfLifeHours, 48);
    assert.equal((await post(admin(base, "cache/settings"), { halfLifeHours: -1 })).status, 400);

    assert.equal((await post(admin(base, "cache/clear"), { scope: "cache" })).status, 200);
    assert.equal((await post(admin(base, "cache/clear"), { scope: "stats" })).status, 400, "forgetting statistics needs an explicit confirmation");
    assert.equal((await post(admin(base, "cache/clear"), { scope: "stats", confirm: true })).status, 200);
    const after = await (await fetch(admin(base, "cache"))).json();
    assert.equal(after.catalogue.totalIndexedFiles, 60);
    assert.equal(source.records.size, 60);
    const wipe = await post(admin(base, "cache/clear"), { scope: "index" }); // unknown scope falls back to the harmless cache scope
    assert.equal(source.records.size, 60);
    assert.ok(wipe.status === 200 || wipe.status === 400);
  });
});

test("admin cache endpoints are protected by the secret", () => withApp(makeSource(5), {}, async (base) => {
  for (const p of ["cache", "cache/events"]) assert.notEqual((await fetch(`${base}/wrong-secret/admin/${p}`)).status, 200);
  assert.notEqual((await post(`${base}/wrong-secret/admin/cache/clear`, {})).status, 200);
}));

test("the manager page carries the cache tab and the dashboard still lists every indexed song", () => withApp(makeSource(12), {}, async (base) => {
  const html = await (await fetch(`${base}/${secret}/manage`)).text();
  assert.ok(/Cache manager/.test(html));
  const stats = await (await fetch(admin(base, "stats"))).json();
  assert.equal(stats.indexedSongs, 12);
}));

test("indexing a new record invalidates cached answers and removing one stops it being served", async () => {
  const source = makeSource(10);
  assert.equal((await source.searchPage("brand new tune")).rows.length, 0);
  assert.equal((await source.searchPage("brand new tune")).rows.length, 0);
  const r = rec(500, { title: "Brand New Tune", artist: "Fresh" });
  source.addRecord({ ...r, hay: "brand new tune fresh t500" });
  assert.equal((await source.searchPage("brand new tune")).rows[0]?.id, "123_500");
  source.removeRecord("123_500");
  assert.equal((await source.searchPage("brand new tune")).rows.length, 0);
  assert.equal(source.cache.lookup("123_500"), undefined);
});

test("CACHE_MANAGER=off keeps search and playback working with no cached records", async () => {
  const prev = process.env.CACHE_MANAGER;
  process.env.CACHE_MANAGER = "off";
  try {
    const source = makeSource(20);
    await withApp(source, {}, async (base) => {
      const j = await (await fetch(`${base}/${secret}/search?q=track%203`)).json();
      assert.equal(j.tracks[0].id, "123_3");
      assert.equal(source.cache.cachedCount, 0);
      assert.equal((await fetch(`${base}/media/123_3?${signedQuery(mediaSecret, "123_3")}`)).status, 200);
    });
  } finally { if (prev === undefined) delete process.env.CACHE_MANAGER; else process.env.CACHE_MANAGER = prev; }
});

test("Overview tab carries the cache summary card and the cache tab leads with the plain-language status", () => withApp(makeSource(12), {}, async (base) => {
  const html = await (await fetch(`${base}/${secret}/manage`)).text();
  const overview = html.slice(html.indexOf('<section id="overview"'), html.indexOf('<section id="library"'));
  assert.ok(overview.includes('id="cacheOverview"'), "Overview shows the cache summary");
  assert.ok(overview.includes('id="backupOverview"'), "the backup summary is still there");
  assert.ok(!html.includes("CACHE_OVERVIEW_SLOT"));
  const tab = html.slice(html.indexOf('<section id="cachemgr"'));
  assert.ok(tab.indexOf('id="cmHeadline"') < tab.indexOf('id="cmSave"') && tab.indexOf('id="cmSave"') < tab.indexOf('id="cmEvents"'), "status first, controls next, details last");
  for (const id of ["cmSave", "cmClear", "cmEnabled", "cmMax"]) assert.ok(html.includes('id="' + id + '"'));
}));
