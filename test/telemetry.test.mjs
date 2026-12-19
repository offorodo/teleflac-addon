import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  toBytes, parseRenderSeries, normalizeRenderBandwidth, normalizeRenderResource, providerGet, createRenderFetchers,
  createSync, ProviderError, normalizeDeplexoUsage, normalizeDeplexoLive, DEPLEXO_FIELD_MAP, redact, createDeplexoFetchers,
} from "../src/telemetry.js";
import { createApp } from "../src/app.js";

// Real Render responses captured from service srv-dcf0cu5g1s2s7390ebi0 on 2026-12-17.
const FX = JSON.parse(await readFile(new URL("./fixtures/render-metrics.json", import.meta.url), "utf8"));
const SID = FX.serviceId;
const MONTH = { periodStart: new Date("2026-12-01T00:00:00Z"), periodEnd: new Date("2026-12-17T09:40:00Z") };
const REGION = (code) => (e) => e instanceof ProviderError && e.code === code;
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const series = (unit, values, labels = { resource: SID }) => ({ labels: Object.entries(labels).map(([field, value]) => ({ field, value })), unit, values });
const pt = (timestamp, value) => ({ timestamp, value });

// ---------------------------------------------------------------- units
test("unit conversion distinguishes decimal and binary units", () => {
  assert.equal(toBytes(1, "KB"), 1000);
  assert.equal(toBytes(1, "mb"), 1e6);
  assert.equal(toBytes(2, "GB"), 2e9);
  assert.equal(toBytes(1, "KiB"), 1024);
  assert.equal(toBytes(1, "MiB"), 1048576);
  assert.equal(toBytes(1, "GiB"), 1073741824);
  assert.equal(toBytes(5, "bytes"), 5);
});
test("unknown units, negatives, booleans and non-numbers are errors, never guessed", () => {
  for (const [v, u] of [[1, "parsecs"], [1, undefined], [-1, "mb"], ["abc", "mb"], [true, "mb"], [null, "mb"], ["", "mb"]]) {
    assert.throws(() => toBytes(v, u), REGION("malformed"), JSON.stringify([v, u]));
  }
});

// ---------------------------------------------------------------- Render bandwidth
test("Render monthly bandwidth from the real response sums per-hour intervals", () => {
  const r = normalizeRenderBandwidth(FX.bandwidth, { resourceId: SID, ...MONTH });
  assert.equal(r.points, 77);
  assert.ok(Math.abs(r.bytes - 4103.656526238e6) < 1, `bytes ${r.bytes}`);
  assert.equal(r.firstPointAt, "2026-12-13T03:00:00.000Z");
  assert.equal(r.lastPointAt, "2026-12-17T09:00:00.000Z");
  assert.equal(r.possiblyPartial, true, "first sample is days after the period start, so history may be truncated");
});
test("the metrics-wrapper shape yields the same total as the REST shape", () => {
  const rest = normalizeRenderBandwidth(FX.bandwidth, { resourceId: SID, ...MONTH });
  const wrapped = normalizeRenderBandwidth({ resourceId: SID, metrics: [{ type: "bandwidth_usage", data: FX.bandwidth }] }, { resourceId: SID, ...MONTH });
  assert.equal(wrapped.bytes, rest.bytes);
});
test("duplicate samples (same labels and timestamp) are not double counted", () => {
  const dup = [...FX.bandwidth, ...FX.bandwidth];
  assert.equal(normalizeRenderBandwidth(dup, { resourceId: SID, ...MONTH }).bytes, normalizeRenderBandwidth(FX.bandwidth, { resourceId: SID, ...MONTH }).bytes);
});
test("series for other resources and samples outside the period are ignored", () => {
  const body = [series("mb", [pt("2026-12-10T00:00:00Z", 100), pt("2026-11-30T23:00:00Z", 999)]), series("mb", [pt("2026-12-10T00:00:00Z", 555)], { resource: "srv-other" })];
  assert.equal(normalizeRenderBandwidth(body, { resourceId: SID, ...MONTH }).bytes, 100e6);
});
test("a running total is refused rather than summed", () => {
  const values = Array.from({ length: 12 }, (_, i) => pt(`2026-12-0${i < 9 ? i + 1 : 9}T${String(i).padStart(2, "0")}:00:00Z`, (i + 1) * 100));
  const cumulative = [series("mb", Array.from({ length: 12 }, (_, i) => pt(`2026-12-10T${String(i).padStart(2, "0")}:00:00Z`, (i + 1) * 100)))];
  assert.throws(() => normalizeRenderBandwidth(cumulative, { resourceId: SID, ...MONTH }), REGION("malformed"));
  assert.ok(values.length);
});
test("genuine zero is a value; an empty or missing response is unavailable, not zero", () => {
  const zero = normalizeRenderBandwidth([series("mb", [pt("2026-12-10T00:00:00Z", 0)])], { resourceId: SID, ...MONTH });
  assert.equal(zero.bytes, 0);
  assert.throws(() => normalizeRenderBandwidth([], { resourceId: SID, ...MONTH }), REGION("missing"));
  assert.throws(() => normalizeRenderBandwidth([series("mb", [])], { resourceId: SID, ...MONTH }), REGION("missing"));
});
test("malformed Render responses are rejected", () => {
  assert.throws(() => parseRenderSeries({ nope: 1 }), REGION("malformed"));
  assert.throws(() => parseRenderSeries("oops"), REGION("malformed"));
  assert.throws(() => parseRenderSeries([{ labels: [], unit: "mb" }]), REGION("malformed"));
  assert.throws(() => parseRenderSeries([series("mb", [pt("not-a-date", 1)])]), REGION("malformed"));
  assert.throws(() => parseRenderSeries([series("mb", [pt("2026-12-10T00:00:00Z", "NaN")])]), REGION("malformed"));
  assert.throws(() => normalizeRenderBandwidth([series("furlongs", [pt("2026-12-10T00:00:00Z", 1)])], { resourceId: SID, ...MONTH }), REGION("malformed"));
});

