import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { monitorPlayback } from "../src/backup/boot.js";
import { makeService, addMain, mainRec, ARCHIVE, SNAPS, silent } from "./helpers/backup-fakes.mjs";
import { runArchiveScan } from "../src/backup/scanner.js";
import { runComparison } from "../src/backup/comparer.js";

const secret = "s3cr3t-s3cr3t-s3cr3t";
const source = { ready: true, size: 0, search: async () => [], get: async () => null, listChannels: () => [], peerRef: () => ({ id: "1" }), indexAll: async () => {} };

const live = new Set();
after(() => { for (const s of live) { s.closeAllConnections?.(); s.close(); } }); // a failing assertion must never leave a server open
async function boot(withService = true) {
  const ctx = makeService();
  const app = createApp(source, { secret, mediaSecret: "m".repeat(32), publicUrl: "", delivery: null });
  if (withService) app.locals.backup = ctx.svc;
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  live.add(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, body, method) => fetch(`${base}/${secret}/admin/backup/${path}`, { method: method || (body === undefined ? "GET" : "POST"), headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { ...ctx, call, base, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

test("the Backup & recovery section is in the dashboard and uses only safe DOM calls", async () => {
  const h = await boot();
  const html = await (await fetch(`${h.base}/${secret}/manage`)).text();
  assert.ok(html.includes('data-tab="backup"'));
  assert.ok(html.includes('id="backup" class="view"'));
  for (const id of ["bkArchive", "bkSnapChan", "bkTz", "bkStart", "bkEnd", "bkScan", "bkCompare", "bkPause", "bkResume", "bkRetry", "bkSnap", "bkRestore", "bkReset", "bkProgress", "bkEtaGrid", "bkSnapGrid", "bkEvents"]) assert.ok(html.includes(`id="${id}"`), id);
  const script = html.slice(html.indexOf("var BK={st:null"));
  assert.ok(!/innerHTML/.test(script.slice(0, script.indexOf("})();") + 5)), "no innerHTML in the backup UI script");
  await h.close();
});

test("API requires the admin secret", async () => {
  const h = await boot();
  const r = await fetch(`${h.base}/wrong-secret-wrong/admin/backup/status`);
  assert.ok([403, 404].includes(r.status));
  await h.close();
});

test("status endpoint returns every dashboard section and no secrets", async () => {
  const h = await boot();
  const r = await h.call("status");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const s = await r.json();
  for (const k of ["archive", "reconciliation", "activity", "progress", "eta", "snapshots", "config", "gate", "memory"]) assert.ok(k in s, k);
  for (const k of ["archiveIndexing", "comparison", "transfer", "finalReconciliation"]) assert.ok("percent" in s.progress[k], k);
  for (const k of ["etaMs", "completeAt", "confidence", "recalculatedAt", "transferRateBytesPerSec", "floodWaitMs", "nextWindowAt"]) assert.ok(k in s.eta, k);
  assert.ok(!/session|api_hash|password/i.test(JSON.stringify(s)));
  await h.close();
});

test("backup status remains readable and includes persisted values during Telegram startup", async () => {
  const h = await boot();
  h.svc.initializing = true;
  const r = await h.call("status");
  assert.equal(r.status, 200);
  const s = await r.json();
  assert.equal(s.initializing, true);
  assert.ok(s.archive && s.activity && s.progress && s.snapshots, "persisted backup metrics remain available");
  await h.close();
});

test("503 when no backup service has been constructed", async () => {
  const h = await boot(false);
  assert.equal((await h.call("status")).status, 503);
  await h.close();
});

test("controls: scan, compare, pause/resume, retry, config validation", async () => {
  const h = await boot();
  assert.equal((await h.call("compare", {})).status, 409, "comparison needs a finished scan");
  assert.equal((await h.call("scan", {})).status, 202);
  assert.equal((await h.call("pause", {})).status, 200);
  assert.equal((await (await h.call("status")).json()).config.paused, true);
  assert.equal((await (await h.call("resume", {})).json()).paused, false);
  assert.equal((await (await h.call("retry-failed", {})).json()).retried, 0);
  const bad = await h.call("config", { timezone: "Nope/Nope" });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /timezone/i);
  const ok = await h.call("config", { windowStart: "01:30", windowEnd: "05:15" });
  assert.equal((await ok.json()).config.windowStart, "01:30");
  await h.close();
});

test("destructive actions are refused without confirmation", async () => {
  const h = await boot();
  const noConfirm = await h.call("reset", {});
  assert.equal(noConfirm.status, 409);
  assert.equal((await noConfirm.json()).code, "confirm_required");
  assert.equal((await h.call("restore", {})).status, 409);
  assert.equal((await h.call("restore", { confirm: "yes" })).status, 409);
  assert.equal((await h.call("config", { archiveChannel: "-100999" })).status, 409, "changing a configured archive channel needs confirm");
  assert.equal((await (await h.call("reset", { confirm: "RESET" })).json()).reset, true);
  await h.close();
});

test("activity log endpoint returns readable events without secrets", async () => {
  const h = await boot();
  addMain(h, [mainRec(1), mainRec(2)]);
  await runArchiveScan({ db: h.svc.db, transport: h.transport, log: h.svc.log, channelId: ARCHIVE, batchSize: () => 10 });
  await runComparison({ db: h.svc.db, store: h.store, log: h.svc.log, destChannel: ARCHIVE, batchSize: () => 10 });
  const d = await (await h.call("activity?limit=50")).json();
  const names = d.events.map((e) => e.event);
  assert.ok(names.includes("archive_scan_completed") && names.includes("backup_queued") && names.includes("comparison_completed"));
  assert.ok(d.events.find((e) => e.event === "backup_queued").record.includes("Song"), "identifies the audio record");
  assert.ok(!/session|api_hash/i.test(JSON.stringify(d)));
  await h.close();
});

test("playback monitor: backup yields while a local stream is open and for a few seconds after, without changing the stream", async () => {
  const chunks = [Buffer.from("a"), Buffer.from("b"), Buffer.from("c")];
  const src = { async *stream() { yield* chunks; } };
  const m = monitorPlayback(src);
  assert.equal(m.isBusy(), false);
  const it = src.stream();
  assert.deepEqual((await it.next()).value, chunks[0]);
  assert.equal(m.isBusy(), true, "busy while streaming");
  const rest = []; for await (const c of it) rest.push(c);
  assert.deepEqual(rest, chunks.slice(1), "bytes are unchanged");
  assert.equal(m.active, 0);
  assert.equal(m.isBusy(), true, "short cool-down after playback");
  m.lastEnd = Date.now() - 11_000;
  assert.equal(m.isBusy(), false);
  // a client that disconnects early must not leave the counter stuck
  const early = src.stream(); await early.next(); await early.return();
  assert.equal(m.active, 0);
});
