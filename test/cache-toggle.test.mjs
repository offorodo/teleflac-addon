import test from "node:test";
import assert from "node:assert/strict";
import { CACHE_UI } from "../src/cache-ui.js";

test("cache tab has an on/off switch with an explanatory info popover", () => {
  const html = CACHE_UI.sectionHtml;
  assert.match(html, /id="cmToggle"/);
  const info = /class="info"[^>]*data-info="([^"]+)"[^>]*>i<\/button><button id="cmRefresh"/.exec(html);
  assert.ok(info, "info button sits next to the switch");
  for (const word of ["ON:", "OFF:", "ms", "Delivery time"]) assert.ok(info[1].includes(word), word);
  assert.doesNotMatch(info[1], /[<>"]/);
});

test("switch posts only the enabled flag, confirms before turning off, and respects the environment lock", () => {
  const js = CACHE_UI.js;
  assert.match(js, /jpost\("cache\/settings",\{enabled:turnOn\}\)/);
  assert.match(js, /window\.confirm\("Turn the cache manager off\?/);
  assert.match(js, /lockedByEnvironment/);
});