// ---------------------------------------------------------------- Render CPU / RAM
test("CPU and RAM use only the live instance during a rollover (terminated instance excluded)", () => {
  const opts = { resourceId: SID, liveWindowMs: 180_000 };
  const cpu = normalizeRenderResource(FX.cpu, FX["cpu-limit"], { kind: "cpu", ...opts });
  assert.equal(cpu.liveInstanceCount, 1);
  assert.equal(cpu.instances[0].instance, `${SID}-sjx9f`);
  assert.equal(cpu.used, 0.00049856666);
  assert.equal(cpu.limit, 0.15);
  assert.equal(cpu.percent.toFixed(2), "0.33");
  const mem = normalizeRenderResource(FX.memory, FX["memory-limit"], { kind: "memory", ...opts });
  assert.equal(mem.used, 223641600);
  assert.equal(mem.limit, 536870900);
  assert.equal(mem.percent.toFixed(2), "41.66");
  assert.equal(mem.sampleAt, "2026-12-17T09:40:00.000Z");
});
test("with two genuinely live instances usage and limits are both summed (not averaged, not first-series)", () => {
  const t = "2026-12-17T09:40:00Z";
  const usage = [series("bytes", [pt(t, 100)], { resource: SID, instance: "a" }), series("bytes", [pt(t, 300)], { resource: SID, instance: "b" })];
  const limit = [series("bytes", [pt(t, 512)], { resource: SID, instance: "a" }), series("bytes", [pt(t, 512)], { resource: SID, instance: "b" })];
  const r = normalizeRenderResource(usage, limit, { kind: "memory", resourceId: SID, liveWindowMs: 180_000 });
  assert.equal(r.used, 400);
  assert.equal(r.limit, 1024);
  assert.equal(r.liveInstanceCount, 2);
});
test("an instance's older samples are never added to its latest sample", () => {
  const usage = [series("cpu", [pt("2026-12-17T09:36:00Z", 0.5), pt("2026-12-17T09:37:00Z", 0.6), pt("2026-12-17T09:38:00Z", 0.7)], { resource: SID, instance: "a" })];
  const limit = [series("cpu", [pt("2026-12-17T09:38:00Z", 1)], { resource: SID, instance: "a" })];
  const r = normalizeRenderResource(usage, limit, { kind: "cpu", resourceId: SID, liveWindowMs: 180_000 });
  assert.equal(r.used, 0.7);
  assert.equal(r.percent.toFixed(2), "70.00");
});
test("missing limit leaves the percentage unavailable instead of inventing one", () => {
  const r = normalizeRenderResource(FX.memory, [], { kind: "memory", resourceId: SID, liveWindowMs: 180_000 });
  assert.equal(r.limit, null);
  assert.equal(r.percent, null);
  assert.match(r.limitError, /limit/);
});
test("no usage samples, or an unexpected unit, is an error", () => {
  assert.throws(() => normalizeRenderResource([], [], { kind: "cpu", resourceId: SID, liveWindowMs: 1 }), REGION("missing"));
  assert.throws(() => normalizeRenderResource([series("percent", [pt("2026-12-17T09:40:00Z", 1)])], [], { kind: "cpu", resourceId: SID, liveWindowMs: 1 }), REGION("malformed"));
});

