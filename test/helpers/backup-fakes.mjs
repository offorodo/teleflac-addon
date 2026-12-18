// In-memory Telegram for backup tests. Nothing here touches a real channel or the network.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BackupDb } from "../../src/backup/db.js";
import { BackupService } from "../../src/backup/service.js";
import { BackupLog } from "../../src/backup/logger.js";
import { FloodWait, BackupError } from "../../src/backup/errors.js";
import { createIndexStore } from "../../src/record-store.js";
import { fileSha256 } from "../../src/backup/snapshots.js";

export const ARCHIVE = "-100777", SNAPS = "-100888", SRC = "100";
export const T0 = Date.UTC(2026, 11, 18, 19, 0, 0); // 00:45 in Kathmandu: inside the default window
export const OUTSIDE = Date.UTC(2026, 11, 18, 10, 0, 0); // 15:45 in Kathmandu: outside it

export const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "teleflac-backup-test-"));
export const silent = () => new BackupLog({ print: false });

export function mainRec(i, o = {}) {
  const fmt = o.fmt || "flac";
  return { id: `${o.peerId || SRC}_${i}`, peerId: o.peerId || SRC, msgId: i, date: 0, title: o.title ?? `Song ${i}`, artist: o.artist ?? "Artist",
    duration: o.duration ?? 200, fileName: o.fileName ?? `Song ${i}.${fmt}`, mime: o.mime ?? (fmt === "flac" ? "audio/flac" : "audio/mpeg"),
    size: o.size ?? 30_000_000 + i + (o.sizeBump || 0), hay: `song ${i}` };
}

