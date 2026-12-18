import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../src/app.js";

const SECRET = "deplexo-stats-secret-123";
const KEY = "k".repeat(32);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const source = {
  ready: true, records: new Map(), client: { connected: true }, scanProgress: { active: false, percent: 100, message: "ok" },
  snapshotSaved: true, snapshotRestored: false, size: 0, totalBytes: 0, listChannels: () => [],
  async search() { return []; }, async get() { return null; }, indexAll() { return Promise.resolve(); }
};
let fake, app, server, base, hits = 0, slowMs = 0;
const payload = () => ({ ok: true, ready: true, streams: { active: 1, max: 4, queued: 0 }, uniqueTracks: 7,
  totals: { started: 9, completed: 8, interrupted: 1, failed: 0, rejectedBusy: 0, bytesOut: 12345 },
  currentStreams: [{ title: "Live", artist: "Now", bytesSent: 10, expectedBytes: 20, startedAt: new Date().toISOString() }], recent: [], uptimeSec: 5 });

test.before(async () => {
  fake = http.createServer(async (q, r) => { hits++; if (slowMs) await sleep(slowMs); r.setHeader("content-type", "application/json"); r.end(JSON.stringify(payload())); });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  app = createApp(source, { secret: SECRET, mediaSecret: "m".repeat(32), publicUrl: "", delivery: { url: `http://127.0.0.1:${fake.address().port}`, key: KEY, ttl: 3600 } });
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); fake.closeAllConnections?.(); fake.close(); });
const stats = () => fetch(`${base}/${SECRET}/admin/stats`).then((r) => r.json());

test("dashboard stats carry Deplexo totals, unique songs and live streams", async () => {
  const j = await stats();
  assert.equal(j.delivery.available, true);
  assert.equal(j.delivery.totals.bytesOut, 12345);
  assert.equal(j.delivery.uniqueTracks, 7);
  assert.equal(j.delivery.currentStreams[0].title, "Live");
});

test("concurrent dashboards share one Deplexo request", async () => {
  await sleep(1700); // outlast both the delivery cache and the 1.5 s stats response cache
  const before = hits;
  await Promise.all([stats(), stats(), stats()]);
  assert.equal(hits - before, 1);
});

test("a slow Deplexo does not hold up the dashboard and the last numbers are kept with their age", async () => {
  await sleep(1700); // outlast both the delivery cache and the 1.5 s stats response cache
  slowMs = 4000;
  const t0 = Date.now();
  const j = await stats();
  assert.ok(Date.now() - t0 < 2000, "answered without waiting for Deplexo");
  assert.equal(j.delivery.totals.bytesOut, 12345);
  assert.equal(typeof j.delivery.ageMs, "number");
  slowMs = 0;
});