// ---------------------------------------------------------------- HTTP errors
test("provider HTTP failures are classified and never leak the token", async () => {
  const TOKEN = "rnd_SUPER_SECRET_TOKEN";
  const call = (fetchImpl) => providerGet("https://api.render.com/v1/x", { headers: { Authorization: "Bearer " + TOKEN }, fetchImpl, provider: "Render" });
  await assert.rejects(call(async () => json({}, 401)), REGION("auth"));
  await assert.rejects(call(async () => json({}, 403)), REGION("forbidden"));
  await assert.rejects(call(async () => json({}, 500)), REGION("http"));
  await assert.rejects(call(async () => { const e = new Error("t"); e.name = "TimeoutError"; throw e; }), REGION("timeout"));
  await assert.rejects(call(async () => { throw new TypeError("fetch failed: " + TOKEN); }), (e) => e.code === "network" && !e.message.includes(TOKEN));
  await assert.rejects(call(async () => new Response("<html>", { status: 200 })), REGION("malformed"));
  await assert.rejects(call(async () => json({}, 429, { "retry-after": "42" })), (e) => e.code === "rate_limited" && e.retryAfterSec === 42);
});

// ---------------------------------------------------------------- Render fetchers (end to end, faked network)
const renderFake = (overrides = {}) => {
  const calls = [];
  const impl = async (url, opts) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, params: Object.fromEntries(u.searchParams), auth: opts.headers.Authorization });
    const metric = u.pathname.split("/").pop();
    if (overrides[metric]) return overrides[metric](u);
    return json(FX[metric]);
  };
  return { impl, calls };
};
test("Render bandwidth fetcher queries the service for the UTC calendar month and reports percent of the configured allowance", async () => {
  const f = renderFake();
  const r = await createRenderFetchers({ token: "tok", serviceId: SID, allowanceBytes: 5e9, fetchImpl: f.impl, now: () => new Date("2026-12-17T09:40:00Z") }).bandwidth();
  assert.equal(f.calls[0].path, "/v1/metrics/bandwidth");
  assert.equal(f.calls[0].params.resource, SID);
  assert.equal(f.calls[0].params.startTime, "2026-12-01T00:00:00.000Z");
  assert.equal(f.calls[0].auth, "Bearer tok");
  assert.equal(r.scope, "service");
  assert.equal(r.percent.toFixed(2), "82.07");
  assert.match(r.allowanceSource, /configured/);
  assert.ok(!JSON.stringify(r).includes("tok\""), "no secret in the result");
});
test("Render resources fetcher returns CPU and RAM, and degrades per metric", async () => {
  const f = renderFake();
  const mk = (fx) => createRenderFetchers({ token: "tok", serviceId: SID, allowanceBytes: 5e9, fetchImpl: fx.impl, now: () => new Date("2026-12-17T09:40:00Z") });
  const ok = await mk(f).resources();
  assert.equal(ok.cpu.percent.toFixed(2), "0.33");
  assert.equal(ok.memory.percent.toFixed(2), "41.66");
  assert.deepEqual(ok.errors, {});
  const partial = await mk(renderFake({ memory: () => json({ bad: true }) })).resources();
  assert.ok(partial.cpu);
  assert.equal(partial.memory, undefined);
  assert.match(partial.errors.memory, /not a list/);
  await assert.rejects(mk(renderFake({ cpu: () => json({ bad: 1 }), memory: () => json({ bad: 1 }) })).resources(), REGION("missing"));
});