export class FakeTransport {
  constructor() {
    this.channels = new Map(); this.sources = new Map(); this.snaps = new Map();
    this.sent = []; this.calls = { fetchBatch: [], getMessages: 0, copy: 0, deleted: [] };
    this.copyErrors = []; this.afterCopy = null; this.known = new Map();
    this.protectedPeers = new Set();
  }
  ch(id) { let c = this.channels.get(String(id)); if (!c) { c = { messages: new Map(), next: 1 }; this.channels.set(String(id), c); } return c; }
  // test helpers
  addArchive(id, rec, { caption = "", docId = null, audio = true } = {}) {
    const c = this.ch(id), messageId = c.next++;
    c.messages.set(messageId, { messageId, record: audio ? { ...rec } : null, docId: docId ?? `doc-${messageId}`, caption, audio });
    return messageId;
  }
  addSource(rec) { this.sources.set(`${rec.peerId}:${rec.msgId}`, { rec, exists: true, docId: `d-${rec.id}` }); }
  deleteFromArchive(id, messageId) { this.ch(id).messages.delete(messageId); }
  archiveAudio(id) { return [...this.ch(id).messages.values()].filter((m) => m.audio); }
  // ---- transport interface ----
  async checkChannel(ref) { return { id: String(ref), title: `Channel ${ref}`, canRead: true, canPost: true }; }
  async topMessageId(id) { return Math.max(0, this.ch(id).next - 1); }
  async countAudio(id) { return this.ch(id).messages.size; }
  async fetchBatch(id, { offsetId = 0, limit = 100 }) {
    this.calls.fetchBatch.push(limit);
    const all = [...this.ch(id).messages.values()].filter((m) => !offsetId || m.messageId < offsetId).sort((a, b) => b.messageId - a.messageId).slice(0, limit);
    return { messages: all.filter((m) => m.audio), scanned: all.length, nextOffsetId: all.length ? all[all.length - 1].messageId : offsetId, done: all.length < limit };
  }
  async getMessages(id, ids) { this.calls.getMessages++; const c = this.ch(id); return new Map(ids.map((i) => [i, c.messages.get(i)?.audio ? c.messages.get(i) : null])); }
  async findByTag(id, tag) { return [...this.ch(id).messages.values()].filter((m) => m.audio && m.caption.startsWith(tag)); }
  async findAfter(id, after) { return [...this.ch(id).messages.values()].filter((m) => m.audio && m.messageId > after); }
  async getSource({ peer, msgId }) {
    const s = this.sources.get(`${peer}:${msgId}`);
    if (!s || !s.exists) return { exists: false };
    return { exists: true, protected: this.protectedPeers.has(String(peer)), docId: s.docId, size: s.rec.size };
  }
  async copyAudio({ peer, msgId }, dest, caption) {
    this.calls.copy++;
    const err = this.copyErrors.shift();
    if (err) throw err;
    const s = this.sources.get(`${peer}:${msgId}`);
    const id = this.addArchive(dest, s.rec, { caption, docId: s.docId });
    this.sent.push({ peer, msgId, dest, id });
    if (this.afterCopy) await this.afterCopy(id); // lets a test "crash" after Telegram accepted the file
    return this.ch(dest).messages.get(id);
  }
  async deleteMessages(id, ids) { this.calls.deleted.push(...ids); for (const i of ids) { this.ch(id).messages.delete(i); this.snaps.get(String(id))?.delete(i); } }
  // snapshots
  s(id) { let m = this.snaps.get(String(id)); if (!m) { m = new Map(); this.snaps.set(String(id), m); } return m; }
  async uploadSnapshot(id, file, caption) { const m = this.s(id); const messageId = (Math.max(0, ...m.keys()) || 0) + 1; m.set(messageId, { caption, data: fs.readFileSync(file) }); return { messageId, bytes: m.get(messageId).data.length }; }
  async listSnapshots(id) { return [...this.s(id)].map(([messageId, v]) => ({ messageId, caption: v.caption, bytes: v.data.length })); }
  async downloadSnapshot(id, messageId, dest) { const v = this.s(id).get(messageId); if (!v) throw new Error("gone"); fs.writeFileSync(dest, v.data); }
  async verifySnapshot(id, messageId, { bytes, sha256 }) {
    const v = this.s(id).get(messageId); if (!v || v.data.length !== bytes) return false;
    const tmp = path.join(os.tmpdir(), `verify-${process.pid}-${messageId}`); fs.writeFileSync(tmp, v.data);
    try { return (await fileSha256(tmp)) === sha256; } finally { fs.rmSync(tmp, { force: true }); }
  }
}

/** A service wired to the fake Telegram, an in-memory (or file) database, a controllable clock and a main index. */
export function makeService(o = {}) {
  const dir = o.dir || tmpDir();
  const transport = o.transport || new FakeTransport();
  const store = o.store || createIndexStore(dir, o.storeMode || "memory");
  const clock = o.clock || { t: T0 };
  const svc = new BackupService({
    dbFile: o.dbFile || path.join(dir, "backup-v1.db"), dir, transport, store, now: () => clock.t, log: silent(),
    memoryLevel: o.memoryLevel || (() => "ok"), isBusy: o.isBusy, mainReady: () => true, persistConfig: o.persistConfig, loadConfig: o.loadConfig,
  });
  svc.cfg = { ...svc.cfg, archiveChannel: ARCHIVE, archiveChannelId: ARCHIVE, snapshotChannel: SNAPS, snapshotChannelId: SNAPS, transferGapMs: 0, ...(o.config || {}) };
  svc.db.kvSet("config", svc.cfg);
  return { svc, transport, store, clock, dir };
}
export function addMain(ctx, recs) { for (const r of recs) { ctx.store.records.set(r.id, r); ctx.transport.addSource(r); } }
/** Run ticks until a task finishes or nothing is left to do. */
export async function drain(svc, max = 30) {
  const seen = [];
  for (let i = 0; i < max; i++) { const r = await svc.tick(); seen.push(r.task || r.state); if (r.state !== "ran") break; }
  return seen;
}
export { FloodWait, BackupError, BackupDb };
