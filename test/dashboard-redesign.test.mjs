import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { TempAddonStore } from "../src/temp-addons.js";
import { BACKUP_UI } from "../src/backup/ui.js";
import { makeService, addMain, mainRec, drain, ARCHIVE, T0 } from "./helpers/backup-fakes.mjs";

const secret = "s3cr3t-s3cr3t-s3cr3t";
const GB = 1024 ** 3;
const source = { ready: true, size: 0, search: async () => [], get: async () => null, listChannels: () => [], peerRef: () => ({ id: "1" }), indexAll: async () => {} };

const live = new Set();
after(() => { for (const s of live) { s.closeAllConnections?.(); s.close(); } });
async function boot({ store, service } = {}) {
  const clock = { t: T0 };
  const temp = store || new TempAddonStore({ now: () => clock.t, mode: "estimated", deviceSalt: "salt", saveDebounceMs: 3600_000 });
  if (!store) await temp.init();
  const app = createApp(source, { secret, mediaSecret: "m".repeat(32), publicUrl: "", delivery: null, temp: { store: temp } });
  if (service) app.locals.backup = service;
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  live.add(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, temp, clock, get: (p) => fetch(`${base}/${secret}/admin/${p}`), page: () => fetch(`${base}/${secret}/manage`).then((r) => r.text()) };
}

// ---------------------------------------------------------------------------------------------------------------
// Overview layout
// ---------------------------------------------------------------------------------------------------------------
test("Overview follows the agreed order and carries both new summary cards", async () => {
  const h = await boot();
  const html = await h.page();
  const ov = html.slice(html.indexOf('<section id="overview"'), html.indexOf('<section id="library"'));
  const at = (needle) => { const i = ov.indexOf(needle); assert.ok(i >= 0, `Overview is missing ${needle}`); return i; };
  const order = [at('id="songs"'), at('id="librarySize"'), at('id="sourceCount"'), at('id="played"'), at('aria-label="Monthly bandwidth used"'), at('id="scanBar"'), at('id="backupOverview"'), at('id="tmpOverview"'), at('id="cacheOverview"'), at('id="ovHealthCard"'), at('id="recent"')];
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "the four fixed KPI cards remain first, followed by the unchanged bandwidth card, indexing, backup, temporary addons, cache manager, service health and recent activity");
  for (const id of ["tmpOvActive", "tmpOvTotal", "tmpOvExpired", "tmpOvRevoked", "tmpOvBytes", "tmpOvMonth", "tmpOvLatest", "tmpOvNext", "tmpOvStatus"]) assert.ok(ov.includes(`id="${id}"`), `temporary addons card shows ${id}`);
  for (const id of ["bkOverviewStatus", "bkOverviewVerified", "bkOverviewCount", "bkOverviewMissing", "bkOverviewWaiting", "bkOverviewFailed", "bkOverviewScanPct", "bkOverviewLast", "bkOverviewSnapshot", "bkOverviewRecovery"]) assert.ok(ov.includes(`id="${id}"`), `backup card shows ${id}`);
  assert.ok(ov.includes('data-goto="temporary"') && /Manage Temporary Addons/.test(ov), "temporary addons card links to its tab");
  assert.ok(ov.includes('data-goto="backup"') && /Open Backup &amp; Recovery/.test(ov), "backup card links to its tab");
  assert.match(ov, /counts as two variants/, "variants are never presented as unique songs");
});

