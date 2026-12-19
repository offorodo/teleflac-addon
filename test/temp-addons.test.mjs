import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { TempAddonStore, TempAddonError } from "../src/temp-addons.js";
import { CapacityEstimator, fitBytesPerSong } from "../src/capacity.js";
import { openToken } from "../src/token.js";
import { TelegramSource } from "../src/telegram.js";

const MB = 1024 * 1024, GB = 1024 * MB;
const secret = "s3cr3t-s3cr3t-s3cr3t";
const mediaSecret = "m".repeat(32);
const KEY = "k".repeat(48);
const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);

const SIZE = 600_000;
const rec = { id: "123_7", title: "Midnight Signal", artist: "Example Artist", duration: 200, fileName: "01 - Example Artist - Midnight Signal.flac", mime: "audio/flac", size: SIZE, msgId: 7 };
const makeSource = () => ({
  ready: true, size: 1,
  search: async () => [rec],
  get: async (id) => (id === rec.id ? rec : null),
  listChannels: () => [],
  peerRef: () => ({ id: "123" }),
  indexAll: async () => {},
  async *stream(_id, s, e) { for (let p = s; p <= e; p += 100_000) yield Buffer.alloc(Math.min(100_000, e - p + 1), 1); },
});

async function boot({ delivery = null, clock = { t: T0 }, capacity, source = makeSource() } = {}) {
  const store = new TempAddonStore({ now: () => clock.t, mode: delivery ? "estimated" : "measured", deviceSalt: "salt", saveDebounceMs: 3600_000 });
  await store.init();
  const app = createApp(source, { secret, mediaSecret, publicUrl: "", delivery, temp: { store, ...(capacity ? { capacity } : {}) } });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const admin = (path, init = {}) => fetch(`${base}/${secret}/admin/${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers || {}) }, body: init.body ? JSON.stringify(init.body) : undefined });
  const create = async (over = {}) => {
    const r = await admin("temporary", { method: "POST", body: { name: "Guest", expiresAt: new Date(T0 + 86400_000).toISOString(), bandwidthBytes: GB, deviceLimit: 0, ...over } });
    assert.equal(r.status, 201, JSON.stringify(await r.clone().json()));
    const j = await r.json();
    return { ...j, token: /\/temporary\/([^/]+)\//.exec(j.manifestUrl)[1] };
  };
  return { store, base, admin, create, clock, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

// ---------------------------------------------------------------- generation, manifest, secrecy
test("generate several addons with different settings; manifest exposes nothing private", async () => {
  const h = await boot();
  try {
    const a = await h.create({ name: "Guest Music Addon", bandwidthBytes: 2 * GB, deviceLimit: 3 });
    const b = await h.create({ name: "Test Addon", bandwidthBytes: 500 * MB, expiresAt: new Date(T0 + 3600_000).toISOString() });
    assert.notEqual(a.token, b.token);
    assert.match(a.manifestUrl, /^http:\/\/127\.0\.0\.1:\d+\/temporary\/[A-Za-z0-9_-]{43}\/manifest\.json$/);
    assert.equal(a.addon.bandwidth.limit, 2 * GB); assert.equal(a.addon.devices.limit, 3);
    assert.equal(b.addon.bandwidth.limit, 500 * MB);
    assert.ok(!JSON.stringify(a.addon).includes(a.token), "token is not part of the addon record");
    assert.ok(!a.manifestUrl.includes(secret) && !a.manifestUrl.includes(a.addon.id));

    const text = await (await fetch(a.manifestUrl)).text();
    const m = JSON.parse(text);
    assert.deepEqual(Object.keys(m).sort(), ["allowDownloads", "checkValidLossless", "id", "name", "resources", "version"]);
    assert.equal(m.name, "Guest Music Addon");
    for (const s of [secret, mediaSecret, KEY, a.addon.id, "TG_SESSION", "api_hash", "DEPLEXO"]) assert.ok(!text.includes(s), `manifest leaks ${s}`);
    const other = JSON.parse(await (await fetch(b.manifestUrl)).text());
    assert.notEqual(other.id, m.id);

    const list = await (await h.admin("temporary")).json();
    assert.equal(list.summary.total, 2); assert.equal(list.summary.active, 2);
    const dump = JSON.stringify(list);
    assert.ok(!dump.includes(a.token) && !dump.includes("tokenHash"));
  } finally { await h.close(); }
});

test("validation rejects bad input", async () => {
  const h = await boot();
  try {
    for (const body of [{ name: "" }, { expiresAt: new Date(T0 - 1000).toISOString() }, { bandwidthBytes: 10 }, { deviceLimit: 999 }, { deviceLimit: 1.5 }, { expiresAt: "nonsense" }]) {
      const r = await h.admin("temporary", { method: "POST", body: { name: "x", expiresAt: new Date(T0 + 1e6).toISOString(), bandwidthBytes: GB, ...body } });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
  } finally { await h.close(); }
});

test("admin API needs the main secret; temporary tokens cannot use it", async () => {
  const h = await boot();
  try {
    const a = await h.create();
    assert.equal((await fetch(`${h.base}/wrong/admin/temporary`)).status, 404);
    assert.equal((await fetch(`${h.base}/${a.token}/admin/temporary`)).status, 404);
    assert.equal((await fetch(`${h.base}/${a.token}/manage`)).status, 404);
    assert.equal((await fetch(`${h.base}/temporary/${"A".repeat(43)}/manifest.json`)).status, 404);
    assert.equal((await fetch(`${h.base}/temporary/short/manifest.json`)).status, 404);
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- expiry
test("expiry is enforced on the backend by the clock alone", async () => {
  const h = await boot();
  try {
    const soon = await h.create({ name: "Soon", expiresAt: new Date(T0 + 3600_000).toISOString() });
    const later = await h.create({ name: "Later", expiresAt: new Date(T0 + 10 * 86400_000).toISOString() });
    assert.equal((await fetch(soon.manifestUrl)).status, 200);
    h.clock.t = T0 + 3600_000 + 1;
    const r = await fetch(soon.manifestUrl);
    assert.equal(r.status, 403); assert.equal((await r.json()).error, "expired");
    assert.equal((await fetch(soon.manifestUrl.replace("manifest.json", "search?q=x"))).status, 403);
    assert.equal((await fetch(soon.manifestUrl.replace("manifest.json", "stream/123_7"))).status, 403);
    assert.equal((await fetch(later.manifestUrl)).status, 200);
    assert.equal((await fetch(`${h.base}/${secret}/manifest.json`)).status, 200);
    const list = (await (await h.admin("temporary")).json()).addons;
    assert.equal(list.find((x) => x.name === "Soon").status, "expired");
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- Deplexo (estimated) bandwidth
test("Deplexo mode: links are charged once, capped by expiry, and never leak credentials", async () => {
  const delivery = { url: "https://dl.example.test", key: KEY, ttl: 10800 };
  const h = await boot({ delivery });
  try {
    const a = await h.create({ bandwidthBytes: 1_300_000, expiresAt: new Date(T0 + 1800_000).toISOString() });
    const base = a.manifestUrl.replace("manifest.json", "");
    const r1 = await fetch(`${base}stream/123_7`); assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.match(j1.url, /^https:\/\/dl\.example\.test\/a\/[A-Za-z0-9_-]+$/);
    const opened = openToken(KEY, j1.url.split("/a/")[1]);
    assert.ok(opened.ok, opened.reason);
    assert.ok(opened.payload.e * 1000 <= Date.now() + 1800_000 + 5000, "link cannot outlive the addon");
    assert.equal(opened.payload.x, undefined);
    const text = JSON.stringify(j1);
    assert.ok(!text.includes(KEY) && !text.includes(secret) && !text.includes(a.token));
    // one more track fits? 600k + 600k = 1.2M of 1.3M: yes. a third does not.
    assert.equal((await fetch(`${base}stream/123_7`)).status, 200);
    const third = await fetch(`${base}stream/123_7`);
    assert.equal(third.status, 403); assert.equal((await third.json()).error, "bandwidth_exceeded");
    const v = (await (await h.admin(`temporary/${a.addon.id}`)).json()).addon;
    assert.equal(v.bandwidth.used, 1_200_000); assert.equal(v.bandwidth.mode, "estimated");
    assert.equal(v.requests.streams, 3); assert.equal(v.requests.successful, 2); assert.equal(v.requests.failed, 1);
    assert.equal(v.status, "active");
    // /media is not served for temporary addons when Deplexo delivers (no double route, no double counting)
    assert.equal((await fetch(`${base}media/123_7`)).status, 404);
    assert.equal((await h.admin("temporary")).status, 200);
  } finally { await h.close(); }
});

test("concurrent grants cannot overshoot the allowance", () => {
  const store = new TempAddonStore({ now: () => T0, mode: "estimated" });
  return store.init().then(() => {
    const { addon } = store.create({ name: "race", expiresAt: T0 + 1e9, bandwidthBytes: 1_000_000 });
    const a = store.get(addon.id);
    const results = Array.from({ length: 50 }, () => store.chargeGrant(a, 100_000));
    assert.equal(results.filter((r) => r.ok).length, 10);
    assert.equal(a.bytesUsed, 1_000_000);
    assert.equal(store.statusOf(a), "exhausted");
  });
});

// ---------------------------------------------------------------- Render (measured) bandwidth
test("Render mode: counts delivered bytes exactly, stops at the allowance, then rejects", async () => {
  const h = await boot();
  try {
    const a = await h.create({ bandwidthBytes: 1_000_000 });
    const base = a.manifestUrl.replace("manifest.json", "");
    const info = await (await fetch(`${base}stream/123_7`)).json();
    assert.equal(info.url, `${base}media/123_7`);
    const full = await fetch(info.url);
    assert.equal((await full.arrayBuffer()).byteLength, SIZE);
    let v = (await (await h.admin(`temporary/${a.addon.id}`)).json()).addon;
    assert.equal(v.bandwidth.used, SIZE); assert.equal(v.bandwidth.mode, "measured"); assert.equal(v.requests.successful, 1);
    // second play: only 400,000 bytes of allowance remain
    let got = 0;
    try { const r = await fetch(info.url); got = (await r.arrayBuffer()).byteLength; } catch { /* connection cut at the limit */ }
    assert.ok(got <= 400_000);
    v = (await (await h.admin(`temporary/${a.addon.id}`)).json()).addon;
    assert.equal(v.bandwidth.used, 1_000_000, "never exceeds the allowance");
    assert.equal(v.status, "exhausted"); assert.equal(v.requests.failed, 1);
    const after = await fetch(info.url); assert.equal(after.status, 403);
    assert.equal((await fetch(`${base}stream/123_7`)).status, 403);
    assert.equal((await fetch(`${h.base}/${secret}/manifest.json`)).status, 200, "main addon unaffected");
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- devices
test("device limit is enforced; idle devices drop out of the active count", async () => {
  const clock = { t: T0 };
  const store = new TempAddonStore({ now: () => clock.t, deviceSalt: "s", activeWindowMs: 600_000 });
  await store.init();
  const { addon } = store.create({ name: "d", expiresAt: T0 + 1e9, bandwidthBytes: GB, deviceLimit: 2 });
  const a = store.get(addon.id);
  assert.ok(store.touchDevice(a, "1.1.1.1", "ua")); assert.ok(store.touchDevice(a, "2.2.2.2", "ua"));
  assert.ok(store.touchDevice(a, "1.1.1.1", "ua"), "known device is always welcome");
  assert.equal(store.touchDevice(a, "3.3.3.3", "ua"), false);
  assert.equal(store.view(a).devices.active, 2);
  clock.t += 601_000;
  assert.equal(store.view(a).devices.active, 0);
  assert.ok(store.touchDevice(a, "3.3.3.3", "ua"));
  const v = store.view(a, { devices: true });
  assert.equal(v.devices.active, 1); assert.equal(v.devices.unique, 3);
  const dump = JSON.stringify(v) + store.snapshot();
  assert.ok(!/1\.1\.1\.1|2\.2\.2\.2|3\.3\.3\.3/.test(dump), "no IP addresses kept or shown");
});

test("device limit over HTTP", async () => {
  const h = await boot();
  try {
    const a = await h.create({ deviceLimit: 1 });
    assert.equal((await fetch(a.manifestUrl, { headers: { "user-agent": "phone" } })).status, 200);
    assert.equal((await fetch(a.manifestUrl, { headers: { "user-agent": "phone" } })).status, 200);
    const r = await fetch(a.manifestUrl, { headers: { "user-agent": "laptop" } });
    assert.equal(r.status, 429); assert.equal((await r.json()).error, "device_limit");
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- termination / regeneration
test("terminate revokes one addon immediately and nothing else", async () => {
  const h = await boot({ delivery: { url: "https://dl.example.test", key: KEY, ttl: 10800 } });
  try {
    const a = await h.create({ name: "A" }), b = await h.create({ name: "B" });
    const ua = a.manifestUrl.replace("manifest.json", "");
    await fetch(`${ua}stream/123_7`);
    assert.equal((await h.admin(`temporary/${a.addon.id}/terminate`, { method: "POST", body: {} })).status, 400, "confirmation required");
    const t = await h.admin(`temporary/${a.addon.id}/terminate`, { method: "POST", body: { confirm: true } });
    assert.equal(t.status, 200);
    const tv = (await t.json()).addon;
    assert.equal(tv.status, "terminated"); assert.ok(tv.bandwidth.used > 0, "history preserved");
    for (const p of ["manifest.json", "search?q=x", "stream/123_7", "media/123_7"]) assert.equal((await fetch(ua + p)).status, 404, p);
    assert.equal((await fetch(b.manifestUrl)).status, 200);
    assert.equal((await fetch(`${h.base}/${secret}/manifest.json`)).status, 200);
    const again = await h.admin(`temporary/${a.addon.id}/regenerate`, { method: "POST", body: { confirm: true } });
    assert.equal(again.status, 409);
    const list = await (await h.admin("temporary")).json();
    assert.equal(list.summary.terminated, 1); assert.equal(list.summary.active, 1);
  } finally { await h.close(); }
});

test("regenerating the link revokes the old one and keeps usage", async () => {
  const h = await boot({ delivery: { url: "https://dl.example.test", key: KEY, ttl: 10800 } });
  try {
    const a = await h.create();
    const ua = a.manifestUrl.replace("manifest.json", "");
    await fetch(`${ua}stream/123_7`);
    const r = await h.admin(`temporary/${a.addon.id}/regenerate`, { method: "POST", body: { confirm: true } });
    const j = await r.json();
    assert.equal((await fetch(a.manifestUrl)).status, 404);
    assert.equal((await fetch(j.manifestUrl)).status, 200);
    assert.ok(j.addon.bandwidth.used > 0);
  } finally { await h.close(); }
});

test("terminating cuts a stream that is in flight (Render mode)", async () => {
  const h = await boot();
  try {
    const slow = makeSource();
    const a = await h.create({ bandwidthBytes: GB });
    const rec2 = h.store.get(a.addon.id);
    let cut = false;
    const release = h.store.beginStream(rec2, () => { cut = true; });
    h.store.terminate(a.addon.id);
    assert.ok(cut, "registered streams are cut on terminate");
    release(); void slow;
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- persistence
test("usage and revocations survive a restart; tokens are stored only as hashes", async () => {
  let saved = null;
  const mk = () => new TempAddonStore({ now: () => T0, mode: "estimated", deviceSalt: "s", persist: async (j) => { saved = j; }, load: async () => saved, saveDebounceMs: 3600_000 });
  const s1 = mk(); await s1.init();
  const a = s1.create({ name: "persist", expiresAt: T0 + 1e9, bandwidthBytes: 5 * GB, deviceLimit: 2 });
  const b = s1.create({ name: "gone", expiresAt: T0 + 1e9, bandwidthBytes: GB });
  s1.chargeGrant(s1.get(a.addon.id), 123_456_789);
  s1.touchDevice(s1.get(a.addon.id), "9.9.9.9", "ua");
  s1.terminate(b.addon.id);
  await s1.flush();
  assert.ok(saved && !saved.includes(a.token) && !saved.includes(b.token), "no plaintext token in saved state");
  const s2 = mk(); await s2.init();
  assert.ok(s2.authenticate(a.token).ok);
  assert.equal(s2.authenticate(b.token).ok, false, "revocation persisted");
  const v = s2.view(s2.get(a.addon.id));
  assert.equal(v.bandwidth.used, 123_456_789); assert.equal(v.devices.unique, 1);
  assert.equal(s2.summary().terminated, 1);
});

test("fails closed and never overwrites saved state when it cannot be read", async () => {
  let writes = 0;
  const s = new TempAddonStore({ persist: async () => { writes++; }, load: async () => { throw new Error("telegram down"); } });
  await assert.rejects(() => s.init());
  assert.equal(s.authenticate("A".repeat(43)).reason, "unavailable");
  assert.throws(() => s.create({ name: "x", expiresAt: Date.now() + 1e6, bandwidthBytes: GB }), (e) => e instanceof TempAddonError && e.status === 503);
  await s.flush();
  assert.equal(writes, 0);
});

// ---------------------------------------------------------------- capacity estimator
test("capacity: measured per-song cost, safety margin and remaining RAM", async () => {
  let songs = 0, mem = 100 * MB;
  const est = new CapacityEstimator({
    songCount: () => songs, safetyPercent: 10, minSampleGapMs: 0,
    readMemory: async () => ({ workingSetBytes: mem, limitBytes: 512 * MB, scope: "container", rssBytes: mem, peakRssBytes: mem }),
  });
  let e = await est.estimate();
  assert.equal(e.available, false); assert.match(e.note, /not grown enough/);
  for (const n of [0, 1000, 2000, 4000, 8000]) { songs = n; mem = 100 * MB + n * 2000; await est.sample({ force: true }); }
  e = await est.estimate();
  assert.equal(e.available, true);
  assert.ok(Math.abs(e.bytesPerSong - 2000) < 5, `slope ${e.bytesPerSong}`);
  const expectRemaining = 512 * MB * 0.9 - mem;
  assert.ok(Math.abs(e.remainingBytes - expectRemaining) < 1);
  assert.equal(e.additionalSongs, Math.floor(expectRemaining / e.bytesPerSong));
  assert.equal(e.maxLibrarySongs, songs + e.additionalSongs);
  assert.equal(e.limitBytes, 512 * MB);
  est.setSafetyPercent(30);
  const e2 = await est.estimate();
  assert.ok(e2.additionalSongs < e.additionalSongs, "bigger margin, fewer songs");
  assert.throws(() => est.setSafetyPercent(80));
});

test("capacity: peak memory already seen is held back, unknown limit is reported honestly", async () => {
  const est = new CapacityEstimator({ songCount: () => 10, readMemory: async () => ({ workingSetBytes: 100 * MB, limitBytes: 512 * MB, scope: "container", rssBytes: 100 * MB, peakRssBytes: 160 * MB }), safetyPercent: 10 });
  assert.equal((await est.estimate()).transientReserveBytes, 60 * MB);
  const none = new CapacityEstimator({ songCount: () => 10, readMemory: async () => ({ workingSetBytes: 1, limitBytes: null, rssBytes: 1, peakRssBytes: 1 }) });
  const e = await none.estimate();
  assert.equal(e.available, false); assert.equal(e.label, "unavailable");
  assert.equal((await none.guard()).allowed, true, "nothing to compare against: not blocked");
  assert.equal(fitBytesPerSong([{ songs: 1, mem: 1 }]), null);
});

test("low-memory protection blocks scans and channel adds; force overrides", async () => {
  const low = new CapacityEstimator({ songCount: () => 5, safetyPercent: 15, readMemory: async () => ({ workingSetBytes: 480 * MB, limitBytes: 512 * MB, scope: "container", rssBytes: 480 * MB, peakRssBytes: 480 * MB }) });
  const h = await boot({ capacity: low });
  try {
    const blocked = await h.admin("scan", { method: "POST", body: {} });
    assert.equal(blocked.status, 409); const bj = await blocked.json();
    assert.match(bj.error, /safety margin/); assert.equal(bj.capacity.overBudget, true);
    assert.equal((await h.admin("channels", { method: "POST", body: { channel: "@x" } })).status, 409);
    assert.equal((await h.admin("scan", { method: "POST", body: { force: true } })).status, 202);
    const cap = await (await h.admin("capacity")).json();
    assert.equal(cap.limitBytes, 512 * MB);
    const set = await h.admin("capacity/safety", { method: "POST", body: { percent: 3 } });
    assert.equal(set.status, 400);
    const ok = await h.admin("capacity/safety", { method: "POST", body: { percent: 5 } });
    assert.equal(ok.status, 200);
    assert.equal(h.store.settings.safetyPercent, 5);
  } finally { await h.close(); }
});

test("manager page carries the new sections and its script parses", async () => {
  const h = await boot();
  try {
    const html = await (await fetch(`${h.base}/${secret}/manage`)).text();
    for (const id of ['id="temporary"', 'data-tab="temporary"', 'id="tmpGen"']) assert.ok(html.includes(id), id);
    const start = html.indexOf("<script>") + 8, end = html.indexOf("</script>", start);
    assert.doesNotThrow(() => new Function(html.slice(start, end)));
  } finally { await h.close(); }
});

test("terminating while a Render-mode stream is playing ends that stream", async () => {
  const slow = { ...makeSource(), async *stream(_id, s, e) { for (let p = s; p <= e; p += 50_000) { await new Promise((r) => setTimeout(r, 40)); yield Buffer.alloc(Math.min(50_000, e - p + 1), 1); } } };
  const h = await boot({ source: slow });
  try {
    const a = await h.create({ bandwidthBytes: GB });
    const url = a.manifestUrl.replace("manifest.json", `media/${rec.id}`);
    const res = await fetch(url);
    const reader = res.body.getReader();
    await reader.read();
    await h.admin(`temporary/${a.addon.id}/terminate`, { method: "POST", body: { confirm: true } });
    let total = 0, ended = false;
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; total += value.length; } } catch { ended = true; }
    assert.ok(ended || total < SIZE, "stream did not run to completion after termination");
    // the server loop notices the cut on its next chunk; give it a moment to record the outcome
    for (let i = 0; i < 40 && h.store.get(a.addon.id).streamFailed < 1; i++) await new Promise((r) => setTimeout(r, 25));
    const v = h.store.view(h.store.get(a.addon.id));
    assert.ok(v.bandwidth.used < SIZE, `used ${v.bandwidth.used}`);
    assert.equal(v.requests.failed, 1);
    assert.equal((await fetch(url)).status, 404);
  } finally { await h.close(); }
});

test("Saved Messages state document: newest is read, old copies are removed only after the new one is sent", async () => {
  const msgs = []; let id = 0; const calls = [];
  const client = {
    getMessages: async (_peer, { search, limit }) => msgs.filter((m) => !search || m.message.startsWith(search)).slice(-limit).reverse(),
    sendFile: async (_p, { file, caption }) => { calls.push("send"); msgs.push({ id: ++id, message: caption, media: true, data: Buffer.from(file.buffer) }); },
    deleteMessages: async (_p, ids) => { calls.push("delete"); for (const i of ids) msgs.splice(msgs.findIndex((m) => m.id === i), 1); },
    downloadMedia: async (m) => m.data,
  };
  const fake = Object.create(TelegramSource.prototype); fake.client = client;
  assert.equal(await fake.loadStateDoc("teleflac-temp-v1"), null);
  await fake.saveStateDoc("teleflac-temp-v1", '{"n":1}');
  await fake.saveStateDoc("teleflac-temp-v1", '{"n":2}');
  assert.equal(await fake.loadStateDoc("teleflac-temp-v1"), '{"n":2}');
  assert.equal(msgs.length, 1);
  assert.deepEqual(calls, ["send", "send", "delete"]);
});


test("temporary addon service, resource mode and permanent expiry are validated and persisted", async () => {
  const store = new TempAddonStore({ now: () => T0, mode: "estimated" }); await store.init();
  const limited = store.create({ name: "Mochy guest", service: "mochy", resourceMode: "limited", expiresAt: T0 + 60_000, bandwidthBytes: GB, deviceLimit: 2 });
  assert.equal(limited.addon.service, "mochy"); assert.equal(limited.addon.resourceMode, "limited"); assert.equal(limited.addon.bandwidth.limit, GB); assert.equal(limited.addon.devices.limit, 2);
  const full = store.create({ name: "BitChord full", service: "bitchord", resourceMode: "full", noExpiry: true });
  assert.equal(full.addon.expiresAt, null); assert.equal(full.addon.bandwidth.limit, null); assert.equal(full.addon.bandwidth.remaining, null); assert.equal(full.addon.devices.limit, 0);
  assert.equal(store.statusOf(store.get(full.addon.id)), "active"); assert.equal(store.chargeGrant(store.get(full.addon.id), 10 * GB).ok, true);
  assert.equal(store.get(full.addon.id).bytesUsed, 10 * GB); assert.equal(store.linkTtlSeconds(store.get(full.addon.id), 3600), 3600);
  const eclipse = store.create({ name: "Eclipse guest", service: "eclipse", resourceMode: "full", noExpiry: true });
  assert.equal(eclipse.addon.service, "eclipse");
  assert.throws(() => store.create({ name: "bad service", service: "other", resourceMode: "full", noExpiry: true }), /BitChord, Mochy, LastWave, Eclipse or Revera/);
  assert.throws(() => store.create({ name: "bad mode", service: "mochy", resourceMode: "unlimited", noExpiry: true }), /limited or full/);
});

test("temporary Mochy endpoint uses Mochy manifest, track and stream response shapes", async () => {
  const h = await boot();
  try {
    const created = await h.admin("temporary", { method: "POST", body: { name: "Mochy", service: "mochy", resourceMode: "limited", expiresAt: new Date(T0 + 3600_000).toISOString(), bandwidthBytes: GB, deviceLimit: 2 } });
    assert.equal(created.status, 201); const data = await created.json(); const root = data.manifestUrl.replace("manifest.json", "");
    const manifest = await (await fetch(data.manifestUrl)).json(); assert.match(manifest.id, /^teleflac-mochy-ta_/); assert.deepEqual(manifest.resources, ["search", "stream"]);
    const found = await (await fetch(root + "search?q=Midnight")).json(); assert.equal(found.tracks[0].id, rec.id); assert.equal(found.tracks[0].codec, "flac"); assert.equal(found.tracks[0].quality, "LOSSLESS");
    const stream = await (await fetch(root + "stream/" + rec.id)).json(); assert.equal(stream.format, "flac"); assert.equal(stream.codec, "flac"); assert.equal(stream.quality, "LOSSLESS"); assert.ok(stream.url);
  } finally { await h.close(); }
});


test("temporary LastWave addon implements manifest, search and stream contract", async () => {
  const h = await boot();
  try {
    const created = await h.admin("temporary", { method: "POST", body: { name: "LastWave guest", service: "lastwave", resourceMode: "limited", expiresAt: new Date(T0 + 3600_000).toISOString(), bandwidthBytes: GB, deviceLimit: 2 } });
    assert.equal(created.status, 201);
    const data = await created.json(), root = data.manifestUrl.replace("manifest.json", "");
    const preflight = await fetch(root + "search?q=Midnight", { method: "OPTIONS", headers: { "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "x-eclipse-access" } });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("access-control-allow-headers") || "", /X-Eclipse-Access/i);
    const manifestResponse = await fetch(data.manifestUrl);
    assert.equal(manifestResponse.headers.get("access-control-allow-origin"), "*");
    const manifest = await manifestResponse.json();
    assert.deepEqual(manifest.resources, ["search", "stream"]);
    assert.equal(manifest.name, "LastWave guest");
    assert.match(manifest.id, /^teleflac-lastwave-ta_/);
    const foundResponse = await fetch(root + "search?q=Midnight");
    assert.equal(foundResponse.headers.get("access-control-allow-origin"), "*");
    const found = await foundResponse.json();
    assert.equal(found.tracks[0].id, rec.id);
    assert.equal(found.tracks[0].title, rec.title);
    assert.equal(found.tracks[0].artist, rec.artist);
    assert.equal(found.tracks[0].duration, rec.duration);
    const streamResponse = await fetch(root + "stream/" + rec.id);
    assert.equal(streamResponse.headers.get("access-control-allow-origin"), "*");
    const stream = await streamResponse.json();
    assert.ok(stream.url);
    assert.equal(stream.format, "flac");
    assert.equal(stream.codec, "flac");
    assert.equal(stream.container, "flac");
    assert.equal(stream.quality, "Lossless");
    assert.equal(stream.encrypted, false);
    assert.equal("bitDepth" in stream, false, "unknown bit depth must not be invented");
    assert.equal("sampleRate" in stream, false, "unknown sample rate must not be invented");
    assert.equal((await fetch(root + "search?q=Midnight", { method: "OPTIONS" })).status, 204);
  } finally { await h.close(); }
});


test("temporary Eclipse Music addon implements the documented manifest, search and stream contract", async () => {
  const h = await boot();
  try {
    const created = await h.admin("temporary", { method: "POST", body: { name: "Eclipse guest", service: "eclipse", resourceMode: "limited", expiresAt: new Date(T0 + 3600_000).toISOString(), bandwidthBytes: GB, deviceLimit: 2 } });
    assert.equal(created.status, 201);
    const data = await created.json(), root = data.manifestUrl.replace("manifest.json", "");
    const manifestResponse = await fetch(data.manifestUrl);
    assert.equal(manifestResponse.headers.get("access-control-allow-origin"), "*");
    const manifest = await manifestResponse.json();
    assert.equal(manifest.id, `app.teleflac.eclipse.${data.addon.id}`);
    assert.equal(manifest.name, "Eclipse guest");
    assert.deepEqual(manifest.resources, ["search", "stream"]);
    assert.deepEqual(manifest.types, ["track"]);
    assert.equal(manifest.contentType, "music");

    const searchResponse = await fetch(root + "search?q=Midnight");
    assert.equal(searchResponse.headers.get("access-control-allow-origin"), "*");
    const found = await searchResponse.json();
    assert.equal(found.tracks[0].id, rec.id);
    assert.equal(found.tracks[0].title, rec.title);
    assert.equal(found.tracks[0].artist, rec.artist);
    assert.equal(found.tracks[0].album, rec.album);
    assert.equal(found.tracks[0].duration, rec.duration);
    assert.equal(found.tracks[0].format, "flac");

    const streamResponse = await fetch(root + "stream/" + rec.id);
    assert.equal(streamResponse.headers.get("access-control-allow-origin"), "*");
    const stream = await streamResponse.json();
    assert.ok(stream.url);
    assert.equal(stream.format, "flac");
    assert.equal(stream.codec, "flac");
    assert.equal(stream.container, "flac");
    assert.equal(stream.manifest, "none");
    assert.equal(stream.encrypted, false);
  } finally { await h.close(); }
});

test("temporary LastWave service survives persistence and revoked links return 404", async () => {
  const store = new TempAddonStore({ now: () => T0, mode: "estimated" }); await store.init();
  const created = store.create({ name: "LastWave", service: "lastwave", resourceMode: "full", noExpiry: true });
  const restored = new TempAddonStore({ now: () => T0, mode: "estimated", load: async () => store.snapshot() });
  await restored.init();
  assert.equal(restored.get(created.addon.id).service, "lastwave");
  assert.ok(restored.authenticate(created.token).ok);
  restored.terminate(created.addon.id);
  assert.equal(restored.authenticate(created.token).ok, false);
});


test("LastWave reports real FLAC STREAMINFO values when the source header provides them", async () => {
  const header = Buffer.alloc(42);
  header.write("fLaC", 0, "ascii");
  header[4] = 0;
  header.writeUIntBE(34, 5, 3);
  const packed = (96_000n << 44n) | (23n << 36n) | 1_000_000n;
  header.writeBigUInt64BE(packed, 18);
  const source = { ...makeSource(), async *stream(_id, start, end) { yield header.subarray(start, end + 1); } };
  const h = await boot({ source });
  try {
    const a = await h.create({ name: "LastWave metadata", service: "lastwave" });
    const root = a.manifestUrl.replace("manifest.json", "");
    const stream = await (await fetch(root + "stream/" + rec.id)).json();
    assert.equal(stream.sampleRate, 96_000);
    assert.equal(stream.bitDepth, 24);
    assert.equal(stream.quality, "Hi-Res Lossless");
  } finally { await h.close(); }
});


test("temporary Revera addon exposes matchable tracks and Revera playback metadata", async () => {
  const h = await boot();
  try {
    const created = await h.admin("temporary", { method: "POST", body: {
      name: "Revera guest", service: "revera", resourceMode: "limited",
      expiresAt: new Date(T0 + 3600_000).toISOString(), bandwidthBytes: GB, deviceLimit: 2
    } });
    assert.equal(created.status, 201);
    const data = await created.json();
    const root = data.manifestUrl.replace("manifest.json", "");
    const search = await fetch(root + "search?q=Midnight");
    assert.equal(search.status, 200);
    const tracks = (await search.json()).tracks;
    assert.equal(tracks[0].id, rec.id);
    assert.equal(tracks[0].title, rec.title);
    assert.equal(tracks[0].artist, rec.artist);
    assert.equal(tracks[0].duration, rec.duration);
    assert.equal(tracks[0].size, rec.size);
    const stream = await fetch(root + "stream/" + encodeURIComponent(rec.id));
    assert.equal(stream.status, 200);
    const info = await stream.json();
    assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+\/temporary\//);
    assert.equal(info.format, "flac");
    assert.equal(info.mimeType, rec.mime);
    assert.equal(info.durationMs, rec.duration * 1000);
    assert.equal(info.sizeHint, rec.size);
    assert.equal(info.expiresInMs, 600000);
  } finally { await h.close(); }
});
