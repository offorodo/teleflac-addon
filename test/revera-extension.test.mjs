import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const manifest = JSON.parse(await readFile(new URL("../revera-extension/manifest.json", import.meta.url), "utf8"));
const source = await readFile(new URL("../revera-extension/main.js", import.meta.url), "utf8");

function boot({ setting = "https://teleflac-new.onrender.com/temporary/token/manifest.json", tracks = [], stream = null } = {}) {
  const hooks = {};
  const requests = [];
  const mock = {
    settings: { get: (key) => key === "manifest_url" ? setting : undefined },
    query: (values) => new URLSearchParams(values).toString(),
    log: () => {},
    http: { get(url) {
      requests.push(url);
      if (url.endsWith("/manifest.json")) return { ok: true, status: 200, json: () => ({ id: "guest" }) };
      if (url.includes("/search?")) return { ok: true, status: 200, json: () => ({ tracks }) };
      if (url.includes("/stream/")) return { ok: Boolean(stream), status: stream ? 200 : 404, json: () => stream };
      return { ok: false, status: 404, json: () => ({}) };
    } }
  };
  vm.runInNewContext(source, { myspoti: mock, encodeURIComponent, String, Number, Array, Math, Date });
  mock.provide = (name, fn) => { hooks[name] = fn; };
  // The extension registers through myspoti.provide during evaluation; use a second boot with registration available.
  return { hooks, requests, mock };
}

function createHarness(options) {
  const hooks = {};
  const requests = [];
  const mock = {
    settings: { get: (key) => key === "manifest_url" ? options.setting : undefined },
    query: (values) => new URLSearchParams(values).toString(),
    log: () => {},
    provide: (name, fn) => { hooks[name] = fn; },
    http: { get(url) {
      requests.push(url);
      if (url.endsWith("/manifest.json")) return { ok: true, status: 200, json: () => ({ id: "guest" }) };
      if (url.includes("/search?")) return { ok: true, status: 200, json: () => ({ tracks: options.tracks || [] }) };
      if (url.includes("/stream/")) return { ok: Boolean(options.stream), status: options.stream ? 200 : 404, json: () => options.stream };
      return { ok: false, status: 404, json: () => ({}) };
    } }
  };
  vm.runInNewContext(source, { myspoti: mock, encodeURIComponent, String, Number, Array, Math, Date });
  return { hooks, requests };
}

test("Revera package declares playback, download, network and settings actions", () => {
  assert.equal(manifest.id, "app.teleflac.revera");
  const actions = manifest.actions.map((x) => x.name);
  for (const name of ["audio.source", "download.source", "network", "settings.page"]) assert.ok(actions.includes(name));
  assert.deepEqual(manifest.actions.find((x) => x.name === "network").hosts, ["teleflac-new.onrender.com"]);
});

test("audio-source matches title, artist and duration then returns TeleFLAC stream URL", () => {
  const h = createHarness({
    setting: "https://teleflac-new.onrender.com/temporary/token/manifest.json",
    tracks: [{ id: "42_9", title: "Midnight Signal", artist: "Example Artist", duration: 200, format: "flac" }],
    stream: { url: "https://delivery.example/a/token", format: "flac", codec: "flac", mimeType: "audio/flac", durationMs: 200000, sizeHint: 600000, expiresInMs: 600000, bitDepth: 16, sampleRate: 44100, quality: "Lossless FLAC" }
  });
  const answer = h.hooks["audio-source"]({ title: "Midnight Signal", artist: "Example Artist", durationMs: 200000 });
  assert.equal(answer.url, "https://delivery.example/a/token");
  assert.equal(answer.codec, "flac");
  assert.equal(answer.durationMs, 200000);
  assert.ok(h.requests.some((x) => x.includes("/search?")));
  assert.ok(h.requests.some((x) => x.endsWith("/stream/42_9")));
});

test("audio-source refuses a different title or mismatched duration", () => {
  const h = createHarness({
    setting: "https://teleflac-new.onrender.com/temporary/token/manifest.json",
    tracks: [{ id: "42_9", title: "Midnight Signal Live", artist: "Example Artist", duration: 240 }],
    stream: { url: "https://delivery.example/a/token", format: "flac" }
  });
  assert.equal(h.hooks["audio-source"]({ title: "Midnight Signal", artist: "Example Artist", durationMs: 200000 }), null);
});

test("download-source returns supported lossless file metadata", () => {
  const h = createHarness({
    setting: "https://teleflac-new.onrender.com/temporary/token/manifest.json",
    tracks: [{ id: "42_9", title: "Midnight Signal", artist: "Example Artist", duration: 200 }],
    stream: { url: "https://delivery.example/a/token", format: "flac", sizeHint: 600000, bitDepth: 24, sampleRate: 96000 }
  });
  const answer = h.hooks["download-source"]({ title: "Midnight Signal", artist: "Example Artist", durationMs: 200000, quality: "hi-res" });
  assert.equal(answer[0].url, "https://delivery.example/a/token");
  assert.equal(answer[0].format, "flac");
  assert.equal(answer[0].sizeHint, 600000);
});

test("status asks the configured temporary manifest URL", () => {
  const h = createHarness({ setting: "https://teleflac-new.onrender.com/temporary/token/manifest.json", tracks: [] });
  assert.deepEqual(h.hooks.status(), { live: true });
});

test("missing URL safely disables playback and download lookup", () => {
  const h = createHarness({ setting: "", tracks: [] });
  assert.equal(h.hooks["audio-source"]({ title: "Midnight Signal" }), null);
  assert.equal(h.hooks["download-source"]({ title: "Midnight Signal" }), null);
  assert.equal(h.hooks.status().live, false);
});