// ---------------------------------------------------------------------------------------------------------------
// Backup & recovery: order, nothing removed, dangerous action separated
// ---------------------------------------------------------------------------------------------------------------
test("Backup & recovery tab has the seven sections in order and keeps every control", async () => {
  const h = await boot();
  const html = await h.page();
  const tab = html.slice(html.indexOf('<section id="backup"'), html.indexOf("</section>", html.indexOf('<section id="backup"')));
  const heads = ["1 · Backup health", "2 · Backup progress", "3 · Main backup controls", "4 · Snapshots &amp; recovery", "5 · Automatic backup settings", "6 · Backup activity", "7 · Advanced diagnostics"].map((t) => { const i = tab.indexOf(t); assert.ok(i >= 0, `missing section ${t}`); return i; });
  assert.deepEqual(heads, [...heads].sort((a, b) => a - b));
  // every control and diagnostic that existed before the redesign
  for (const id of ["bkArchive", "bkSnapChan", "bkTz", "bkStart", "bkEnd", "bkSave", "bkScan", "bkCompare", "bkPause", "bkResume", "bkRetry", "bkSnap", "bkRestore", "bkReset", "bkRefresh", "bkLevel", "bkEvents", "bkFailed", "bkProgress", "bkEtaGrid", "bkEtaNote", "bkSnapGrid", "bkArchiveGrid", "bkReconGrid", "bkActGrid", "bkCurrent", "bkBanner"]) assert.ok(tab.includes(`id="${id}"`), `lost ${id}`);
  // technical detail and the dangerous action live in the collapsed Advanced section, apart from everyday controls
  const adv = tab.slice(tab.indexOf('id="bkAdvanced"'));
  for (const id of ["bkReset", "bkFailed", "bkReconGrid", "bkActGrid", "bkFloodGrid", "bkTech", "bkErrors"]) assert.ok(adv.includes(`id="${id}"`), `${id} belongs in Advanced diagnostics`);
  const daily = tab.slice(0, tab.indexOf('id="bkAdvanced"'));
  assert.ok(!daily.includes('id="bkReset"'), "Reset is not among the everyday controls");
  assert.ok(!/<details[^>]*id="bkAdvanced"[^>]*\sopen/.test(tab), "Advanced diagnostics start collapsed");
  assert.ok(tab.includes("Final verification — checking that all expected music is safely backed up.") || BACKUP_UI.js.includes("Final verification — checking that all expected music is safely backed up."));
  assert.ok(BACKUP_UI.js.includes("main library against the archive and identifies anything still missing or incomplete"), "tooltip explains reconciliation");
  for (const label of ["Scan archive", "Find missing music", "Pause backup", "Resume backup", "Retry failed transfers", "Create both snapshots now", "Restore from snapshot…"]) assert.ok(tab.includes(label), `label ${label}`);
  assert.ok(tab.includes("Asia/Kathmandu") && tab.includes("00:00") && tab.includes("06:00"), "default timezone and schedule are shown");
});