// ---------------------------------------------------------------- sync manager
const clock = () => { let t = 1_000_000; return { now: () => t, advance: (ms) => { t += ms; } }; };
test("overlapping refreshes share one request (single flight)", async () => {
  let n = 0, release;
  const gate = new Promise((r) => { release = r; });
  const s = createSync({ name: "x", fetchFn: async () => { n++; await gate; return { v: 1 }; } });
  const a = s.refresh({ force: true }), b = s.refresh({ force: true }), c = s.refresh();
  release(); await Promise.all([a, b, c]);
  assert.equal(n, 1);
  assert.equal(s.snapshot().status, "ok");
});
test("results are cached for the ttl and a manual refresh bypasses the cache", async () => {
  const c = clock(); let n = 0;
  const s = createSync({ name: "x", ttlMs: 60_000, now: c.now, fetchFn: async () => ({ n: ++n }) });
  await s.refresh(); await s.refresh(); assert.equal(n, 1);
  c.advance(61_000); await s.refresh(); assert.equal(n, 2);
  await s.refresh({ force: true }); assert.equal(n, 3);
});
test("a failed refresh keeps the last good value, marks it STALE, and never substitutes zero", async () => {
  const c = clock(); let fail = false;
  const s = createSync({ name: "x", ttlMs: 1, now: c.now, fetchFn: async () => { if (fail) throw new ProviderError("auth", "Render rejected the API key (HTTP 401)"); return { bytes: 123 }; } });
  await s.refresh({ force: true });
  const good = s.snapshot();
  assert.equal(good.status, "ok");
  fail = true; c.advance(5000);
  await s.refresh({ force: true });
  const bad = s.snapshot();
  assert.equal(bad.status, "stale");
  assert.deepEqual(bad.value, { bytes: 123 });
  assert.equal(bad.lastSuccessAt, good.lastSuccessAt, "last successful sync time is preserved");
  assert.equal(bad.error.code, "auth");
  assert.match(bad.error.message, /401/);
});
test("a value older than staleMs is stale even if nothing failed", async () => {
  const c = clock();
  const s = createSync({ name: "x", staleMs: 10_000, now: c.now, fetchFn: async () => ({ v: 1 }) });
  await s.refresh({ force: true });
  assert.equal(s.snapshot().status, "ok");
  c.advance(11_000);
  assert.equal(s.snapshot().status, "stale");
});
test("never-synced states: pending, unavailable (error, no value) and not_configured", async () => {
  const s = createSync({ name: "x", fetchFn: async () => { throw new ProviderError("timeout", "Render did not respond within 8s"); } });
  assert.equal(s.snapshot().status, "pending");
  await s.refresh({ force: true });
  const u = s.snapshot();
  assert.equal(u.status, "unavailable");
  assert.equal(u.value, null);
  assert.equal(u.lastSuccessAt, null);
  const nc = createSync({ name: "y", configured: false, notConfigured: "Set TOKEN", fetchFn: async () => ({}) });
  assert.equal(nc.snapshot().status, "not_configured");
  assert.equal(nc.snapshot().error.message, "Set TOKEN");
});
test("Retry-After from a rate limit is honoured, even for a forced refresh", async () => {
  const c = clock(); let n = 0;
  const s = createSync({ name: "x", now: c.now, fetchFn: async () => { n++; throw new ProviderError("rate_limited", "slow down", { retryAfterSec: 30 }); } });
  await s.refresh({ force: true }); await s.refresh({ force: true });
  assert.equal(n, 1);
  assert.ok(s.snapshot().retryAfterAt);
  c.advance(31_000); await s.refresh({ force: true });
  assert.equal(n, 2);
});
test("reading never blocks on a refresh when a value already exists", async () => {
  const c = clock(); let slow = false;
  const s = createSync({ name: "x", ttlMs: 1, now: c.now, fetchFn: async () => { if (slow) await new Promise((r) => setTimeout(r, 400)); return { v: 1 }; } });
  await s.read({ force: true, waitMs: 1000 });
  slow = true; c.advance(10);
  const t0 = Date.now();
  const snap = await s.read({ waitMs: 1000 });
  assert.ok(Date.now() - t0 < 150, "returned immediately with the cached value");
  assert.equal(snap.refreshing, true);
  assert.deepEqual(snap.value, { v: 1 });
});

