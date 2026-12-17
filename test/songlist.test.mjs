// The dashboard's song list is updated incrementally from the source's change journal. After any mix of
// additions, replacements and removals it must equal a list built from scratch.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { TelegramSource } from "../src/telegram.js";

const SECRET = "songlist-test-secret-123";
const rec = (peer, i, o = {}) => ({ id: `${peer}_${i}`, peerId: String(peer), msgId: i, date: 1e9 + i * 3, title: `Title ${String(i).padStart(5, "0")}`, artist: `Artist ${i % 11}`, duration: 100 + i, fileName: `${i}.flac`, mime: "audio/flac", size: 1000 + i, hay: `title ${i}`, ...o });

for (const store of ["sqlite", "memory"]) {
  test(`${store}: incremental song list equals a full rebuild`, async () => {
    process.env.INDEX_STORE = store;
    const log = console.log; console.log = () => {};
    const source = new TelegramSource({ apiId: 1, apiHash: "x", session: "", channels: [], dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "teleflac-sl-")) });
    source.ready = true;
    for (let i = 0; i < 400; i++) source.addRecord(rec(1 + (i % 2), i));
    const serve = async (src) => { const app = createApp(src, { secret: SECRET, mediaSecret: "m".repeat(32), publicUrl: "" }); const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); }); return { srv, get: (q) => fetch(`http://127.0.0.1:${srv.address().port}/${SECRET}/admin/songs?${q}`).then((r) => r.json()) }; };
    const A = await serve(source);
    try {
      const queries = ["sort=title&limit=100&page=1", "sort=title&limit=100&page=4", "sort=newest&limit=100&page=1", "sort=size&limit=100&page=2", "q=title&limit=100&page=1"];
      await A.get("sort=title&limit=50"); // builds the cache
      source.addRecord(rec(1, 5000)); // new song
      assert.equal((await A.get("q=Title 05000")).total, 1, "a new song shows up on the very next request");
      source.addRecord(rec(2, 10, { title: "Renamed in place", size: 777 })); // existing id replaced
      for (let i = 20; i < 60; i += 4) source.removeRecord(`${1 + (i % 2)}_${i}`); // removals
      source.addRecord(rec(2, 5001)); source.addRecord(rec(1, 5002));
      source.addRecord(rec(1, 7000, { title: "Title 00020", artist: "Artist 9", duration: 120, size: 99999999 })); // may replace a duplicate
      const got = []; for (const q of queries) got.push(await A.get(q));
      const B = await serve(source); // fresh app: builds its list from scratch
      try {
        for (let k = 0; k < queries.length; k++) assert.deepEqual(got[k], await B.get(queries[k]), queries[k]);
        assert.equal((await B.get("q=Renamed")).total, 1);
        assert.equal((await B.get("limit=1")).total, source.size);
      } finally { B.srv.close(); }
    } finally { A.srv.close(); console.log = log; }
  });
}

test("more than 2000 unseen changes fall back to a full rebuild", () => {
  process.env.INDEX_STORE = "memory";
  const log = console.log; console.log = () => {};
  const s = new TelegramSource({ apiId: 1, apiHash: "x", session: "", channels: [], dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "teleflac-sl-")) });
  for (let i = 0; i < 2100; i++) s.addRecord(rec(1, i, { title: `T${i}`, duration: 0 }));
  console.log = log;
  assert.equal(s.takeChanges(), null);
  s.addRecord(rec(1, 99999)); assert.deepEqual(s.takeChanges(), ["1_99999"]); assert.deepEqual(s.takeChanges(), []);
});