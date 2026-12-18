// The only file that talks to Telegram for backups. It reuses the addon's single GramJS client (no second session)
// and never downloads audio: a file is copied by re-sending the existing document reference, which Telegram does
// server-side. Channels that restrict copying (protected content) are skipped, not worked around.
//
// Everything above this layer depends on the small interface below, so tests use an in-memory fake instead.
import fs from "node:fs";
import { Api } from "telegram";
import { generateRandomBigInt } from "telegram/Helpers.js";
import { BackupError } from "./errors.js";
import { fileSha256, SNAP_TAG } from "./snapshots.js";

const ids100 = (ids) => { const out = []; for (let i = 0; i < ids.length; i += 100) out.push(ids.slice(i, i + 100)); return out; };

export class TelegramBackupTransport {
  constructor(source) { this.source = source; this.entities = new Map(); }
  get client() { if (!this.source.client) throw new Error("Telegram is not connected yet"); return this.source.client; }

  async entity(channelId) {
    const key = String(channelId);
    let e = this.entities.get(key) || this.source.peers?.get(key);
    if (!e) { e = await this.source.resolve(key); this.entities.set(key, e); }
    return e;
  }
  _msg(m, channelId) {
    const doc = m?.media?.document;
    if (!doc) return null;
    const record = this.source.toRecord(m, String(channelId)); // the same audio rules as the main index
    if (!record) return null;
    return { messageId: Number(m.id), record, docId: doc.id != null ? String(doc.id) : null, caption: m.message || "" };
  }

  async checkChannel(ref) {
    const entity = await this.source.resolve(ref);
    const id = String(entity.id);
    this.entities.set(id, entity);
    let canRead = true;
    try { await this.client.getMessages(entity, { limit: 1 }); } catch { canRead = false; }
    const canPost = Boolean(entity.creator || entity.adminRights?.postMessages || (entity.megagroup && !entity.left && !entity.defaultBannedRights?.sendMedia));
    return { id, title: entity.title || entity.username || id, canRead, canPost, protected: Boolean(entity.noforwards) };
  }
  async topMessageId(channelId) { const [m] = await this.client.getMessages(await this.entity(channelId), { limit: 1 }); return Number(m?.id || 0); }
  /** Total messages in the channel, used only to show scan progress. */
  async countAudio(channelId) {
    try { const r = await this.client.getMessages(await this.entity(channelId), { limit: 1 }); return Number(r.total) || null; } catch { return null; }
  }
  /** Messages older than offsetId, newest first. `scanned` counts every message read; only audio is returned. */
  async fetchBatch(channelId, { offsetId = 0, limit = 100 }) {
    const msgs = await this.client.getMessages(await this.entity(channelId), { limit: Math.min(100, Math.max(1, limit)), offsetId });
    const list = [...msgs];
    const lowest = list.length ? Math.min(...list.map((m) => Number(m.id))) : offsetId;
    return { messages: list.map((m) => this._msg(m, channelId)).filter(Boolean), scanned: list.length, nextOffsetId: lowest, done: list.length === 0 || list.length < Math.min(100, limit) };
  }
  async getMessages(channelId, ids) {
    const out = new Map(ids.map((i) => [i, null]));
    const entity = await this.entity(channelId);
    for (const chunk of ids100(ids)) for (const m of await this.client.getMessages(entity, { ids: chunk })) { if (m?.id != null) out.set(Number(m.id), this._msg(m, channelId)); }
    return out;
  }
  async findByTag(channelId, tag) {
    const list = await this.client.getMessages(await this.entity(channelId), { search: tag, limit: 20 });
    return [...list].map((m) => this._msg(m, channelId)).filter(Boolean);
  }
  async findAfter(channelId, afterId, limit = 200) {
    const list = await this.client.getMessages(await this.entity(channelId), { minId: afterId, limit: Math.min(200, limit) });
    return [...list].map((m) => this._msg(m, channelId)).filter(Boolean);
  }
  async getSource({ peer, msgId }) {
    const entity = this.source.peers?.get(String(peer));
    if (!entity) return { exists: false };
    const [m] = await this.client.getMessages(entity, { ids: [Number(msgId)] });
    const doc = m?.media?.document;
    if (!doc) return { exists: false };
    return { exists: true, protected: Boolean(entity.noforwards || m.noforwards), docId: doc.id != null ? String(doc.id) : null, size: Number(doc.size) };
  }
  /** Server-side copy: re-send the existing document with an identity caption. No bytes pass through this server. */
  async copyAudio({ peer, msgId }, destChannelId, caption) {
    const src = this.source.peers?.get(String(peer));
    if (!src) throw new BackupError("source_missing", "source channel is not configured", "permanent");
    const [m] = await this.client.getMessages(src, { ids: [Number(msgId)] }); // fresh file reference
    const doc = m?.media?.document;
    if (!doc) throw new BackupError("source_missing", "source message has no audio", "permanent");
    if (src.noforwards || m.noforwards) throw new BackupError("protected_content", "source channel restricts copying", "permanent");
    const dest = await this.entity(destChannelId);
    const media = new Api.InputMediaDocument({ id: new Api.InputDocument({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference }) });
    const res = await this.client.invoke(new Api.messages.SendMedia({ peer: dest, media, message: caption, randomId: generateRandomBigInt() }));
    const sentId = this._sentId(res);
    if (!sentId) throw new Error("Telegram accepted the copy but did not return its message id");
    const got = (await this.getMessages(destChannelId, [sentId])).get(sentId);
    return got || { messageId: sentId, record: this.source.toRecord(m, String(destChannelId)), docId: String(doc.id), caption };
  }
  _sentId(res) {
    if (res?.id && res.className === "UpdateShortSentMessage") return Number(res.id);
    for (const u of res?.updates || []) if ((u.className === "UpdateNewChannelMessage" || u.className === "UpdateNewMessage") && u.message?.id) return Number(u.message.id);
    return 0;
  }
  async deleteMessages(channelId, ids) { for (const c of ids100(ids)) await this.client.deleteMessages(await this.entity(channelId), c, { revoke: true }); }

