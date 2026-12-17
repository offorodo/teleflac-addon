import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TelegramSource } from "../src/telegram.js";

const record = (peer, id, size = 1000) => ({
  id: peer + "_" + id, peerId: String(peer), msgId: id, date: id,
  title: "Track " + peer + " " + id, artist: "Artist", duration: 180,
  fileName: id + ".flac", mime: "audio/flac", size,
  hay: "track " + peer + " " + id
});
const make = (dir, mode) => {
  process.env.INDEX_STORE = mode;
  return new TelegramSource({ apiId: 1, apiHash: "test", session: "", channels: [], dataDir: dir });
};
const expected = (source) => {
  const out = new Map();
  for (const rec of source.records.values()) {
    const key = String(rec.peerId), value = out.get(key) || { songs: 0, bytes: 0 };
    value.songs++; value.bytes += Number(rec.size) || 0; out.set(key, value);
  }
  assert.deepEqual(Object.fromEntries(source.peerStats), Object.fromEntries(out));
};

for (const mode of ["sqlite", "memory"]) {
  test(mode + " peer statistics survive cache restore and mutations", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflac-peerstats-"));
    const first = make(dir, mode);
    for (let i = 1; i <= 80; i++) first.addRecord(record(i % 3 + 1, i, i * 100));
    expected(first);
    first.saveCache();

    const restored = make(dir, mode);
    for (const peer of ["1", "2", "3"]) restored.peers.set(peer, {});
    await restored.loadCache();
    assert.equal(restored.size, first.size);
    expected(restored);

    restored.addRecord(record(1, 500, 9000));
    restored.addRecord(record(2, 2, 2222));
    restored.removeRecord("3_3");
    expected(restored);
    assert.equal(restored.takeChanges().length > 0, true);
  });
}
