import test from "node:test";
import assert from "node:assert/strict";
import { CACHE_UI } from "../src/cache-ui.js";

test("cache tab has an on/off switch with an explanatory info popover", () => {
  const html = CACHE_UI.sectionHtml;
  assert.match(html, /id="cmToggle"/);
  const info = /id="cmHelp"[^>]*data-info-html="([^"]+)"[^>]*>/.exec(html);
  assert.ok(info, "rich info button sits next to the switch");
  const help = info[1].replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&amp;/g,"&");
  for (const phrase of ["Hot RAM, then Warm RAM", "SQLite index", "Cold song", "roughly the same time", "17.4%", "24.8%", "0.02 ms", "2.25 ms", "0.14%", "26%", "songs, the SQLite index, backups and snapshots are not deleted"]) assert.ok(help.includes(phrase), phrase);
  assert.match(html, /id="cmRefresh"/);
  assert.doesNotMatch(help, /200,000-song test library|Delivery time/);
});

test("switch posts only the enabled flag, confirms before turning off, and respects the environment lock", () => {
  const js = CACHE_UI.js;
  assert.match(js, /jpost\("cache\/settings",\{enabled:turnOn\}\)/);
  assert.match(js, /window\.confirm\("Turn the cache manager off\?/);
  assert.match(js, /lockedByEnvironment/);
});