  // ---- snapshots ----
  async uploadSnapshot(channelId, filePath, caption) {
    const sent = await this.client.sendFile(await this.entity(channelId), { file: filePath, caption, forceDocument: true });
    const m = Array.isArray(sent) ? sent[0] : sent;
    return { messageId: Number(m?.id || 0), bytes: Number(m?.media?.document?.size || 0) };
  }
  async listSnapshots(channelId) {
    const entity = await this.entity(channelId), out = new Map();
    for (let offsetId = 0; ;) {
      const page = await this.client.getMessages(entity, { search: SNAP_TAG, limit: 100, ...(offsetId ? { offsetId } : {}) });
      for (const m of page) if (m?.media && String(m.message || "").startsWith(SNAP_TAG)) out.set(Number(m.id), { messageId: Number(m.id), caption: m.message, bytes: Number(m.media?.document?.size || 0) });
      if (page.length < 100) break;
      const next = Math.min(...[...page].map((m) => Number(m.id)));
      if (!next || (offsetId && next >= offsetId)) break;
      offsetId = next;
    }
    return [...out.values()].sort((a, b) => b.messageId - a.messageId);
  }
  async downloadSnapshot(channelId, messageId, destPath) {
    const [m] = await this.client.getMessages(await this.entity(channelId), { ids: [messageId] });
    if (!m?.media) throw new Error("snapshot message is gone");
    await this.client.downloadMedia(m, { outputFile: destPath }); // streamed to disk by GramJS
  }
  /** Size check, then a streamed download hashed from disk: a snapshot is only "verified" once its bytes read back identically. */
  async verifySnapshot(channelId, messageId, { bytes, sha256 }) {
    const [m] = await this.client.getMessages(await this.entity(channelId), { ids: [messageId] });
    if (!m?.media || Number(m.media.document?.size) !== bytes) return false;
    const tmp = `${this.source.cfg.dataDir}/backup-verify-${messageId}.tmp`;
    try { await this.client.downloadMedia(m, { outputFile: tmp }); return (await fileSha256(tmp)) === sha256; }
    finally { fs.rmSync(tmp, { force: true }); }
  }
}
