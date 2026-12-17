// Split deployment (audio served by another host), the SQLite index, and index-upload behavior.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { openToken } from "../src/token.js";
import { TelegramSource } from "../src/telegram.js";
import { createIndexStore } from "../src/record-store.js";
import { signedQuery } from "../src/util.js";

const key = "k".repeat(48);
const secret = "s3cr3t-s3cr3t-s3cr3t";
const mediaSecret = "m".repeat(32);
const rec = { id: "123_7", peerId: "123", msgId: 7, title: "Song", artist: "A", duration: 10, fileName: "a.flac", mime: "audio/flac", size: 1000 };

async function withApp(source, fn) {
  const app = createApp(source, { secret, mediaSecret, publicUrl: "", delivery: { url: "https://audio.example", key, ttl: 600 } });
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  try { await fn(`http://127.0.0.1:${srv.address().port}`); } finally { srv.close(); }
}
let audioReads = 0;
const source = () => {
  const s = new TelegramSource({ channels: [], dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "split-")) });
  s.peers.set("123", { className: "Channel", id: "123", accessHash: "-99887766" });
  s.addRecord({ ...rec, hay: "song a" });
  s.ready = true;
  s.stream = async function* () { audioReads++; yield Buffer.alloc(1000); };
  return s;
};

test("stream info returns a delivery URL with a valid, expiring token", () => withApp(source(), async (base) => {
  const j = await (await fetch(`${base}/${secret}/stream/123_7`)).json();
  assert.match(j.url, /^https:\/\/audio\.example\/a\/[A-Za-z0-9_-]+$/);
  assert.ok(!j.url.includes("99887766"));
  const t = openToken(key, j.url.split("/a/")[1]);
  assert.deepEqual(t.payload.p, { t: "channel", id: "123", h: "-99887766" });
  assert.equal(t.payload.m, 7);
  assert.equal(openToken(key, j.url.split("/a/")[1], Date.now() + 700_000).reason, "expired");
  assert.equal(j.codec, "flac");
}));

test("/media links redirect with an empty body; no audio is read or sent", () => withApp(source(), async (base) => {
  audioReads = 0;
  for (const method of ["GET", "HEAD"]) {
    const r = await fetch(`${base}/media/123_7?${signedQuery(mediaSecret, "123_7")}`, { method, redirect: "manual", headers: { Range: "bytes=0-" } });
    assert.equal(r.status, 302);
    assert.match(r.headers.get("location"), /^https:\/\/audio\.example\/a\//);
    assert.equal((await r.arrayBuffer()).byteLength, 0);
  }
  assert.equal(audioReads, 0);
}));

test("an unsigned /media link gets no token", () => withApp(source(), async (base) => {
  const r = await fetch(`${base}/media/123_7?exp=9999999999&sig=bad`, { redirect: "manual" });
  assert.equal(r.status, 404);
  assert.equal(r.headers.get("location"), null);
}));

test("a track whose source was removed does not fall back to serving audio here", () => {
  const s = source();
  s.peers.clear();
  return withApp(s, async (base) => {
    assert.equal((await fetch(`${base}/${secret}/stream/123_7`)).status, 404);
    assert.equal((await fetch(`${base}/media/123_7?${signedQuery(mediaSecret, "123_7")}`, { redirect: "manual" })).status, 404);
  });
});

test("private and public channels, groups and chats all map to a peer reference", () => {
  const s = source();
  const ref = (e) => { s.peers.set("5", e); return s.peerRef({ peerId: "5" }); };
  assert.deepEqual(ref({ className: "Channel", id: 5, accessHash: 9, username: "pub" }), { t: "channel", id: "5", h: "9", u: "pub" });
  assert.deepEqual(ref({ className: "Chat", id: 5 }), { t: "chat", id: "5" });
  assert.deepEqual(ref({ className: "User", id: 5, accessHash: 3 }), { t: "user", id: "5", h: "3" });
});

test("SQLite index behaves like a Map, including deletes during iteration", () => {
  const { kind, records } = createIndexStore(os.tmpdir(), "sqlite");
  assert.equal(kind, "sqlite");
  for (let i = 0; i < 1500; i++) records.set(`a_${i}`, { i, hay: `track ${i}` });
  records.set("a_0", { i: 0, hay: "replaced" });
  assert.equal(records.size, 1500);
  assert.equal([...records.keys()][0], "a_0");
  for (const [id, r] of records) if (r.i % 2) records.delete(id);
  assert.equal(records.size, 750);
  assert.equal([...records.values()].length, 750);
});

test("search results are identical on the SQLite and in-memory index", () => {
  const words = ["midnight", "signal", "rain", "city", "blue", "live", "remix", "night"];
  const make = (mode) => {
    process.env.INDEX_STORE = mode;
    const s = new TelegramSource({ channels: [] });
    delete process.env.INDEX_STORE;
    assert.equal(s.indexStore, mode);
    for (let i = 0; i < 3000; i++) {
      const t = `${words[i % 8]} ${words[(i * 3 + 1) % 8]} ${i}`;
      s.addRecord({ id: `1_${i}`, peerId: "1", msgId: i, title: t, artist: "x", duration: 100 + i, fileName: `${t}.flac`, mime: "audio/flac", size: i, hay: `${t} x` });
    }
    return s;
  };
  const a = make("memory"), b = make("sqlite");
  for (const q of ["midnight", "blue rain", "night city live", "signal 42", "zzzz", "remix blue signal"]) {
    assert.deepEqual(b.searchLocal(q), a.searchLocal(q), q);
  }
});

test("idle scans do not upload the index; a scan that finds a song does", async () => {
  const s = source();
  s.maxId.set("123", 7);
  s.snapshotSaved = true; s.indexDirty = false;
  let uploads = 0, posts = [];
  s.uploadSnapshot = async () => { uploads++; };
  s.saveChannels = async () => {};
  s.client = {
    getMessages: async () => [{ id: 7 }],
    iterMessages: async function* () { yield* posts; },
  };
  const log = console.log; console.log = () => {};
  try {
    for (let i = 0; i < 5; i++) await s.indexAll();
    assert.equal(uploads, 0);
    s.toRecord = (m) => ({ ...rec, id: "123_8", msgId: 8, title: "New one", duration: 55, hay: "new one" });
    posts = [{ id: 8 }];
    await s.indexAll();
    assert.equal(uploads, 1);
  } finally { console.log = log; }
});
