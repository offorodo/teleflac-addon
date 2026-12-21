import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { LAYOUT_UI, TAB_GROUPS, arrangeManager } from "../src/layout-ui.js";

const secret = "s3cr3t-s3cr3t-s3cr3t";
const source = { ready: true, size: 0, search: async () => [], get: async () => null, listChannels: () => [], peerRef: () => ({ id: "1" }), indexAll: async () => {} };

const live = new Set();
after(() => { for (const s of live) { s.closeAllConnections?.(); s.close(); } });
async function page() {
  const app = createApp(source, { secret, mediaSecret: "m".repeat(32), publicUrl: "", delivery: null });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  live.add(server);
  return fetch(`http://127.0.0.1:${server.address().port}/${secret}/manage`).then((r) => r.text());
}
const navOf = (html) => /<nav class="tabs">([\s\S]*?)<\/nav>/.exec(html)[1];
const tabIds = (html) => [...navOf(html).matchAll(/data-tab="([a-z]+)"/g)].map((m) => m[1]);

test("every dashboard tab is still present exactly once, in README order, and Usage settings stays out of the nav", async () => {
  const html = await page();
  assert.deepEqual(tabIds(html), ["overview", "sources", "library", "cachemgr", "temporary", "backup", "activity", "deployments"]);
  assert.deepEqual(tabIds(html), TAB_GROUPS.flat());
  for (const id of tabIds(html)) {
    assert.equal(html.split(`<section id="${id}" class="view`).length, 2, `section for tab ${id} exists once`);
  }
  assert.ok(!navOf(html).includes('data-tab="settings"'), "Usage settings stays out of the navigation");
});

test("the tab bar sits directly under the header, before the hero, with one active tab and a divider before each group", async () => {
  const html = await page();
  const header = html.indexOf("</header>"), nav = html.indexOf('<nav class="tabs">'), hero = html.indexOf('<section class="hero');
  assert.ok(header > 0 && header < nav && nav < hero, "header, then tabs, then hero");
  assert.equal(html.split('<nav class="tabs">').length, 2, "one tab bar");
  assert.equal((navOf(html).match(/class="tab active"/g) || []).length, 1);
  assert.ok(navOf(html).includes('class="tab active" data-tab="overview"'));
  const starts = [...navOf(html).matchAll(/class="tab gs" data-tab="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(starts, ["sources", "cachemgr", "activity"], "dividers start the library, system and monitoring groups");
});

test("the hero keeps its live streams panel and its scan and export actions", async () => {
  const html = await page();
  const hero = html.slice(html.indexOf('<section class="hero'), html.indexOf("</section>", html.indexOf('<section class="hero')));
  for (const needle of ['id="currentTracks"', 'id="scanNow"', 'id="export"', "Scan for new songs", "Export report"]) assert.ok(hero.includes(needle), needle);
});

test("the indexing capacity card is still there once, now after the source list and add form instead of before them", async () => {
  const html = await page();
  assert.equal(html.split('id="capDetails"').length, 2);
  const sources = html.slice(html.indexOf('<section id="sources"'), html.indexOf('<section id="library"'));
  const at = (needle) => { const i = sources.indexOf(needle); assert.ok(i >= 0, `Sources tab is missing ${needle}`); return i; };
  const order = [at('id="channels"'), at('id="add"'), at('id="capDetails"'), at("Removing a source deletes")];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.match(sources.slice(at('id="capDetails"'), at('id="capDetails"') + 200), /\sopen[\s>]/, "capacity card keeps its open state");
});

test("the cache help button no longer renders a stray character", async () => {
  const html = await page();
  assert.ok(html.includes('id="cmHelp"'));
  assert.ok(!html.includes('">>i</button>'));
});

test("layout css and js stay safe to splice into the page and the page loads them last", async () => {
  assert.ok(!/[\\`]|\$\{/.test(LAYOUT_UI.css + LAYOUT_UI.js));
  const html = await page();
  assert.ok(html.indexOf(LAYOUT_UI.css) > html.indexOf("#cachemgr,#cacheOverview"), "layout css comes after the cache manager css");
  assert.ok(html.includes(LAYOUT_UI.js));
});

test("arrangeManager keeps unlisted tabs, never drops one, and fails loudly on unexpected markup", () => {
  const wrap = (inner) => `<header>x</header><nav class="tabs">${inner}</nav><section class="hero"></section>`;
  const btn = (id, extra = "") => `<button class="tab${extra}" data-tab="${id}">${id}</button>`;
  const out = arrangeManager(wrap(btn("deployments") + btn("future") + btn("overview", " active") + btn("sources")));
  assert.deepEqual([...out.matchAll(/data-tab="([a-z]+)"/g)].map((m) => m[1]), ["overview", "sources", "deployments", "future"]);
  assert.ok(out.indexOf("<nav") < out.indexOf('<section class="hero"'));
  assert.equal(out.split("<nav").length, 2);
  assert.throws(() => arrangeManager("<header></header>"), /navigation not found/);
  assert.throws(() => arrangeManager(wrap(btn("overview") + btn("overview"))), /listed twice/);
  assert.throws(() => arrangeManager(wrap(btn("overview") + "<a href=\"#\">extra</a>")), /other than tab buttons/);
  assert.throws(() => arrangeManager(wrap(btn("overview")).replace("</header>", "")), /header not found/);
});
