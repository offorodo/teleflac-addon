import test from "node:test";
import assert from "node:assert/strict";
import { createDeplexoRuntimeLogPoller } from "../src/deplexo-logs.js";

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

test("reads Deplexo runtime logs and advances the opaque nextSince cursor", async () => {
  let now = 100_000;
  const calls = [];
  const poller = createDeplexoRuntimeLogPoller({
    token: "test-token",
    appId: "app/id",
    now: () => now,
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return calls.length === 1
        ? response({ lines: ["started"], nextSince: "opaque cursor/+==" })
        : response({ lines: ["connected"], nextSince: "cursor-2" });
    },
  });

  const first = await poller.poll();
  assert.deepEqual(first.lines, ["started"]);
  assert.equal(poller.cursor, "opaque cursor/+==");
  assert.match(calls[0].url, /apps\/app%2Fid\/logs\/runtime\?limit=100$/);
  assert.equal(calls[0].options.headers.Authorization, "Bearer test-token");

  now += 15_001;
  const second = await poller.poll();
  assert.deepEqual(second.lines, ["connected"]);
  assert.match(calls[1].url, /since=opaque\+cursor%2F%2B%3D%3D/);
  assert.equal(poller.cursor, "cursor-2");
});

test("first poll runs at any clock value, then repeated polls are throttled", async () => {
  let now = 10_000;
  let calls = 0;
  const poller = createDeplexoRuntimeLogPoller({
    token: "t", appId: "a", now: () => now,
    fetchImpl: async () => { calls++; return response({ lines: [], nextSince: "c" }); },
  });
  await poller.poll();
  const throttled = await poller.poll();
  assert.equal(throttled.skipped, true);
  assert.equal(calls, 1);
});

test("concurrent polls share one in-flight request", async () => {
  let calls = 0;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const poller = createDeplexoRuntimeLogPoller({
    token: "t", appId: "a",
    fetchImpl: async () => { calls++; await pending; return response({ lines: ["ok"] }); },
  });
  const first = poller.poll();
  const second = poller.poll();
  assert.equal(calls, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a.lines, ["ok"]);
  assert.deepEqual(b.lines, ["ok"]);
});

test("returns a safe unavailable result when Deplexo rejects the credential", async () => {
  const poller = createDeplexoRuntimeLogPoller({
    token: "t", appId: "a",
    fetchImpl: async () => response({}, 403),
  });
  const result = await poller.poll();
  assert.equal(result.available, false);
  assert.equal(result.status, 403);
  assert.match(result.error, /HTTP 403/);
});