// ---------------------------------------------------------------- Deplexo (no guessing)
// Numeric values from a real /apps/{id}/live-stats response, 2026-12-17.
const DEPLEXO_LIVE = { status: "running", cpuPct: 0.026241196052723126, memBytes: 27914240, memLimitBytes: 134217728, netTotalBytes: 2601640272, netMonthlyBytes: 2601636108, netMonthlyAvailable: true };
test("Deplexo never guesses: a response without the verified fields yields no value", () => {
  const anything = { bandwidth: { used: 1 }, usage: { bytes: 299450000 }, cpu: 1, memory: 2 };
  assert.throws(() => normalizeDeplexoUsage(anything), REGION("missing"));
  assert.throws(() => normalizeDeplexoLive(anything), REGION("missing"));
  assert.equal(DEPLEXO_FIELD_MAP.usage.bandwidthUsed.path, "netMonthlyBytes");
});
test("Deplexo monthly traffic, CPU and RAM from the real response shape", async () => {
  const d = createDeplexoFetchers({ token: "t", appId: "APP", fetchImpl: async () => json(DEPLEXO_LIVE) });
  const u = await d.usage();
  assert.equal(u.bandwidthUsedBytes, 2601636108);
  assert.equal(u.bandwidthAllowanceBytes, 100 * 1024 ** 3);
  assert.equal(u.percent.toFixed(2), "2.42");
  const l = await d.live();
  assert.equal(l.memory.used, 27914240);
  assert.equal(l.memory.limit, 134217728);
  assert.equal(l.memory.percent.toFixed(2), "20.80");
  assert.equal(l.cpu.limit, 0.25);
  assert.equal(l.cpu.percent.toFixed(2), "10.50");
});
test("Deplexo usage and live metrics share one live-stats request", async () => {
  let calls = 0;
  const d = createDeplexoFetchers({
    token: "t",
    appId: "APP",
    fetchImpl: async (url) => {
      calls++;
      assert.match(String(url), /\/apps\/APP\/live-stats$/);
      await new Promise((resolve) => setTimeout(resolve, 15));
      return json(DEPLEXO_LIVE);
    },
  });
  const [usage, live] = await Promise.all([d.usage(), d.live()]);
  assert.equal(calls, 1, "usage and live panels must share the same upstream response");
  assert.equal(usage.bandwidthUsedBytes, 2601636108);
  assert.equal(live.memory.used, 27914240);
});

test("Deplexo netMonthlyBytes is not trusted unless the provider flags it available", async () => {
  const d = createDeplexoFetchers({ token: "t", appId: "APP", fetchImpl: async () => json({ ...DEPLEXO_LIVE, netMonthlyBytes: 0, netMonthlyAvailable: false }) });
  await assert.rejects(d.usage(), REGION("missing"));
});
test("Render requests use the documented query parameters", async () => {
  const f = renderFake();
  const r = createRenderFetchers({ token: "tok", serviceId: SID, allowanceBytes: 5e9, fetchImpl: f.impl, now: () => new Date("2026-12-17T09:40:00Z") });
  await r.bandwidth(); await r.resources();
  assert.deepEqual(Object.keys(f.calls[0].params).sort(), ["endTime", "resource", "startTime"]);
  for (const c of f.calls.slice(1)) assert.deepEqual(Object.keys(c.params).sort(), ["endTime", "resolutionSeconds", "resource", "startTime"]);
});
// The next tests exercise the path-mapping MECHANISM with a synthetic response. They say nothing about Deplexo's real schema.
const MAP = {
  usage: { bandwidthUsed: { path: "a.used", unitPath: "a.unit" }, bandwidthAllowance: { path: "a.cap", unitPath: "a.unit" }, periodStart: { path: "a.from" }, periodEnd: { path: "a.to" } },
  liveStats: { cpuUsed: { path: "c.used", unit: "cores" }, cpuLimit: { path: "c.limit" }, memoryUsed: { path: "m.used", unit: "mib" }, memoryLimit: { path: "m.limit", unit: "mib" }, status: { path: "s" }, sampleAt: null },
};
test("mapped Deplexo usage converts units, computes remaining and percent", () => {
  const r = normalizeDeplexoUsage({ a: { used: 25, cap: 100, unit: "GB", from: "2026-12-01", to: "2026-12-31" } }, MAP.usage);
  assert.equal(r.bandwidthUsedBytes, 25e9);
  assert.equal(r.bandwidthAllowanceBytes, 100e9);
  assert.equal(r.remainingBytes, 75e9);
  assert.equal(r.percent, 25);
  assert.equal(r.periodStart, "2026-12-01");
  assert.equal(normalizeDeplexoUsage({ a: { used: 512, cap: 1, unit: "MiB" } }, MAP.usage).bandwidthUsedBytes, 512 * 1048576);
});
test("Deplexo genuine zero is a value; a missing field or bad value is unavailable", () => {
  assert.equal(normalizeDeplexoUsage({ a: { used: 0, cap: 100, unit: "GB" } }, MAP.usage).percent, 0);
  assert.throws(() => normalizeDeplexoUsage({ a: { cap: 100, unit: "GB" } }, MAP.usage), REGION("missing"));
  assert.throws(() => normalizeDeplexoUsage({ a: { used: "lots", cap: 100, unit: "GB" } }, MAP.usage), REGION("malformed"));
  assert.throws(() => normalizeDeplexoUsage({ a: { used: 1, cap: 100, unit: "stone" } }, MAP.usage), REGION("malformed"));
  assert.throws(() => normalizeDeplexoUsage("<html>", MAP.usage), REGION("malformed"));
  const noAllowance = normalizeDeplexoUsage({ a: { used: 1, unit: "GB" } }, MAP.usage);
  assert.equal(noAllowance.percent, null, "no allowance -> no percentage");
  assert.ok(noAllowance.allowanceError);
});
test("mapped Deplexo live stats give CPU and RAM and report per-metric gaps", () => {
  const r = normalizeDeplexoLive({ c: { used: 0.05, limit: 0.25 }, m: { used: 100, limit: 512 }, s: "running" }, MAP.liveStats);
  assert.equal(r.cpu.percent, 20);
  assert.equal(r.memory.used, 100 * 1048576);
  assert.equal(r.memory.percent.toFixed(2), "19.53");
  assert.equal(r.status, "running");
  const noMem = normalizeDeplexoLive({ c: { used: 0.05, limit: 0.25 } }, MAP.liveStats);
  assert.equal(noMem.memory, null);
  assert.match(noMem.memoryError, /m\.used/);
  assert.throws(() => normalizeDeplexoLive({}, MAP.liveStats), REGION("missing"));
});
test("redaction hides secret-looking keys and caps array size", () => {
  const r = redact({ token: "abc", nested: { apiKey: "k", Authorization: "Bearer x", ok: 1 }, list: Array.from({ length: 500 }, (_, i) => i) });
  assert.equal(r.token, "[redacted]");
  assert.equal(r.nested.apiKey, "[redacted]");
  assert.equal(r.nested.Authorization, "[redacted]");
  assert.equal(r.nested.ok, 1);
  assert.equal(r.list.length, 200);
});
test("Deplexo probe returns redacted raw bodies and reports per-endpoint errors", async () => {
  const impl = async (url) => {
    if (url.endsWith("/usage")) return json({ used: 1, apiToken: "dplx_secret" });
    if (url.endsWith("/usage/timeseries")) return json({}, 404);
    return json({ cpu: 2 });
  };
  const p = await createDeplexoFetchers({ token: "dplx_secret", appId: "APP", fetchImpl: impl }).probe();
  assert.equal(p.usage.body.apiToken, "[redacted]");
  assert.equal(p.usageTimeseries.ok, false);
  assert.equal(p.usageTimeseries.code, "http");
  assert.deepEqual(p.liveStats.body, { cpu: 2 });
  assert.ok(!JSON.stringify(p).includes("dplx_secret"));
});

