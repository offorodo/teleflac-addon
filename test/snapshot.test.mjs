import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TelegramSource } from "../src/telegram.js";

const TAG = "teleflac-index-v1";

function makeSource() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflac-snapshot-test-"));
  const source = new TelegramSource({ channels: [], dataDir });
  fs.writeFileSync(source.cacheFile, '{"records":[]}');
  return { source, dataDir };
}

function snapshot(id, caption = `${TAG} previous snapshot`) {
  return { id, message: caption, media: { document: { size: 10 } } };
}

test("findSnapshots paginates through every matching snapshot-channel page", async () => {
  const { source, dataDir } = makeSource();
  try {
    const all = Array.from({ length: 205 }, (_, i) => snapshot(205 - i));
    const offsets = [];
    source.client = {
      async getMessages(_peer, options) {
        offsets.push(options.offsetId || 0);
        const older = all.filter((message) => !options.offsetId || message.id < options.offsetId);
        return older.slice(0, options.limit);
      },
    };

    const found = await source.findSnapshots({ strict: true });
    assert.equal(found.length, 205);
    assert.equal(found[0].id, 205);
    assert.equal(found.at(-1).id, 1);
    assert.deepEqual(offsets, [0, 106, 6]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("main-index export uses the configured shared snapshot destination", async () => {
  const { source, dataDir } = makeSource();
  try {
    const peers = [];
    source.snapshotPeer = { id: 987, title: "TeleFLAC snapshots" };
    source.client = {
      async sendFile(peer, options) {
        peers.push(peer);
        return snapshot(1000, options.caption);
      },
      async getMessages(peer, options) {
        peers.push(peer);
        return [snapshot(1000, options.search ? `${TAG} 0 songs 2026-12-18T00:00:00.000Z` : "")];
      },
      async deleteMessages(peer) { peers.push(peer); },
    };
    await source.uploadSnapshot();
    assert.ok(peers.length > 0);
    assert.ok(peers.every((peer) => peer === source.snapshotPeer), "upload, verification search and cleanup all use the configured destination");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("export keeps the new snapshot and deletes every older snapshot in safe batches", async () => {
  const { source, dataDir } = makeSource();
  try {
    const oldSnapshots = Array.from({ length: 205 }, (_, i) => snapshot(205 - i));
    const removed = [];
    const batches = [];
    let all = [];
    source.client = {
      async sendFile(_peer, options) {
        const created = snapshot(1000, options.caption);
        all = [created, ...oldSnapshots].sort((a, b) => b.id - a.id);
        return created;
      },
      async getMessages(_peer, options) {
        const page = all.filter((message) => !options.offsetId || message.id < options.offsetId);
        return page.slice(0, options.limit);
      },
      async deleteMessages(_peer, ids, options) {
        assert.deepEqual(options, { revoke: true });
        batches.push(ids);
        removed.push(...ids);
      },
    };

    await source.uploadSnapshot();

    assert.equal(source.snapshotSaved, true);
    assert.equal(removed.length, 205);
    assert.equal(removed.includes(1000), false);
    assert.equal(new Set(removed).size, 205);
    assert.deepEqual(batches.map((batch) => batch.length), [100, 100, 5]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("export identifies the new file by its exact caption when sendFile omits the message ID", async () => {
  const { source, dataDir } = makeSource();
  try {
    const old = [snapshot(10), snapshot(9)];
    let all = [];
    const removed = [];
    source.client = {
      async sendFile(_peer, options) {
        all = [snapshot(11, options.caption), ...old];
        return { message: options.caption, media: { document: {} } };
      },
      async getMessages(_peer, options) {
        return all.filter((message) => !options.offsetId || message.id < options.offsetId).slice(0, options.limit);
      },
      async deleteMessages(_peer, ids) { removed.push(...ids); },
    };

    await source.uploadSnapshot();
    assert.deepEqual(removed.sort((a, b) => a - b), [9, 10]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("export preserves old snapshots and fails closed when Telegram search fails", async () => {
  const { source, dataDir } = makeSource();
  try {
    const removed = [];
    source.client = {
      async sendFile(_peer, options) {
        return snapshot(100, options.caption);
      },
      async getMessages() { throw new Error("Telegram search unavailable"); },
      async deleteMessages(_peer, ids) { removed.push(...ids); },
    };

    await assert.rejects(source.uploadSnapshot(), /Telegram search unavailable/);
    assert.deepEqual(removed, []);
    assert.equal(fs.existsSync(source.cacheFile + ".gz"), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
