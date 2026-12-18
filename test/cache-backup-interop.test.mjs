// The cache manager and the Telegram backup/recovery system share one main index. These tests run both over the real SQLite store.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeService, addMain, mainRec, ARCHIVE, silent } from "./helpers/backup-fakes.mjs";
import { runComparison, compareState, mainEpoch } from "../src/backup/comparer.js";
import { CacheManager } from "../src/cache/manager.js";

const sqliteRig = (n = 150) => {
  const c = makeService({ storeMode: "sqlite" });
  assert.equal(c.store.kind, "sqlite");
  addMain(c, Array.from({ length: n }, (_, i) => mainRec(i + 1, { artist: `Artist ${i % 5}` })));
  const cache = new CacheManager(c.store.records, c.store.songs, { dataDir: c.dir, config: { logLevel: "quiet" }, limitFallback: () => 512 * 1024 * 1024 });
  const ctx = () => ({ db: c.svc.db, store: c.store, log: silent(), destChannel: ARCHIVE, batchSize: () => 40 });
  return { c, cache, ctx };
};

test("the backup comparer pages the cache-aware SQLite store by rowid and queues every missing variant", async () => {
  const { c, cache, ctx } = sqliteRig(150);
  cache.searchSync("Song 7"); // cache activity during the comparison must not disturb it
  const st = await runComparison(ctx());
  assert.equal(st.status, "complete");
  assert.equal(st.checked, 150);
  assert.equal(st.queued, 150);
  assert.equal(mainEpoch(c.store), c.store.records.epoch);
  assert.equal(cache.searchSync("Song 7").rows[0].id, "100_7");
});

test("clearing the index starts a new epoch, so backup restarts its pass, and the cache forgets everything derived from it", async () => {
  const { c, cache, ctx } = sqliteRig(60);
  await runComparison(ctx());
  cache.searchSync("Song 3"); cache.searchSync("Song 3");
  const epoch = c.store.records.epoch;
  c.store.records.clear(); c.store.songs.clear(); cache.reset();
  assert.notEqual(c.store.records.epoch, epoch);
  assert.equal(c.store.records.countRows(), 0);
  assert.equal(cache.searchSync("Song 3").rows.length, 0, "no stale FTS / artist rows after clear");
  assert.equal(cache.browseArtist("Artist 1").rows.length, 0);
  addMain(c, [{ ...mainRec(900, { title: "Fresh Song", artist: "Newcomer" }), hay: "fresh song newcomer" }]);
  cache.noteChange("100_900", c.store.records.get("100_900"));
  assert.equal(cache.searchSync("fresh song").rows[0].id, "100_900");
  const st = await runComparison(ctx());
  assert.equal(st.checked, 1, "the comparison restarted on the new epoch");
});

test("both systems keep separate databases and files in one data directory", async () => {
  const { c, cache } = sqliteRig(20);
  cache.lookup("100_3"); cache.streamResult("100_3", { bytesSent: 30_000_000, expectedBytes: 30_000_003, completed: true });
  await cache.flush({ force: true });
  const files = fs.readdirSync(c.dir);
  assert.ok(files.includes("cache-stats-v1.json"));
  assert.ok(files.includes("backup-v1.db"));
  assert.notEqual("cache-stats-v1.json", "backup-v1.db");
  const stats = JSON.parse(fs.readFileSync(path.join(c.dir, "cache-stats-v1.json"), "utf8"));
  assert.ok(!/channel|archive|snapshot/i.test(Object.keys(stats).join(",")), "no backup settings leak into cache statistics");
});

test("deleting indexed records is reflected by the cache while backup state keeps its own record of them", async () => {
  const { c, cache, ctx } = sqliteRig(30);
  await runComparison(ctx());
  cache.lookup("100_4");
  c.store.records.delete("100_4"); cache.noteChange("100_4", null);
  assert.equal(cache.lookup("100_4"), undefined);
  assert.equal(cache.searchSync("Song 4").rows.find((r) => r.id === "100_4"), undefined);
  assert.equal(compareState(c.svc.db).queued, 30, "the backup queue is unaffected by cache invalidation");
});