// ---------------------------------------------------------------- app integration: separation + Unavailable
const SECRET = "telemetry-secret-0123456789";
const src = { ready: true, records: new Map(), client: { connected: true }, scanProgress: { active: false, percent: 100, message: "ok" }, snapshotSaved: true, size: 0, totalBytes: 0, listChannels: () => [], async search() { return []; }, async get() { return null; } };
async function withApp(fetchImpl, opts, run) {
  const prev = { key: process.env.RENDER_API_KEY, svc: process.env.RENDER_SERVICE_ID };
  process.env.RENDER_API_KEY = "rnd_APP_TEST_TOKEN"; process.env.RENDER_SERVICE_ID = SID;
  const app = createApp(src, { secret: SECRET, mediaSecret: "m".repeat(32), publicUrl: "", telemetry: { fetchImpl }, ...opts });
  const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}/${SECRET}/admin/`;
  try { await run((p) => fetch(base + p).then(async (r) => ({ status: r.status, text: await r.text() }))); }
  finally {
    await new Promise((r) => srv.close(r));
    for (const [k, v] of [["RENDER_API_KEY", prev.key], ["RENDER_SERVICE_ID", prev.svc]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const settle = () => new Promise((r) => setTimeout(r, 40));

test("stats keep provider usage and local audio counters in separate sections", async () => {
  const f = renderFake();
  await withApp(f.impl, {}, async (get) => {
    await get("stats"); await settle();
    const j = JSON.parse((await get("stats")).text);
    assert.equal(j.telemetry.render.bandwidth.status, "ok");
    assert.ok(Math.abs(j.telemetry.render.bandwidth.value.bytes - 4103.656526238e6) < 1);
    assert.equal(j.telemetry.render.resources.status, "ok");
    assert.equal(j.telemetry.render.resources.value.memory.percent.toFixed(2), "41.66");
    assert.equal(j.audio.scope, "local");
    assert.equal(j.audio.sinceRestart, true);
    assert.equal(j.audio.renderBytes, 0, "local counter is its own number");
    assert.equal(j.audio.deplexoBytes, null, "no delivery process configured -> unknown, not zero");
    assert.equal(j.audio.activeStreams, null);
    assert.equal(j.localProcess.scope === "container" || j.localProcess.scope === "process", true);
    assert.equal(j.telemetry.deplexo.usage.status, "not_configured");
    assert.ok(!(await get("stats")).text.includes("rnd_APP_TEST_TOKEN"), "token never appears in dashboard JSON");
  });
});
test("Render auth failure shows Unavailable with a readable reason, and local counters are NOT substituted", async () => {
  const f = renderFake({ bandwidth: () => json({ message: "unauthorized" }, 401), cpu: () => json({}, 401), "cpu-limit": () => json({}, 401), memory: () => json({}, 401), "memory-limit": () => json({}, 401) });
  await withApp(f.impl, {}, async (get) => {
    await get("stats"); await settle();
    const j = JSON.parse((await get("stats")).text);
    const b = j.telemetry.render.bandwidth;
    assert.equal(b.status, "unavailable");
    assert.equal(b.value, null);
    assert.equal(b.lastSuccessAt, null);
    assert.equal(b.error.code, "auth");
    assert.match(b.error.message, /rejected the API key/);
    assert.equal(j.audio.renderBytes, 0);
    assert.equal(j.telemetry.render.resources.status, "unavailable");
  });
});
test("an unrecognised Deplexo response is Unavailable (not zero, not the local counter)", async () => {
  const impl = async (url, opts) => {
    if (String(url).includes("deplexo.com")) return json({ some: "response" });
    return renderFake().impl(url, opts);
  };
  await withApp(impl, { deplexoApi: { token: "dplx_APP_TEST_TOKEN", appId: "APP" } }, async (get) => {
    await get("stats"); await settle();
    const j = JSON.parse((await get("stats")).text);
    for (const k of ["usage", "live"]) {
      assert.equal(j.telemetry.deplexo[k].status, "unavailable");
      assert.equal(j.telemetry.deplexo[k].value, null);
      assert.equal(j.telemetry.deplexo[k].error.code, "missing");
    }
    assert.ok(!JSON.stringify(j).includes("dplx_APP_TEST_TOKEN"));
    const raw = JSON.parse((await get("telemetry/raw")).text);
    assert.deepEqual(raw.deplexo.usage.body, { some: "response" });
    assert.ok(!JSON.stringify(raw).includes("dplx_APP_TEST_TOKEN"));
  });
});
test("raw Deplexo probe is 503 when Deplexo is not configured", async () => {
  await withApp(renderFake().impl, {}, async (get) => { assert.equal((await get("telemetry/raw")).status, 503); });
});
test("polling reuses the cache; ?refresh=1 forces a provider sync", async () => {
  const f = renderFake();
  await withApp(f.impl, {}, async (get) => {
    await get("stats"); await settle();
    const after1 = f.calls.length;
    assert.equal(after1, 5, "bandwidth + cpu + cpu-limit + memory + memory-limit");
    await get("stats"); await get("stats"); await settle();
    assert.equal(f.calls.length, after1, "normal polls do not hit the provider again");
    await get("stats?refresh=1"); await settle();
    assert.equal(f.calls.length, after1 * 2, "manual refresh re-syncs");
  });
});
test("a slow provider never blocks the dashboard", async () => {
  const impl = async () => new Promise(() => {}); // never answers
  await withApp(impl, {}, async (get) => {
    const t0 = Date.now();
    const j = JSON.parse((await get("stats")).text);
    assert.ok(Date.now() - t0 < 2500);
    assert.equal(j.telemetry.render.bandwidth.status, "pending");
    assert.equal(j.telemetry.render.bandwidth.value, null);
  });
});

// ---------------------------------------------------------------- the shipped dashboard code
test("dashboard renderer shows provider values, Unavailable, STALE and zero correctly", async () => {
  const page = await (async () => {
    const app = createApp(src, { secret: SECRET, mediaSecret: "m".repeat(32), publicUrl: "" });
    const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    try { return await fetch(`http://127.0.0.1:${srv.address().port}/${SECRET}/manage`).then((r) => r.text()); } finally { srv.close(); }
  })();
  const from = page.indexOf("function tsAgo(iso)"), to = page.indexOf("function renderStats(j)");
  assert.ok(from > 0 && to > from, "renderer present in the shipped page");
  const els = new Map();
  const $ = (sel) => { const id = sel.slice(1); if (!els.has(id)) els.set(id, { textContent: "" }); return els.get(id); };
  const fmt = (n) => `${Number(n)}B`, dur = (ms) => `${Math.round(ms / 1000)}s`, num = (n) => String(n);
  const renderTelemetry = new Function("$", "fmt", "dur", "num", page.slice(from, to) + "; return renderTelemetry;")($, fmt, dur, num);
  const text = (id) => els.get(id).textContent;
  const iso = (offset = 0) => new Date(Date.now() - offset).toISOString();
  const snap = (status, value, extra = {}) => ({ status, value, lastSuccessAt: value ? iso(5000) : null, error: null, ...extra });

  renderTelemetry({
    audio: { activeStreams: 2 },
    telemetry: {
      render: {
        bandwidth: snap("ok", { bytes: 4103653413, allowanceBytes: 5e9, percent: 82.0730683, firstPointAt: "2026-12-13T03:00:00.000Z", possiblyPartial: true }),
        resources: snap("ok", { cpu: { used: 0.00318237, limit: 0.15, percent: 2.1215800 }, memory: { used: 223641600, limit: 536870900, percent: 41.6574 }, errors: {} }),
      },
      deplexo: {
        usage: snap("unavailable", null, { error: { code: "unmapped", message: "Deplexo bandwidth used field is not mapped yet (response schema unverified)" } }),
        live: snap("stale", { cpu: { used: 1, limit: 4, percent: 25, unit: "cores" }, memory: { used: 100, limit: 200, percent: 50 } }, { error: { code: "timeout", message: "Deplexo did not respond within 8s" } }),
      },
    },
  });
  assert.equal(text("renderBandwidthPercent"), "82.07%");
  assert.equal(text("renderBandwidthUsed"), "4103653413B / 5 GB");
  assert.equal(els.get("renderBandwidthUsed").title, "Counted since 2026-12-13");
  assert.match(text("renderBandwidthStatus"), /^Render · service-level · Current · last successful sync 5s ago/);
  assert.equal(text("renderCpu"), "2.12%");
  assert.equal(text("renderRam"), "213 / 512 MB");
  assert.equal(text("renderRamDetail"), "41.66% used");
  assert.equal(text("deplexoBandwidthPercent"), "Unavailable");
  assert.equal(text("deplexoBandwidthUsed"), "Unavailable");
  assert.match(text("deplexoBandwidthStatus"), /not mapped yet.*last successful sync: never/);
  assert.equal(text("deplexoCpu"), "25.00%");
  assert.match(text("deplexoCpuDetail"), /STALE/);
  assert.match(text("resourceStatus"), /STALE · last successful sync .* latest sync failed: Deplexo did not respond/);
  assert.equal(text("activeStreams"), "2");

  // A genuine provider zero is shown as 0.00%, not Unavailable.
  renderTelemetry({ audio: {}, telemetry: { render: { bandwidth: snap("ok", { bytes: 0, allowanceBytes: 5e9, percent: 0, firstPointAt: iso(), possiblyPartial: false }), resources: snap("unavailable", null) }, deplexo: {} } });
  assert.equal(text("renderBandwidthPercent"), "0.00%");
  assert.equal(text("activeStreams"), "Unavailable");

  // Missing telemetry entirely never renders a number.
  renderTelemetry({});
  assert.equal(text("renderBandwidthPercent"), "Unavailable");
  assert.equal(text("renderCpu"), "Unavailable");
  assert.equal(text("deplexoRam"), "Unavailable");
});
test("dashboard wiring: manual refresh forces a provider sync and legacy heuristics are gone", async () => {
  const app = createApp(src, { secret: SECRET, mediaSecret: "m".repeat(32), publicUrl: "" });
  const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const page = await fetch(`http://127.0.0.1:${srv.address().port}/${SECRET}/manage`).then((r) => r.text());
  srv.close();
  assert.ok(page.includes('"stats?refresh=1"') && page.includes('$("#refresh").onclick=()=>{forceTel=true;refresh()}'));
  for (const gone of ["accountBandwidthBytes", "metricEntry", "renderDeplexoAccount", "function renderBandwidth(", "100 GB / month", "process since restart"]) assert.ok(!page.includes(gone), "legacy code still present: " + gone);
  const renderer = page.slice(page.indexOf("function tsAgo(iso)"), page.indexOf("function renderStats(j)"));
  assert.ok(!/bytesServed|bytesOut|j\.delivery|\.audio\.(render|deplexo|total)Bytes/.test(renderer), "provider renderer must not read local audio byte counters");
  for (const id of ["renderBandwidthStatus", "deplexoBandwidthStatus", "activeStreams", "resourceStatus"]) assert.ok(page.includes(`id="${id}"`), id);
});