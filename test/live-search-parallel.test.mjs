// The live Telegram fallback searches all channels at once, keeps today's result order, and never caches a partial answer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Api } from "telegram";
import { TelegramSource } from "../src/telegram.js";

const DELAY = 200;
const msg = (id, title) => ({
  id, date: 1700000000 + id,
  media: { document: { className: "Document", mimeType: "audio/flac", size: 5000 + id, attributes: [
    new Api.DocumentAttributeAudio({ duration: 180, title, performer: `Artist ${id}` }),
    new Api.DocumentAttributeFilename({ fileName: `${title}.flac` }),
  ] } },
});

function makeSource(channels, { failing = new Set(), delay = DELAY } = {}) {
  const s = new TelegramSource({ channels: [], dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "live-par-")) });
  s.cache.searchSync = () => ({ rows: [] });
  s.cache.search = async () => ({ rows: [], nextCursor: null });
  s.calls = [];
  s.client = {
    iterMessages(entity, opts) {
      s.calls.push({ entity: entity.id, opts });
      return (async function* () {
        await new Promise((r) => setTimeout(r, delay));
        if (failing.has(entity.id)) throw new Error(`boom ${entity.id}`);
        for (const m of channels[entity.id]) yield m;
      })();
    },
  };
  for (const id of Object.keys(channels)) s.peers.set(id, { className: "Channel", id, title: `Chan ${id}`, accessHash: "1" });
  s.ready = true;
  return s;
}
// Different channels: ids are `<peerId>_<msgId>`, so no duplicates between them.
const three = () => ({
  "101": [msg(1, "Alpha One"), msg(2, "Alpha Two")],
  "102": [msg(1, "Bravo One"), msg(2, "Bravo Two")],
  "103": [msg(1, "Charlie One")],
});
const ids = (rows) => rows.map((r) => r.id);
const quiet = async (fn) => { // keep expected error logs out of the test output
  const e = console.error, l = console.log; console.error = console.log = () => {};
  try { return await fn(); } finally { console.error = e; console.log = l; }
};

test("three channels are searched in parallel and keep channel-then-message order", async () => {
  const s = makeSource(three());
  const t0 = performance.now();
  const rows = await quiet(() => s.search("one", { skipLocal: true }));
  const took = performance.now() - t0;
  console.info(`# live fallback with 3 channels x ${DELAY} ms: ${Math.round(took)} ms (sequential would be about ${3 * DELAY} ms)`);
  assert.ok(took >= DELAY - 20 && took < 420, `took ${took} ms`);
  assert.deepEqual(ids(rows), ["101_1", "101_2", "102_1", "102_2", "103_1"]);
  assert.equal(s.calls.length, 3);
  for (const c of s.calls) { assert.equal(c.opts.limit, 10); assert.equal(c.opts.search, "one"); assert.ok(c.opts.filter instanceof Api.InputMessagesFilterMusic); }
});

test("order stays channel order even when a later channel answers first", async () => {
  const s = makeSource(three());
  const real = s.client.iterMessages.bind(s.client);
  s.client.iterMessages = (entity, opts) => { // first channel is the slowest
    const it = real(entity, opts);
    return entity.id === "101" ? (async function* () { await new Promise((r) => setTimeout(r, 150)); yield* it; })() : it;
  };
  assert.deepEqual(ids(await quiet(() => s.search("x", { skipLocal: true }))), ["101_1", "101_2", "102_1", "102_2", "103_1"]);
});

test("a successful search is cached for 5 minutes and the second call does not touch Telegram", async () => {
  const s = makeSource(three(), { delay: 5 });
  await quiet(() => s.search("cached", { skipLocal: true }));
  assert.equal(s.calls.length, 3);
  const again = await quiet(() => s.search("cached", { skipLocal: true }));
  assert.equal(s.calls.length, 3);
  assert.equal(again.length, 5);
});

test("one failing channel keeps the others' results and is not cached", async () => {
  const s = makeSource(three(), { failing: new Set(["102"]), delay: 20 });
  const errors = [];
  const orig = console.error; console.error = (l) => errors.push(String(l));
  let rows;
  try { rows = await s.search("part", { skipLocal: true }); } finally { console.error = orig; }
  assert.deepEqual(ids(rows), ["101_1", "101_2", "103_1"]);
  assert.equal(errors.filter((l) => /Telegram Search Failed/i.test(l) && /Chan 102/.test(l) && /boom 102/.test(l)).length, 1, errors.join("\n"));
  assert.equal(s.liveCache.size, 0);
  await quiet(() => s.search("part", { skipLocal: true })); // asked again: goes back to Telegram
  assert.equal(s.calls.length, 6);
});

test("all channels failing throws and caches nothing", async () => {
  const s = makeSource(three(), { failing: new Set(["101", "102", "103"]), delay: 10 });
  await assert.rejects(quiet(() => s.search("down", { skipLocal: true })), /boom 101/);
  assert.equal(s.liveCache.size, 0);
});

test("a FLOOD_WAIT channel is not retried within the request", async () => {
  const s = makeSource(three(), { delay: 5 });
  const real = s.client.iterMessages;
  s.client.iterMessages = (entity, opts) => entity.id === "102"
    ? (async function* () { s.calls.push({ entity: "102" }); throw new Error("A wait of 30 seconds is required (FLOOD_WAIT_30)"); })()
    : real(entity, opts);
  const rows = await quiet(() => s.search("flood", { skipLocal: true }));
  assert.deepEqual(ids(rows), ["101_1", "101_2", "103_1"]);
  assert.equal(s.calls.filter((c) => c.entity === "102").length, 1);
  assert.equal(s.liveCache.size, 0);
});

test("concurrency is capped at 4 channels in flight", async () => {
  const chans = {}; for (let i = 1; i <= 7; i++) chans[String(200 + i)] = [msg(1, `T${i}`)];
  const s = makeSource(chans, { delay: 30 });
  let live = 0, peak = 0;
  const real = s.client.iterMessages;
  s.client.iterMessages = (entity, opts) => {
    const it = real(entity, opts);
    return (async function* () { live++; peak = Math.max(peak, live); try { yield* it; } finally { live--; } })();
  };
  const rows = await quiet(() => s.search("many", { skipLocal: true }));
  assert.equal(peak, 4);
  assert.deepEqual(ids(rows), Object.keys(chans).map((k) => `${k}_1`));
});