test("destructive actions keep their confirmations in the page script", () => {
  const js = BACKUP_UI.js;
  assert.match(js, /\$\("#bkRestore"\)\.onclick=function\(\)\{if\(!window\.confirm\("Restore the backup index[^"]*REPLACES[^"]*"\)\)return;act\("restore",\{confirm:"RESTORE"\}/);
  assert.match(js, /\$\("#bkReset"\)\.onclick=function\(\)\{if\(!window\.confirm\("Reset the backup index[^"]*"\)\)return;act\("reset",\{confirm:"RESET"\}/);
  assert.match(js, /Change the archive channel\?/, "changing the archive channel still asks first");
  assert.ok(!/innerHTML/.test(js), "no innerHTML in the backup script");
  assert.ok(!/[\\`]|\$\{/.test(js + BACKUP_UI.sectionHtml + BACKUP_UI.overviewHtml), "markup stays safe to splice into the page");
});

// ---------------------------------------------------------------------------------------------------------------
// Temporary addons: real values only
// ---------------------------------------------------------------------------------------------------------------
test("temporary addon summary reports real expiry, newest addon and never invents a monthly figure", async () => {
  const h = await boot();
  const mk = (name, ms, over = {}) => h.temp.create({ name, expiresAt: h.clock.t + ms, bandwidthBytes: GB, deviceLimit: 0, ...over });
  mk("Old", 3 * 86400_000); h.clock.t += 1000;
  const mid = mk("Soon", 2 * 3600_000); h.clock.t += 1000;
  mk("Latest", 9 * 86400_000);
  const killed = mk("Killed", 86400_000); h.temp.terminate(killed.addon.id);
  const s = h.temp.summary();
  assert.equal(s.total, 4);
  assert.equal(s.active + s.expired + s.exhausted + s.terminated, s.total, "every addon is counted exactly once");
  assert.equal(s.terminated, 1);
  assert.equal(s.nearestExpiryAt, mid.addon.expiresAt, "nearest expiry is the soonest ACTIVE addon (not a revoked one)");
  assert.equal(s.latestName, "Latest");
  assert.equal(s.monthBytesUsed, null, "no monthly counter exists, so none is reported");
  h.clock.t += 4 * 86400_000; // two addons expire
  const later = h.temp.summary();
  assert.equal(later.expired, 2);
  assert.equal(later.nearestExpiryAt, h.temp.get(h.temp.list().find((a) => a.name === "Latest").id).expiresAt);
});

test("summary endpoint is read-only, guarded by the secret and exposes no tokens", async () => {
  const h = await boot();
  const made = h.temp.create({ name: "Guest", expiresAt: h.clock.t + 86400_000, bandwidthBytes: GB, deviceLimit: 0 });
  const ok = await h.get("temporary/summary");
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.equal(j.ready, true);
  assert.equal(j.summary.total, 1);
  assert.ok(!JSON.stringify(j).includes(made.token) && !/tokenHash|manifestUrl/.test(JSON.stringify(j)));
  const denied = await fetch(`${h.base}/wrong-secret-wrong/admin/temporary/summary`);
  assert.ok(denied.status >= 400, "wrong secret is refused");
  const after = h.temp.summary();
  assert.equal(after.total, 1, "reading the summary changes nothing");
  assert.equal(h.temp.get(made.addon.id).bytesUsed, 0);
  // the :id route still works and is not shadowed by "summary"
  assert.equal((await h.get(`temporary/${made.addon.id}`)).status, 200);
  assert.equal((await h.get("temporary/ta_missing")).status, 404);
});

// ---------------------------------------------------------------------------------------------------------------
// Backup status: real values, and opening the dashboard never starts work
// ---------------------------------------------------------------------------------------------------------------
test("backup status reports the last successful backup from a stored pointer and exposes snapshot history", async () => {
  const c = makeService();
  addMain(c, [mainRec(1), mainRec(2)]);
  assert.equal(c.svc.status().lastBackupAt, null, "nothing copied yet");
  c.svc.startScan();
  await drain(c.svc);
  const s = c.svc.status();
  assert.ok(s.activity.transferred >= 1, "something was transferred");
  assert.ok(s.lastBackupAt && s.lastBackupAt >= T0, "last backup time is real");
  assert.equal(s.lastBackupAt, c.svc.db.kvGet("last_backup_at"), "served from the stored pointer, not a queue scan");
  assert.ok(Array.isArray(s.snapshots.history));
  await c.svc.snapshotNow();
  const after = c.svc.status();
  assert.ok(after.snapshots.history.length >= 1 && after.snapshots.history[0].status === "verified");
  assert.equal(after.snapshots.retained, after.snapshots.history.filter((x) => x.status === "verified").length);
  // the four categories are separate figures, never summed into each other
  const t = after.activity;
  assert.equal(t.transferred, t.verified);
  assert.ok(!("total" in t));
});

test("an old database without the pointer is looked up once, then cached", async () => {
  const c = makeService();
  addMain(c, [mainRec(1)]);
  c.svc.startScan();
  await drain(c.svc);
  const real = c.svc.db.kvGet("last_backup_at");
  assert.ok(real);
  c.svc.db.kvSet("last_backup_at", null); // simulate a database written before this field existed
  assert.equal(c.svc.status().lastBackupAt, real, "recovered from the completed job");
  assert.equal(c.svc.db.kvGet("last_backup_at"), real, "and stored so later calls do not scan");
});

test("loading the dashboard and polling status never starts a scan, comparison, snapshot or transfer", async () => {
  const c = makeService();
  addMain(c, [mainRec(1), mainRec(2), mainRec(3)]);
  const calls = [];
  for (const m of ["startScan", "startComparison", "snapshotNow", "restore", "resetArchiveIndex", "retryFailed", "setPaused", "configure"]) {
    const orig = c.svc[m].bind(c.svc);
    c.svc[m] = (...a) => { calls.push(m); return orig(...a); };
  }
  const wantBefore = JSON.stringify(c.svc.db.kvGet("want", null));
  const h = await boot({ service: c.svc });
  const tg = c.transport.calls;
  const before = { fetch: tg.fetchBatch.length, get: tg.getMessages, copy: tg.copy, snaps: c.transport.s("-100888").size };
  await h.page();
  for (let i = 0; i < 5; i++) { await h.get("backup/status"); await h.get("temporary/summary"); await h.get("backup/activity?limit=20"); }
  assert.deepEqual(calls, [], "dashboard reads call no action method");
  assert.deepEqual({ fetch: tg.fetchBatch.length, get: tg.getMessages, copy: tg.copy, snaps: c.transport.s("-100888").size }, before, "no Telegram traffic and no snapshot created");
  assert.equal(JSON.stringify(c.svc.db.kvGet("want", null)), wantBefore, "no background job was requested");
  assert.equal(c.svc.status().activity.counts.total, 0, "nothing was queued by looking");
});
