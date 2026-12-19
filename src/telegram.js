import { TelegramClient, Api, utils } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import bigInt from "big-integer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { tokens, normalize, parseFileName, formatBytes } from "./util.js";
import { createIndexStore } from "./record-store.js";
import { CacheManager, cacheConfigFromEnv } from "./cache/index.js";
import { CustomFile } from "telegram/client/uploads.js";
import { recordActivity } from "./activity.js";


const LIVE_CACHE_MAX = 200; // distinct live-search queries remembered
const LIVE_SEARCH_CONCURRENCY = 4; // channels searched at the same time in the live Telegram fallback
const MSG_CACHE_MAX = 64; // Telegram messages remembered for the manager's stream test and local streaming
/** Map.set that evicts the oldest entries first, so a cache cannot grow without bound. */
function setBounded(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}
/** Promise.allSettled over items with at most `limit` running at once; results keep the input order. */
async function mapSettled(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = { status: "fulfilled", value: await fn(items[i], i) }; }
      catch (reason) { out[i] = { status: "rejected", reason }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
const CHUNK_TTL_MS = 30_000, CHUNK_CACHE_MAX = 48; // 12 MB of recently fetched chunks, shared by overlapping requests
const READ_AHEAD_SECONDS = 12, READ_AHEAD_MIN = 2, READ_AHEAD_MAX = 8, READ_AHEAD_DEFAULT = 4;
const REQ = 256 * 1024; // multiple of 4096 and a divisor of 1 MiB, as upload.getFile requires
const MIMES = new Map(); // intern repeated mime strings: saves memory across 200k records
const AUDIO_EXT = /\.(flac|mp3|m4a|aac|wav|aiff?|ogg|opus|wma|alac)$/i;
const SNAP_TAG = "teleflac-index-v1"; // caption prefix of the snapshot file kept in Saved Messages
const CHANNELS_TAG = "teleflac-channels-v1"; // persistent channel configuration in Saved Messages

const LOSSLESS_EXT = /\.(flac|wav|aiff?|alac)$/i;

// Keeps vowel signs (\p{M}), which normalize() drops: "\u0915\u093f" and "\u0915\u093e" are different words.
const keyText = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

/*
 * THE DUPLICATE RULE. Two files are the same song when all three match:
 *   1. title  - ignoring case, punctuation, "(From ...)" and a trailing "- EnVy" uploader tag
 *   2. artist - the same names, in any order
 *   3. length - within LENGTH_SLACK seconds
 * Remix, Reprise, Live and similar stay in the title, so those versions are kept.
 * A file with no length or title only matches a file with the same name and size.
 */
const LENGTH_SLACK = 2;
const cleanTitle = (s) => String(s || "")
  .replace(/[([]\s*from\b(?:[^()[\]]|\([^()]*\))*[)\]]/gi, " ")
  .replace(/\s*-\s*envy\s*$/i, "");
const cleanArtist = (s) => String(s || "").split(/[,;&/]/).map(keyText).filter(Boolean).sort();

export function songKey(r) {
  const title = keyText(cleanTitle(r.title));
  const parts = r.duration && title
    ? ["t", title, cleanArtist(r.artist)]
    : ["f", r.fileName || r.id, r.size];
  return crypto.createHash("md5").update(JSON.stringify(parts)).digest("base64"); // short, to save memory
}

const sameLength = (a, b) => Math.abs((a.duration || 0) - (b.duration || 0)) <= LENGTH_SLACK;

/** Lossless beats lossy, then the bigger file wins. */
const isBetter = (a, b) => {
  const la = LOSSLESS_EXT.test(a.fileName) || /flac|wav|aiff/.test(a.mime);
  const lb = LOSSLESS_EXT.test(b.fileName) || /flac|wav|aiff/.test(b.mime);
  return la !== lb ? la : (a.size || 0) > (b.size || 0);
};

const EVENT_LABELS = {
  unhandled_rejection: "Unhandled Error",
  startup_connecting: "Startup",
  startup_verifying_session: "Telegram Session",
  startup_loading_channels: "Channel Setup",
  startup_checking_cache: "Index Setup",
  startup_ready: "Ready",
  refresh_scheduled: "Refresh Scheduled",
  connection_warning: "Connection Warning",
  connection_reconnected: "Connection Restored",
  connection_reconnect_failed: "Connection Failed",
  channel_dialog_warmup_failed: "Telegram Dialog Cache Warning",
  channel_ready: "Channel Ready",
  channel_resolve_started: "Channel Resolve",
  channel_resolve_failed: "Channel Resolve Failed",
  channel_already_configured: "Channel Already Configured",
  channel_added: "Channel Added",
  channel_config_restore_started: "Channel Config Restore",
  channel_config_import_skipped: "Channel Config",
  channel_config_imported: "Channel Config Restored",
  channel_config_import_failed: "Channel Config Restore Failed",
  channel_config_save_started: "Channel Config Save",
  channel_config_exported: "Channel Config Saved",
  channel_config_save_failed: "Channel Config Save Failed",
  index_cache_load_started: "Cache Load",
  index_cache_loaded: "Cache Loaded",
  index_cache_load_failed: "Cache Load Failed",
  duplicates_removed: "Duplicates Removed",
  index_cache_save_started: "Cache Save",
  index_cache_saved: "Cache Saved",
  index_cache_save_failed: "Cache Save Failed",
  snapshot_lookup_failed: "Snapshot Lookup Failed",
  snapshot_import_started: "Index Import",
  snapshot_import_skipped: "Index Import Skipped",
  snapshot_extract_started: "Index Extract",
  snapshot_import_completed: "Index Import Complete",
  snapshot_import_failed: "Index Import Failed",
  snapshot_export_started: "Index Export",
  snapshot_export_ready: "Index Export Ready",
  snapshot_uploaded: "Index Upload Complete",
  snapshot_upload_failed: "Index Upload Failed",
  old_snapshots_cleanup_started: "Snapshot Cleanup",
  old_snapshots_deleted: "Old Snapshots Cleaned",
  old_snapshot_cleanup_failed: "Snapshot Cleanup Failed",
  index_queued: "Index Queued",
  index_started: "Index Started",
  channel_index_started: "Channel Scan Started",
  channel_index_completed: "Channel Scan Complete",
  index_completed: "Index Complete",
  channel_checkpoint_saved: "Channel Checkpoint Saved",
  index_failed: "Index Failed",
  search_local_started: "Local Search",
  search_local_found: "Local Search Found",
  search_cache_hit: "Search Cache Hit",
  search_cache_miss: "Search Cache Empty",
  telegram_search_started: "Telegram Search",
  telegram_search_found: "Telegram Search Found",
  telegram_search_not_found: "Telegram Search Not Found",
  telegram_search_failed: "Telegram Search Failed",
  track_record_resolved: "Track Record Restored",
  track_record_not_found: "Track Record Missing",
  stream_message_loaded: "Stream Message Loaded",
  stream_message_failed: "Stream Message Failed",
  telegram_file_dc_changed: "Telegram DC Changed",
  telegram_file_chunk_retry: "Telegram File Chunk Retry",
  telegram_file_chunk_failed: "Telegram File Chunk Failed",
};

const FIELD_LABELS = {
  songs: "songs",
  added: "new songs",
  count: "items",
  channels: "channels",
  configured: "configured",
  saved: "saved",
  replaced: "replaced",
  replacedSnapshots: "old snapshots",
  messageId: "message",
  title: "",
  query: 'query "',
  channel: "channel",
  ref: "channel",
  reason: "reason",
  error: "error",
  durationMs: "time",
  checked: "checked",
  total: "total",
  filter: "type",
  peerId: "",
  trackId: "",
  afterMessageId: "",
  totalBytes: "library",
  compressedBytes: "compressed",
  bytes: "size",
  size: "file",
  attempt: "attempt",
  minutes: "every",
  mode: "mode",
  stage: "stage",
  dc: "data center",
};

const logEvent = (event, details = {}, error = false) => {
  const label = EVENT_LABELS[event] || event.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
  const fields = [];
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined || value === null) continue;
    const name = FIELD_LABELS[key] ?? key.replace(/([A-Z])/g, " $1").toLowerCase();
    if (key === "peerId" || key === "trackId" || key === "afterMessageId") continue;
    if (key === "durationMs") fields.push(`${name} ${(Number(value) / 1000).toFixed(1)}s`);
    else if (["totalBytes", "compressedBytes", "bytes", "size"].includes(key)) fields.push(`${name} ${formatBytes(Number(value) || 0)}`);
    else if (typeof value === "number") fields.push(`${name} ${value.toLocaleString()}`);
    else if (key === "query") fields.push(`query "${String(value)}"`);
    else fields.push(`${name ? name + " " : ""}${String(value)}`);
  }
  const line = `[${label}]${fields.length ? " · " + fields.join(" · ") : ""}`;
  (error ? console.error : console.log)(line);
  recordActivity("telegram", event, details, error);
};

const logProgress = (label, current, total, extra = "") => {
  if (!Number.isFinite(total) || total <= 0) {
    console.log(`[${label[0] + label.slice(1).toLowerCase()} Progress] ${Number(current || 0).toLocaleString()} processed${extra ? " · " + extra : ""}`);
    return;
  }
  const safeCurrent = Math.min(Math.max(0, current), total);
  const percent = Math.min(100, Math.floor((safeCurrent / total) * 100));
  console.log(`[${label[0] + label.slice(1).toLowerCase()} Progress] ${String(percent).padStart(3, " ")}% · ${formatBytes(safeCurrent)} / ${formatBytes(total)}${extra ? " · " + extra : ""}`);
};

// The Telegram library can throw "Not connected" from its background loop while it reconnects.
// Log it instead of letting it take the whole service down; the watchdog handles the reconnect.
process.on("unhandledRejection", (e) => logEvent("unhandled_rejection", { error: e?.message || e }, true));


/**
 * Read the records array from the cache without materializing the full JSON document.
 * Each record is parsed independently; only the small metadata suffix is buffered.
 * The cache writer deliberately keeps "records" as the first property.
 */
async function forEachCachedRecord(file, onRecord) {
  const marker = '{"records":[';
  let prefix = "";
  let inArray = false;
  let item = "";
  let objectDepth = 0;
  let arrayDepth = 0;
  let inString = false;
  let escaped = false;
  let tail = "";
  let finished = false;

  for await (const chunk of fs.createReadStream(file, { encoding: "utf8" })) {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (!inArray) {
        prefix += ch;
        if (!marker.startsWith(prefix)) throw new Error("Unsupported or invalid index cache format");
        if (prefix === marker) inArray = true;
        continue;
      }
      if (finished) {
        tail += ch;
        continue;
      }
      if (!item) {
        if (/\s/.test(ch) || ch === ",") continue;
        if (ch === "]") {
          finished = true;
          continue;
        }
        if (ch !== "{") throw new Error("Invalid index cache record");
        item = ch;
        objectDepth = 1;
        arrayDepth = 0;
        inString = false;
        escaped = false;
        continue;
      }

      item += ch;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") objectDepth++;
      else if (ch === "}") objectDepth--;
      else if (ch === "[") arrayDepth++;
      else if (ch === "]") arrayDepth--;
      if (objectDepth === 0 && arrayDepth === 0) {
        onRecord(JSON.parse(item));
        item = "";
      }
    }
  }
  if (!inArray || !finished || item) throw new Error("Truncated index cache");
  return JSON.parse('{"records":[]' + tail);
}

export class TelegramSource {
  constructor({ apiId, apiHash, session, channels, indexLimit = 0, refreshMinutes = 30, dataDir = "" }) {
    // indexLimit 0 = no cap. dataDir caches the index on disk. With no persistent disk (Render free) it
    // defaults to a temp folder, and the index is also saved to / restored from Telegram Saved Messages.
    dataDir = dataDir || path.join(os.tmpdir(), "teleflac-cache");
    this.cfg = { apiId, apiHash, session, channels, indexLimit, refreshMinutes, dataDir };
    this.maxId = new Map(); // peerId -> newest message id seen
    this.initialScanModes = new Map(); // peerId -> "all" | "popular"; removed after the first successful scan
    this.indexing = false;
    this.scanProgress = { active: false, channel: "", pass: 0, percent: 0, checked: 0, total: 0, message: "Waiting for first scan" };
    this.snapshotSaved = false; // true once a main-index snapshot exists in the configured snapshot channel
    this.snapshotRestored = false; // true when the current index was restored from the configured snapshot channel
    this.snapshotPeer = "me"; // backwards-compatible until a dedicated snapshot channel is configured
    this.snapshotChannelId = "";
    this.snapshotImportBytes = 0;
    // records: id -> record. songs: songKey -> ids kept under it (each a clearly different length).
    const store = createIndexStore(dataDir);
    this.indexStore = store.kind;
    this.records = store.records;
    this.songs = store.songs;
    // Hot/Warm metadata caches over the index (the index stays the source of truth). Timers start in start(), not here.
    const envLimit = Number(process.env.RENDER_MEMORY_LIMIT_MB) > 0 ? Number(process.env.RENDER_MEMORY_LIMIT_MB) * 1024 * 1024 : null;
    this.cache = new CacheManager(this.records, this.songs, {
      dataDir: this.cfg.dataDir, config: cacheConfigFromEnv(), limitFallback: () => envLimit,
      stateDocs: { save: (tag, text) => this.saveStateDoc(tag, text), load: (tag) => this.loadStateDoc(tag) },
      measure: (event, details) => recordActivity("cache", event, details),
    });
    this._bytes = 0; // combined size of all indexed songs
    this._changed = new Set();
    this._overflow = false;
    this.peerStats = new Map();
    this.indexDirty = false; // true when search/get adds a record not yet saved to the snapshot
    this.peers = new Map(); // peerId -> input entity
    this.msgCache = new Map(); // id -> {msg, at}
    this.liveCache = new Map(); // normalized query -> {ids, at}
    this.chunkCache = new Map(); // "<id>:<offset>" -> {promise, at}
    this.msgInflight = new Map(); // id -> promise: one message lookup per track at a time
    this.lastPrewarm = 0;
    this.ready = false;
    this.indexedOnce = false; // true after the first full index pass, so the song count is trustworthy
    this.readyPromise = new Promise((r) => (this._resolveReady = r));
  }

  /** Resolves true once Telegram is connected, false if it takes longer than ms. */
  waitReady(ms) {
    if (this.ready) return Promise.resolve(true);
    return Promise.race([
      this.readyPromise.then(() => true),
      new Promise((r) => setTimeout(() => r(false), ms)),
    ]);
  }

  get size() {
    return this.records.size;
  }

  /** Combined file size of every indexed song, in bytes. */
  get totalBytes() {
    return this._bytes;
  }

  /**
   * The only way into the index, so the duplicate rule applies to scans, searches, old links and the cache.
   * A better copy replaces the one already indexed. Returns true only for a song that is new to the index.
   */
  addRecord(rec, replace = true) {
    const old = this.records.get(rec.id);
    if (old && !replace) return false;
    const copies = this.copiesOf(rec).filter((c) => c.id !== rec.id);
    if (copies.some((c) => !isBetter(rec, c))) return false;
    for (const c of copies) this.removeRecord(c.id);
    if (old) this.removeRecord(old.id, true);
    const key = songKey(rec);
    this.records.set(rec.id, rec);
    this.cache.noteChange(rec.id, rec);
    this.songs.set(key, [...(this.songs.get(key) || []), rec.id]);
    this._bytes += rec.size || 0;
    this._bumpPeer(rec, 1);
    this._touch(rec.id);
    this.indexDirty = true;
    return !old && !copies.length;
  }

  _touch(id) {
    if (this._overflow) return;
    this._changed.add(String(id));
    if (this._changed.size > 2000) { this._overflow = true; this._changed.clear(); }
  }
  takeChanges() {
    const changes = this._overflow ? null : [...this._changed];
    this._changed.clear(); this._overflow = false;
    return changes;
  }
  _bumpPeer(rec, sign) {
    const key = String(rec.peerId), stats = this.peerStats.get(key) || { songs: 0, bytes: 0 };
    stats.songs += sign; stats.bytes += sign * (Number(rec.size) || 0);
    if (stats.songs > 0) this.peerStats.set(key, stats); else this.peerStats.delete(key);
  }
  removeRecord(id, replacing = false) {
    const rec = this.records.get(id);
    if (!rec) return;
    this.records.delete(id);
    if (!replacing) this.cache.noteChange(id, null); // a replaced record keeps its usage history; addRecord reports the new copy
    const key = songKey(rec);
    const rest = (this.songs.get(key) || []).filter((i) => i !== id);
    if (rest.length) this.songs.set(key, rest);
    else this.songs.delete(key);
    this._bytes -= rec.size || 0;
    this._bumpPeer(rec, -1);
    this._touch(id);
    this.indexDirty = true;
  }

  /** Indexed records that the duplicate rule says are this same song. */
  copiesOf(rec) {
    return (this.songs.get(songKey(rec)) || []).map((id) => this.records.get(id)).filter((c) => c && String(c.peerId) === String(rec.peerId) && sameLength(c, rec));
  }

  /** The indexed copy of this song (the record itself, or the duplicate that was kept). */
  keptCopy(rec) {
    return this.records.get(rec.id) || this.copiesOf(rec)[0] || null;
  }

  async start() {
    const { apiId, apiHash, session } = this.cfg;
    this.client = new TelegramClient(new StringSession(session), apiId, apiHash, {
      connectionRetries: 10,
      retryDelay: 2000,
      autoReconnect: true,
    });
    // The library logs idle secondary connections closing ("Disconnecting...", "connection closed") as
    // warnings. They are normal, so show errors only. Our own watchdog below reports real problems.
    this.client.setLogLevel("error");
    logEvent("startup_connecting");
    await this.client.connect();
    logEvent("startup_verifying_session");
    if (!(await this.client.checkAuthorization())) {
      throw new Error("TG_SESSION is not logged in. Run `npm run login` again.");
    }
    logEvent("startup_loading_channels");
    try { await this.client.getDialogs({ limit: 300 }); } catch (e) { logEvent("channel_dialog_warmup_failed", { error: e.message }, true); }
    await this.restoreSavedChannels();
    await this.restoreSnapshotDestination();
    for (const ref of this.cfg.channels) {
      try {
        const entity = await this.resolve(ref);
        this.peers.set(String(entity.id), entity);
        logEvent("channel_ready", { channel: ref, title: entity.title || entity.username || String(entity.id), peerId: String(entity.id) });
      } catch (e) { logEvent("channel_resolve_failed", { channel: ref, error: e.message }, true); }
    }
    if (!this.peers.size) logEvent("startup_no_channels", { reason: "No channels are configured; the protected manager remains available so a channel can be added." });
    logEvent("startup_checking_cache");
    await this.restoreSnapshot(); // pulls the saved index from Saved Messages if there is no local cache
    await this.loadCache();
    try { await this.cache.warmUp(); } catch (e) { logEvent("cache_warm_failed", { error: e.message }, true); } // popular records only, never the catalogue
    this.cache.start();
    this.ready = true;
    logEvent("startup_ready", { channels: this.peers.size, songs: this.records.size });
    this._resolveReady();
    this.indexAll().catch(() => {});
    logEvent("refresh_scheduled", { minutes: this.cfg.refreshMinutes });
    setInterval(() => this.indexAll().catch(() => {}),
      this.cfg.refreshMinutes * 60_000).unref();
    this.startWatchdog();
  }

  /**
   * Every minute: make sure the main Telegram connection is alive. If it is down (or a ping fails twice in
   * a row), reconnect. Without this, a dropped connection stays down until the next 30-minute refresh.
   */
  startWatchdog() {
    let fails = 0;
    let busy = false;
    setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        if (!this.client.connected) {
          logEvent("connection_warning", { reason: "Telegram connection lost; reconnecting" }, true);
          await this.client.connect();
          logEvent("connection_reconnected", { method: "automatic reconnect" });
          fails = 0;
        } else {
          await this.client.invoke(new Api.Ping({ pingId: bigInt(Date.now()) }));
          fails = 0;
        }
      } catch (e) {
        fails++;
        logEvent("connection_warning", { attempt: fails, error: e.message }, true);
        if (fails >= 2) {
          try {
            await this.client.disconnect();
            await this.client.connect();
            logEvent("connection_reconnected", { method: "watchdog reconnect" });
            fails = 0;
          } catch (e2) {
            logEvent("connection_reconnect_failed", { error: e2.message }, true);
          }
        }
      } finally {
        busy = false;
      }
    }, 60_000).unref();
  }

  listChannels() {
    return this.cfg.channels.map(ref => {
      const value = String(ref).trim();
      const username = value.replace(/^@/, "").split("/").filter(Boolean).at(-1).toLowerCase();
      let markedId = "";
      const peer = [...this.peers.values()].find(p => {
        // Telegram channel links use the -100… marked ID, while GramJS entity.id
        // is the channel's raw positive ID. Compare both representations.
        let candidateMarkedId = "";
        try { candidateMarkedId = String(utils.getPeerId(p)); } catch {}
        if (String(p.id) === value || candidateMarkedId === value ||
            (p.username && p.username.toLowerCase() === username)) {
          markedId = candidateMarkedId;
          return true;
        }
        return false;
      });
      // Keep the internal entity ID here: indexed records and removeChannel use it.
      const title = peer?.title || peer?.username || peer?.firstName || peer?.lastName || null;
      return { ref, peerId: peer ? String(peer.id) : null, telegramId: markedId || value, title, username: peer?.username || null };
    });
  }

  async restoreSavedChannels() {
    logEvent("channel_config_restore_started");
    try {
      const messages = await this.client.getMessages("me", { search: CHANNELS_TAG, limit: 20 });
      const saved = messages.find(m => (m.message || "").startsWith(CHANNELS_TAG));
      if (!saved) { logEvent("channel_config_import_skipped", { reason: "no_saved_config" }); return; }
      const config = JSON.parse((saved.message || "").slice(CHANNELS_TAG.length).trim());
      // Backward compatible with the original Saved Messages format (a plain string array).
      const refs = Array.isArray(config) ? config : config?.channels;
      if (!Array.isArray(refs)) throw new Error("saved channel config has no channels array");
      this.cfg.channels = refs.filter(ref => typeof ref === "string");
      this.initialScanModes = new Map(Object.entries(Array.isArray(config) ? {} : (config.initialScanModes || {}))
        .filter(([peerId, mode]) => ["all", "popular"].includes(mode)));
      logEvent("channel_config_imported", { saved: refs.length, configured: this.cfg.channels.length, pendingInitialModes: this.initialScanModes.size });
    } catch (e) { logEvent("channel_config_import_failed", { error: e.message }, true); }
  }

  async saveChannels() {
    logEvent("channel_config_save_started", { channels: this.cfg.channels.length });
    const messages = await this.client.getMessages("me", { search: CHANNELS_TAG, limit: 20 });
    const old = messages.filter(m => (m.message || "").startsWith(CHANNELS_TAG));
    await this.client.sendMessage("me", { message: `${CHANNELS_TAG} ${JSON.stringify({ channels: this.cfg.channels, initialScanModes: Object.fromEntries(this.initialScanModes) })}` });
    if (old.length) await this.client.deleteMessages("me", old.map(m => m.id), { revoke: true });
    logEvent("channel_config_exported", { channels: this.cfg.channels.length, replaced: old.length });
  }

  /**
   * Small JSON documents kept as files in Saved Messages (the same place the index snapshot lives), so state
   * survives Render restarts without a disk. A message is sent before older copies are deleted, so a failure
   * part-way never loses the previous copy.
   */
  async findStateDocs(tag) {
    const is = (m) => m?.media && (m.message || "").startsWith(tag);
    let hits = (await this.client.getMessages("me", { search: tag, limit: 20 })).filter(is);
    // Telegram's search index can lag behind a fresh upload; fall back to the recent messages, as the snapshot does.
    if (!hits.length) hits = (await this.client.getMessages("me", { limit: 100 })).filter(is);
    return hits.sort((a, b) => b.id - a.id);
  }

  async saveStateDoc(tag, text) {
    const buf = Buffer.from(String(text), "utf8");
    const old = await this.findStateDocs(tag);
    await this.client.sendFile("me", {
      file: new CustomFile(`${tag}.json`, buf.length, "", buf),
      caption: `${tag} ${new Date().toISOString()}`,
      forceDocument: true,
    });
    if (old.length) await this.client.deleteMessages("me", old.map((m) => m.id), { revoke: true }).catch(() => {});
  }

  /** Newest document with this tag, as text, or null if none exists. Throws if Telegram cannot be read. */
  async loadStateDoc(tag) {
    const [latest] = await this.findStateDocs(tag);
    if (!latest) return null;
    const data = await this.client.downloadMedia(latest, {});
    if (!Buffer.isBuffer(data)) throw new Error("saved state could not be downloaded");
    return data.toString("utf8");
  }

  async removeChannel(ref) {
    const target = String(ref || "").trim().toLowerCase();
    const entry = this.listChannels().find(c =>
      String(c.ref).toLowerCase() === target ||
      String(c.peerId || "").toLowerCase() === target ||
      String(c.title || "").toLowerCase() === target);
    if (!entry) throw new Error("Channel is not configured.");
    const peerId = entry.peerId || [...this.peers.keys()].find(id => id === String(ref));
    if (!peerId) throw new Error("Could not resolve the configured channel.");
    const oldRefs = [...this.cfg.channels];
    const oldModes = new Map(this.initialScanModes);
    this.cfg.channels = this.cfg.channels.filter(value => String(value).toLowerCase() !== String(entry.ref).toLowerCase());
    this.initialScanModes.delete(String(peerId));
    try { await this.saveChannels(); }
    catch (e) {
      this.cfg.channels = oldRefs;
      this.initialScanModes = oldModes;
      throw new Error(`Channel configuration could not be saved: ${e.message}`);
    }
    this.peers.delete(String(peerId));
    this.maxId.delete(String(peerId));
    let removedSongs = 0;
    for (const [id, rec] of this.records) {
      if (String(rec.peerId) === String(peerId)) { this.removeRecord(id); removedSongs++; }
    }
    for (const id of [...this.msgCache.keys()]) if (id.startsWith(String(peerId) + "_")) this.msgCache.delete(id);
    this.liveCache.clear();
    this.saveCache();
    this.indexDirty = true;
    try { await this.uploadSnapshot(); this.indexDirty = false; }
    catch (e) { logEvent("snapshot_upload_failed", { error: e.message }, true); }
    logEvent("channel_removed", { channel: entry.ref, peerId, removedSongs, songs: this.records.size });
    return { removed: true, ref: entry.ref, peerId, title: entry.title, removedSongs, indexedSongsRemaining: this.records.size };
  }

  /** Remove index entries only; Telegram messages and audio files are never deleted. */
  async deleteIndexed(ids) {
    if (this.indexing) throw new Error("Wait for the current scan to finish before changing the index.");
    const unique = [...new Set((ids || []).map(String))];
    let removed = 0;
    for (const id of unique) {
      if (this.records.has(id)) { this.removeRecord(id); removed++; }
    }
    if (removed) {
      this.liveCache.clear();
      this.saveCache();
      try { await this.uploadSnapshot(); this.indexDirty = false; }
      catch (e) { logEvent("snapshot_upload_failed", { error: e.message }, true); }
      logEvent("index_entries_deleted", { removed, songs: this.records.size });
    }
    return { removed, indexedSongsRemaining: this.records.size };
  }

  /** Rebuild selected records from their original Telegram messages. */
  async reindexRecords(ids) {
    if (this.indexing) throw new Error("Wait for the current scan to finish before re-indexing.");
    const unique = [...new Set((ids || []).map(String))].slice(0, 500);
    let indexed = 0, missing = 0;
    for (const id of unique) {
      const rec = this.records.get(id);
      if (!rec) { missing++; continue; }
      const entity = this.peers.get(String(rec.peerId));
      if (!entity) { missing++; continue; }
      try {
        const [msg] = await this.client.getMessages(entity, { ids: [Number(rec.msgId)] });
        const fresh = this.toRecord(msg, rec.peerId);
        if (fresh && this.addRecord(fresh)) indexed++;
        else if (fresh && this.records.has(fresh.id)) indexed++;
        else missing++;
      } catch (e) {
        logEvent("song_reindex_failed", { title: rec.title, error: e.message }, true);
        missing++;
      }
    }
    if (indexed) {
      this.saveCache();
      try { await this.uploadSnapshot(); this.indexDirty = false; }
      catch (e) { logEvent("snapshot_upload_failed", { error: e.message }, true); }
    }
    logEvent("songs_reindexed", { indexed, missing });
    return { indexed, missing, indexedSongs: this.records.size };
  }

  async addChannel(ref, initialMode = "all") {
    const channel = String(ref || "").trim();
    if (!channel || channel.length > 200) throw new Error("Invalid channel ID or username.");
    logEvent("channel_resolve_started", { channel });
    const entity = await this.resolve(channel);
    const peerId = String(entity.id);
    if (this.peers.has(peerId)) {
      logEvent("channel_already_configured", { channel, title: entity.title || entity.username || peerId });
      return { added: false, ref: channel, peerId, title: entity.title || entity.username || peerId };
    }
    if (!["all", "popular"].includes(initialMode)) throw new Error("Choose either all audio or popularity-filtered initial indexing.");
    const oldRefs = [...this.cfg.channels];
    this.cfg.channels.push(channel);
    this.initialScanModes.set(peerId, initialMode);
    this.peers.set(peerId, entity);
    try { await this.saveChannels(); }
    catch (e) {
      this.cfg.channels = oldRefs;
      this.initialScanModes.delete(peerId);
      this.peers.delete(peerId);
      logEvent("channel_config_save_failed", { channel, error: e.message }, true);
      throw new Error(`Channel resolved but its configuration could not be saved: ${e.message}`);
    }
    logEvent("channel_added", { ref: channel, peerId, title: entity.title || entity.username || peerId });
    this.indexAgain = true;
    this.indexAll().catch(() => {});
    return { added: true, ref: channel, peerId, title: entity.title || entity.username || peerId };
  }

  async resolve(ref) {
    const r = String(ref).trim();
    if (/^-?\d+$/.test(r)) {
      // Prefer the already-joined dialog: -100… channel IDs are not the same
      // numeric value as GramJS entity.id, so getEntity(-100…) can miss them.
      const dialogs = await this.client.getDialogs({ limit: 500 });
      const hit = dialogs.find(d => {
        const entity = d.entity || d;
        let markedId = "";
        try { markedId = String(utils.getPeerId(entity)); } catch {}
        return markedId === r || String(entity.id) === r || String(d.id) === r;
      });
      if (hit) return hit.entity || hit;
      return this.client.getEntity(Number(r));
    }
    const m = /(?:t\.me\/|^@)([A-Za-z0-9_]+)/.exec(r);
    if (m) return this.client.getEntity(m[1]);
    const lower = r.toLowerCase();
    const dialogs = await this.client.getDialogs({ limit: 500 });
    const hit = dialogs.find((d) => (d.title || "").toLowerCase() === lower);
    if (hit) return hit.entity;
    return this.client.getEntity(r);
  }

  toRecord(msg, peerId) {
    const doc = msg?.media?.document;
    if (!doc || doc.className === "DocumentEmpty") return null;
    const audio = doc.attributes?.find((a) => a instanceof Api.DocumentAttributeAudio);
    const fileName = doc.attributes?.find((a) => a instanceof Api.DocumentAttributeFilename)?.fileName || "";
    const rawMime = doc.mimeType || "";
    const mime = MIMES.get(rawMime) ?? (MIMES.set(rawMime, rawMime), rawMime);
    if (audio?.voice) return null;
    if (!audio && !/^audio\//.test(mime) && !AUDIO_EXT.test(fileName)) return null;
    const parsed = parseFileName(fileName);
    return {
      id: `${peerId}_${msg.id}`,
      peerId,
      msgId: msg.id,
      date: Number(msg.date) || 0,
      title: (audio?.title || parsed.title || fileName || "Untitled").trim(),
      artist: (audio?.performer || parsed.artist || "").trim(),
      duration: audio?.duration || 0,
      fileName,
      mime,
      size: Number(doc.size),
      hay: normalize(`${audio?.title || ""} ${audio?.performer || ""} ${fileName.replace(/\.[a-z0-9]+$/i, "")}`),
    };
  }

  get cacheFile() {
    return this.cfg.dataDir ? path.join(this.cfg.dataDir, "index-v1.json") : "";
  }

  async loadCache() {
    if (!this.cacheFile || !fs.existsSync(this.cacheFile)) return;
    const finishBatch = this.records.beginBatch?.() || (() => {});
    try {
      const cacheBytes = fs.statSync(this.cacheFile).size;
      logEvent("index_cache_load_started", { bytes: cacheBytes });
      let totalRecords = 0;
      let loaded = 0;
      const j = await forEachCachedRecord(this.cacheFile, (r) => {
        totalRecords++;
        if (!this.peers.has(r.peerId)) return;
        loaded++;
        this.addRecord(r);
      });
      const duplicates = loaded - this.records.size;
      const discarded = totalRecords - this.records.size;
      for (const [peerId, mode] of Object.entries(j.initialScanModes || {})) {
        if (this.peers.has(peerId) && ["all", "popular"].includes(mode) && !this.initialScanModes.has(peerId)) this.initialScanModes.set(peerId, mode);
      }
      for (const [k, v] of Object.entries(j.maxId || {})) {
        if (this.peers.has(k)) this.maxId.set(k, v);
      }
      // Recompute bytes while records stream in; never trust stale totals after deduplication.
      this.indexDirty = discarded > 0;
      if (duplicates) logEvent("duplicates_removed", { count: duplicates, songs: this.records.size });
      this.indexedOnce = this.records.size > 0;
      logEvent("index_cache_loaded", { songs: this.records.size, totalBytes: this._bytes });
    } catch (e) {
      // Do not leave a partially restored index in memory if the cache is malformed.
      this.records.clear();
      this.cache.reset();
      this.songs.clear();
      this.maxId.clear();
      this._bytes = 0;
      this.peerStats.clear();
      this._changed.clear();
      this._overflow = true;
      this.indexDirty = false;
      this.indexedOnce = false;
      logEvent("index_cache_load_failed", { error: e.message }, true);
      finishBatch(false);
    } finally {
      finishBatch(true);
    }
  }

  saveCache() {
    if (!this.cacheFile) return;
    try {
      fs.mkdirSync(this.cfg.dataDir, { recursive: true });
      logEvent("index_cache_save_started", { songs: this.records.size });
      const tmp = this.cacheFile + ".tmp";
      // Written in small batches: one JSON.stringify of the whole index ran the server out of memory.
      const fd = fs.openSync(tmp, "w");
      try {
        let batch = [];
        let sep = "";
        const flush = () => {
          if (!batch.length) return;
          fs.writeFileSync(fd, sep + batch.join(","));
          sep = ",";
          batch = [];
        };
        fs.writeFileSync(fd, '{"records":[');
        for (const r of this.records.values()) {
          batch.push(JSON.stringify(r));
          if (batch.length === 1000) flush();
        }
        flush();
        fs.writeFileSync(fd, `],"maxId":${JSON.stringify(Object.fromEntries(this.maxId))},"initialScanModes":${JSON.stringify(Object.fromEntries(this.initialScanModes))},"totalBytes":${this._bytes}}`);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.cacheFile);
      logEvent("index_cache_saved", { songs: this.records.size, bytes: fs.statSync(this.cacheFile).size, totalBytes: this._bytes });
    } catch (e) {
      logEvent("index_cache_save_failed", { error: e.message }, true);
    }
  }

  /** Set the shared destination used by main-index snapshots. Backup & recovery uses this same channel. */
  async setSnapshotChannel(ref) {
    const entity = await this.resolve(ref);
    this.snapshotPeer = entity;
    this.snapshotChannelId = String(entity.id);
    this.snapshotSaved = false;
    logEvent("snapshot_destination_configured", { channel: entity.title || entity.username || this.snapshotChannelId });
    return { id: this.snapshotChannelId, title: entity.title || entity.username || this.snapshotChannelId };
  }

  /** Read persisted backup settings before startup recovery, so the main index restores from the same channel. */
  async restoreSnapshotDestination() {
    try {
      const raw = await this.loadStateDoc("teleflac-backup-config-v1");
      const cfg = raw ? JSON.parse(raw) : null;
      if (cfg?.snapshotChannel) await this.setSnapshotChannel(cfg.snapshotChannel);
    } catch (e) {
      logEvent("snapshot_destination_restore_failed", { error: e.message }, true);
    }
  }

  /** Main-index snapshot files in the configured destination, newest first. */
  async findSnapshots({ strict = false, peer = this.snapshotPeer || "me" } = {}) {
    const isSnap = (m) => m?.media && typeof m.message === "string" && m.message.startsWith(SNAP_TAG);
    const hits = new Map();
    const pageSize = 100;
    let offsetId = 0;
    try {
      // Telegram only returns a bounded page. Walk the complete search result set so cleanup
      // never leaves older snapshots behind just because there were more than the first page.
      while (true) {
        const options = { search: SNAP_TAG, limit: pageSize };
        if (offsetId) options.offsetId = offsetId;
        const page = await this.client.getMessages(peer, options);
        if (!Array.isArray(page)) throw new Error("Telegram returned an invalid snapshot-channel search page");
        for (const message of page) {
          if (isSnap(message) && Number(message.id) > 0) hits.set(Number(message.id), message);
        }
        if (page.length < pageSize) break;
        const ids = page.map((message) => Number(message?.id)).filter((id) => Number.isSafeInteger(id) && id > 0);
        const nextOffset = ids.length ? Math.min(...ids) : 0;
        if (!nextOffset || (offsetId && nextOffset >= offsetId)) {
          throw new Error("Telegram snapshot-channel search pagination did not advance; refusing incomplete cleanup");
        }
        offsetId = nextOffset;
      }
    } catch (e) {
      logEvent("snapshot_lookup_failed", { stage: "tag search", error: e.message }, true);
      // Cleanup must fail closed. A recent-history sample is useful for startup recovery,
      // but is not proof that every older snapshot has been found.
      if (strict) throw e;
    }

    if (!strict && !hits.size) {
      try {
        const recent = await this.client.getMessages(peer, { limit: 100 });
        for (const message of recent) {
          if (isSnap(message) && Number(message.id) > 0) hits.set(Number(message.id), message);
        }
      } catch (e) {
        logEvent("snapshot_lookup_failed", { stage: "recent messages fallback", error: e.message }, true);
        throw e;
      }
    }
    return [...hits.values()].sort((a, b) => Number(b.id) - Number(a.id));
  }

  /** On startup with no local cache: download the newest snapshot so loadCache() can read it. */
  async restoreSnapshot() {
    if (!this.cacheFile || fs.existsSync(this.cacheFile)) return;
    const gz = this.cacheFile + ".gz";
    try {
      logEvent("snapshot_import_started");
      const [latest] = await this.findSnapshots();
      if (!latest) { logEvent("snapshot_import_skipped", { reason: "no main-index snapshot found in the configured destination; a scan may be needed" }); return; }
      fs.mkdirSync(this.cfg.dataDir, { recursive: true });
      const total = Number(latest.media?.document?.size || 0);
      let lastPercent = 0;
      await this.client.downloadMedia(latest, {
        outputFile: gz,
        progressCallback: (current, expected = total) => {
          if (!expected) return;
          const percent = Math.min(100, Math.floor((current / expected) * 100));
          if ((percent >= lastPercent + 5 || percent === 100)) {
            lastPercent = percent;
            logProgress("IMPORT", current, expected);
          }
        },
      });
      const compressedSize = fs.statSync(gz).size;
      logEvent("snapshot_extract_started", { bytes: compressedSize });
      let extractedInput = 0;
      let lastExtractPercent = 0;
      const extractMeter = new Transform({
        transform(chunk, encoding, callback) {
          extractedInput += chunk.length;
          const percent = compressedSize ? Math.floor((extractedInput / compressedSize) * 100) : 100;
          if ((percent >= lastExtractPercent + 5 || percent === 100)) {
            lastExtractPercent = percent;
            logProgress("Extract", extractedInput, compressedSize, "compressed data read");
          }
          callback(null, chunk);
        },
      });
      await pipeline(fs.createReadStream(gz), extractMeter, zlib.createGunzip(), fs.createWriteStream(this.cacheFile));
      this.snapshotSaved = true;
      this.snapshotRestored = true;
      this.snapshotImportBytes = fs.statSync(this.cacheFile).size;
      logEvent("snapshot_import_completed", { bytes: this.snapshotImportBytes });
    } catch (e) {
      logEvent("snapshot_import_failed", { error: e.message }, true);
      fs.rmSync(this.cacheFile, { force: true });
    } finally {
      fs.rmSync(gz, { force: true });
    }
  }

  /** Export the existing index cache to the configured snapshot channel, then prune older main-index snapshots. This never scans Telegram. */
  async uploadSnapshot() {
    if (!this.cacheFile || !fs.existsSync(this.cacheFile)) return;
    const gz = this.cacheFile + ".gz";
    try {
      const rawBytes = fs.statSync(this.cacheFile).size;
      logEvent("snapshot_export_started", { songs: this.records.size, bytes: rawBytes });
      let compressedInput = 0;
      let lastCompressPercent = 0;
      const meter = new Transform({
        transform(chunk, encoding, callback) {
          compressedInput += chunk.length;
          const percent = Math.min(100, Math.floor((compressedInput / rawBytes) * 100));
          if ((percent >= lastCompressPercent + 5 || percent === 100)) {
            lastCompressPercent = percent;
            logProgress("EXPORT", compressedInput, rawBytes, "compressing");
          }
          callback(null, chunk);
        },
      });
      await pipeline(fs.createReadStream(this.cacheFile), meter, zlib.createGzip(), fs.createWriteStream(gz));
      const compressedBytes = fs.statSync(gz).size;
      logEvent("snapshot_export_ready", { compressedBytes });
      // Upload first so the last known-good snapshot remains available until the new file exists.
      const snapshotCaption = `${SNAP_TAG} ${this.records.size} songs ${new Date().toISOString()}`;
      let lastUploadPercent = 0;
      const peer = this.snapshotPeer || "me";
      const uploaded = await this.client.sendFile(peer, {
        file: gz,
        caption: snapshotCaption,
        forceDocument: true,
        progressCallback: (current, total = compressedBytes) => {
          if (!total) return;
          const percent = Math.min(100, Math.floor((current / total) * 100));
          if ((percent >= lastUploadPercent + 5 || percent === 100)) {
            lastUploadPercent = percent;
            logProgress("UPLOAD", current, total);
          }
        },
      });
      this.snapshotSaved = true;
      const uploadedMessage = Array.isArray(uploaded)
        ? uploaded.find((message) => Number(message?.id) > 0) || uploaded[0]
        : uploaded;
      const uploadedId = Number(uploadedMessage?.id || 0);
      logEvent("snapshot_uploaded", { songs: this.records.size, compressedBytes, messageId: uploadedId || undefined });

      // Require a complete Telegram search before deleting anything. If sendFile did not
      // return a message ID, identify this exact upload by its unique caption; never assume
      // the newest search result is the upload because Telegram search indexing can lag.
      const snapshots = await this.findSnapshots({ strict: true, peer });
      const uploadedByCaption = snapshots.find((message) =>
        message?.media && message.message === snapshotCaption
      );
      const returnedMessageIsExactUpload = uploadedId > 0 &&
        uploadedMessage?.media && uploadedMessage.message === snapshotCaption;
      const keepId = returnedMessageIsExactUpload ? uploadedId : Number(uploadedByCaption?.id || 0);
      if (!keepId) {
        throw new Error("New main-index snapshot could not be verified in the configured snapshot channel; preserving every existing snapshot.");
      }

      const obsoleteIds = [...new Set(snapshots
        .filter((message) => Number(message.id) !== keepId && Number(message.id) > 0)
        .map((message) => Number(message.id)))];
      if (obsoleteIds.length) {
        logEvent("old_snapshots_cleanup_started", { count: obsoleteIds.length, keptMessageId: keepId });
        let deleted = 0;
        try {
          // Telegram delete requests are kept to small batches to avoid oversized RPCs.
          for (let offset = 0; offset < obsoleteIds.length; offset += 100) {
            const batch = obsoleteIds.slice(offset, offset + 100);
            await this.client.deleteMessages(peer, batch, { revoke: true });
            deleted += batch.length;
          }
        } catch (e) {
          logEvent("old_snapshot_cleanup_failed", {
            error: e.message, deleted, count: obsoleteIds.length, keptMessageId: keepId,
          }, true);
          throw e;
        }
        logEvent("old_snapshots_deleted", { count: deleted, keptMessageId: keepId });
      } else {
        logEvent("old_snapshots_deleted", { count: 0, keptMessageId: keepId });
      }
    } finally {
      fs.rmSync(gz, { force: true });
    }
  }

  /**
   * Index every audio post. First run backfills the channel; later runs fetch only
   * messages newer than the last message ID saved for that channel.
   * Popularity, views, reactions, averages and age filters are never applied.
   */
  async indexAll() {
    if (this.indexing) { this.indexAgain = true; logEvent("index_queued", { reason: "another scan is still running" }); return; }
    this.indexing = true;
    this.indexAgain = false;
    const startedAt = Date.now();
    let added = 0;
    let checkedTotal = 0;
    this.scanProgress = { active: true, channel: "", pass: 1, percent: 0, checked: 0, total: 0, message: "Starting incremental audio scan" };
    logEvent("index_started", { channels: this.peers.size, songs: this.records.size, mode: "incremental; new channels use their selected one-time initial mode" });
    try {
      const filters = [new Api.InputMessagesFilterMusic(), new Api.InputMessagesFilterDocument()];
      for (const [peerId, entity] of this.peers) {
        if (!this.peers.has(String(peerId))) continue;
        const title = entity.title || entity.username || String(peerId);
        const previousMaxId = Number(this.maxId.get(String(peerId)) || 0);
        const initialMode = previousMaxId > 0 ? "all" : (this.initialScanModes.get(String(peerId)) || "all");
        let newest = previousMaxId;
        let checked = 0;
        let latestMessageId = 0;
        try {
          const latest = await this.client.getMessages(entity, { limit: 1 });
          latestMessageId = Number(latest?.[0]?.id || 0);
        } catch (e) {
          logEvent("channel_scan_progress_estimate_unavailable", { title, error: e.message }, true);
        }
        const scanSpan = Math.max(1, latestMessageId - previousMaxId);
        let lastPercent = -1;
        const reportProgress = (msgId, pass = 1, force = false) => {
          const percent = latestMessageId > 0
            ? Math.max(0, Math.min(100, Math.floor(((latestMessageId - msgId) / scanSpan) * 100)))
            : 0;
          if (force || percent >= lastPercent + 5) {
            lastPercent = percent;
            this.scanProgress = { active: true, channel: title, pass, percent, checked, total: 0,
              message: pass === 1 && initialMode === "popular" ? "Calculating average views for initial popularity filter" :
                previousMaxId ? "Scanning newly posted audio without filters" : "Building initial audio index" };
            console.log(`[Scan Progress] ${title} · ${percent}% scanned · pass ${pass} · ${checked.toLocaleString()} audio posts processed`);
          }
        };
        this.scanProgress = { active: true, channel: title, pass: 1, percent: 0, checked: 0, total: 0,
          message: initialMode === "popular" && previousMaxId === 0 ? "Calculating average views for initial popularity filter" :
            previousMaxId ? "Checking new audio posts" : "Building initial channel index" };
        logEvent("channel_index_started", { title, mode: previousMaxId ? "new posts only; all audio" : `initial ${initialMode} import`, afterMessageId: previousMaxId });

        let averageViews = 0;
        let postCount = 0;
        if (previousMaxId === 0 && initialMode === "popular") {
          const counted = new Set();
          let viewTotal = 0;
          for (const filter of filters) {
            if (!this.peers.has(String(peerId))) break;
            for await (const msg of this.client.iterMessages(entity, { filter, waitTime: 0.4 })) {
              if (!this.peers.has(String(peerId))) break;
              if (!msg?.id) continue;
              newest = Math.max(newest, Number(msg.id) || 0);
              reportProgress(Number(msg.id) || 0, 1);
              if (counted.has(msg.id) || !this.toRecord(msg, peerId)) continue;
              counted.add(msg.id);
              viewTotal += Math.max(0, Number(msg.views) || 0);
              postCount++;
            }
          }
          averageViews = postCount ? viewTotal / postCount : 0;
          logEvent("channel_popularity_baseline_ready", { title, audioPosts: postCount, averageViews: Math.round(averageViews), rule: "likes > 5 OR views > channel average" });
        }

        const seen = new Set();
        for (const filter of filters) {
          if (!this.peers.has(String(peerId))) break;
          const options = { filter, waitTime: 0.4 };
          if (previousMaxId > 0) options.minId = previousMaxId;
          for await (const msg of this.client.iterMessages(entity, options)) {
            if (!this.peers.has(String(peerId))) break;
            if (!msg?.id || seen.has(msg.id)) continue;
            seen.add(msg.id);
            newest = Math.max(newest, Number(msg.id) || 0);
            reportProgress(Number(msg.id) || 0, initialMode === "popular" && previousMaxId === 0 ? 2 : 1);
            const rec = this.toRecord(msg, peerId);
            if (!rec) continue;
            checked++;
            checkedTotal++;
            if (previousMaxId === 0 && initialMode === "popular") {
              const views = Math.max(0, Number(msg.views) || 0);
              const likes = (msg.reactions?.results || []).reduce((sum, reaction) => sum + Math.max(0, Number(reaction.count) || 0), 0);
              if (!(likes > 5 || views > averageViews)) continue;
              rec.views = views;
              rec.likes = likes;
            }
            if (this.addRecord(rec)) added++;
            if (checked % 100 === 0) {
              await this.cache.backpressure(); // slows only this background scan while memory is unsafe; playback is untouched
              this.scanProgress = { active: true, channel: title, pass: initialMode === "popular" && previousMaxId === 0 ? 2 : 1, percent: 0, checked, total: 0, message: "Indexing eligible audio posts" };
              console.log(`[Scan Progress] ${title} · ${checked.toLocaleString()} audio posts checked · ${this.records.size.toLocaleString()} songs indexed`);
            }
          }
        }

        // If the channel was removed during this scan, do not recreate its records or checkpoint.
        if (!this.peers.has(String(peerId))) {
          logEvent("channel_scan_skipped_removed", { title, peerId });
          continue;
        }
        newest = Math.max(newest, latestMessageId);
        reportProgress(0, initialMode === "popular" && previousMaxId === 0 ? 2 : 1, true);
        this.maxId.set(String(peerId), newest);
        const modeCleared = this.initialScanModes.delete(String(peerId));
        this.indexedOnce = true;
        this.saveCache();
        if (modeCleared || previousMaxId === 0) await this.saveChannels();
        logEvent("channel_checkpoint_saved", { title, checked, songs: this.records.size, afterMessageId: newest, initialMode });
        // Uploading the index is outbound traffic from this server: only do it when there is something new to keep.
        if (this.indexDirty || modeCleared || previousMaxId === 0 || !this.snapshotSaved) {
          try {
            await this.uploadSnapshot();
            this.indexDirty = false;
            logEvent("channel_checkpoint_remote_saved", { title, songs: this.records.size });
          } catch (e) {
            logEvent("channel_checkpoint_remote_save_failed", { title, error: e.message }, true);
          }
        }
        this.scanProgress = { active: true, channel: title, pass: initialMode === "popular" && previousMaxId === 0 ? 2 : 1, percent: 100, checked, total: 0, message: "Channel scan complete" };
        logEvent("channel_index_completed", { title, checked, added, songs: this.records.size,
          mode: previousMaxId ? "new posts only; all audio" : `initial ${initialMode} import`,
          averageViews: initialMode === "popular" && previousMaxId === 0 ? Math.round(averageViews) : undefined });
      }
      this.indexedOnce = true;
      this.saveCache();
      if (this.indexDirty || !this.snapshotSaved) { // per-channel checkpoints above already uploaded their changes
        try { await this.uploadSnapshot(); this.indexDirty = false; }
        catch (e) { logEvent("snapshot_upload_failed", { error: e.message }, true); }
      }
      logEvent("index_completed", { added, removed: 0, checked: checkedTotal, songs: this.records.size, totalBytes: this._bytes, durationMs: Date.now() - startedAt });
      this.scanProgress = { ...this.scanProgress, active: false, percent: 100, message: "Incremental audio index complete" };
    } catch (e) {
      logEvent("index_failed", { songs: this.records.size, error: e.message }, true);
      this.scanProgress = { ...this.scanProgress, active: false, message: `Scan failed: ${e.message}` };
      throw e;
    } finally {
      this.indexing = false;
      if (this.indexAgain) { this.indexAgain = false; queueMicrotask(() => this.indexAll().catch(() => {})); }
    }
  }

  /** The original full scan, kept as the fallback if the cache manager ever throws. */
  searchLocalLegacy(q) {
    const qt = tokens(q);
    if (!qt.length) return [];
    const scored = [];
    const candidates = this.records.matching?.(qt, Math.ceil(qt.length * 0.6)) ?? this.records.values();
    for (const r of candidates) {
      const hit = qt.filter((t) => r.hay.includes(t)).length;
      const strict = hit === qt.length;
      if (!strict && hit < Math.ceil(qt.length * 0.6)) continue;
      const titleN = normalize(r.title);
      const score = (strict ? 100 : 0) + hit * 10 + (titleN === normalize(q) ? 50 : 0) + (qt.every((t) => titleN.includes(t)) ? 20 : 0);
      scored.push([score, r]);
    }
    return scored.sort((a, b) => b[0] - a[0]).slice(0, 25).map((x) => x[1]);
  }

  /** Search the index through Hot -> Warm -> Cold. A cache problem never becomes a search failure. */
  searchLocal(q) {
    try { return this.cache.searchSync(q).rows; } catch (e) { logEvent("cache_search_fallback", { error: e.message }, true); return this.searchLocalLegacy(q); }
  }

  /** A bounded page of index results with a cursor for the next page (no OFFSET). */
  async searchPage(q, { limit, cursor } = {}) {
    try { const r = await this.cache.search(q, { limit, cursor }); return { rows: r.rows, nextCursor: r.nextCursor }; }
    catch (e) { logEvent("cache_search_fallback", { error: e.message }, true); return { rows: this.searchLocalLegacy(q), nextCursor: null }; }
  }

  async search(q, { skipLocal = false } = {}) {
    if (!skipLocal) logEvent("search_local_started", { query: q, songs: this.records.size });
    let rows = skipLocal ? [] : (await this.searchPage(q)).rows;
    if (rows.length) {
      logEvent("search_local_found", { query: q, count: rows.length });
      return rows;
    }
    logEvent("telegram_search_started", { query: q, channels: this.peers.size });
    // Index may be incomplete or stale: ask Telegram's own search, cached 5 min.
    const key = normalize(q);
    const cached = this.liveCache.get(key);
    if (cached && Date.now() - cached.at < 300_000) {
      const cachedRows = cached.ids.map(i => this.records.get(i)).filter(Boolean);
      logEvent(cachedRows.length ? "search_cache_hit" : "search_cache_miss", { query: q, count: cachedRows.length });
      return cachedRows;
    }
    // Search every channel at once (at most LIVE_SEARCH_CONCURRENCY in flight). Each channel only
    // collects its own records; they are merged below in this.peers order, so the result order and
    // the duplicate rule are the same as when the channels were searched one after another.
    const peers = [...this.peers];
    const outcomes = await mapSettled(peers, LIVE_SEARCH_CONCURRENCY, async ([peerId, entity]) => {
      const recs = [];
      for await (const msg of this.client.iterMessages(entity, { search: q, filter: new Api.InputMessagesFilterMusic(), limit: 10 })) {
        const rec = this.toRecord(msg, peerId);
        if (rec) recs.push(rec);
      }
      return recs;
    });
    const found = [];
    let failed = 0, firstError = null;
    outcomes.forEach((o, i) => {
      if (o.status === "rejected") {
        // A FLOOD_WAIT is logged like any other failure and not retried within this request.
        failed++; firstError ??= o.reason;
        const entity = peers[i][1];
        logEvent("telegram_search_failed", { query: q, channel: entity.title || entity.username || peers[i][0], error: o.reason?.message || String(o.reason) }, true);
        return;
      }
      for (const rec of o.value) {
        this.addRecord(rec, false);
        const id = this.keptCopy(rec)?.id;
        if (id && !found.includes(id)) found.push(id);
      }
    });
    if (peers.length && failed === peers.length) throw firstError; // every channel failed: same as a total failure before
    if (failed) {
      // A partial answer is returned but never remembered for 5 minutes.
      logEvent(found.length ? "telegram_search_found" : "telegram_search_not_found", { query: q, count: found.length });
      return found.map((i) => this.records.get(i)).filter(Boolean);
    }
    setBounded(this.liveCache, key, { ids: found, at: Date.now() }, LIVE_CACHE_MAX);
    logEvent(found.length ? "telegram_search_found" : "telegram_search_not_found", { query: q, count: found.length });
    return found.map((i) => this.records.get(i)).filter(Boolean);
  }

  /** Known record, or rebuilt from the id after a restart (ids are `<peerId>_<msgId>`). */
  async get(id) {
    const known = this.cache.lookup(id);
    if (known || !this.ready) return known || null;
    const m = /^(-?\d+)_(\d+)$/.exec(id);
    const entity = m && this.peers.get(m[1]);
    if (!entity) return null;
    const [msg] = await this.client.getMessages(entity, { ids: [Number(m[2])] });
    const rec = this.toRecord(msg, m[1]);
    if (rec) this.addRecord(rec);
    if (rec && msg?.media) setBounded(this.msgCache, rec.id, { msg, at: Date.now() }, MSG_CACHE_MAX); // playback needs this same message next
    logEvent(rec ? "track_record_resolved" : "track_record_not_found", { trackId: id });
    // An old link to a removed duplicate is answered with the copy that was kept.
    return rec && this.keptCopy(rec);
  }

  /**
   * What the delivery service needs to find this track's message with its own Telegram session:
   * chat type, id and access hash. No file reference and no session data.
   */
  peerRef(rec) {
    const e = this.peers.get(String(rec.peerId));
    if (!e) return null;
    const id = String(e.id);
    switch (e.className) {
      case "Channel":
      case "ChannelForbidden":
        return { t: "channel", id, h: String(e.accessHash), ...(e.username ? { u: e.username } : {}) };
      case "Chat":
      case "ChatForbidden":
        return { t: "chat", id };
      case "User":
        return { t: "user", id, h: String(e.accessHash) };
      default:
        return null;
    }
  }

  /** Fresh message each time: file references expire. Cached 10 min; concurrent lookups for one track share a request. */
  async message(rec) {
    const c = this.msgCache.get(rec.id);
    if (c && Date.now() - c.at < 600_000) return c.msg;
    const open = this.msgInflight.get(rec.id);
    if (open) return open;
    const run = (async () => {
      let msg;
      try {
        [msg] = await this.client.getMessages(this.peers.get(rec.peerId), { ids: [rec.msgId] });
        if (!msg?.media) throw new Error("Telegram message no longer contains audio");
      } catch (e) {
        logEvent("stream_message_failed", { title: rec.title, error: e.message }, true);
        throw e;
      }
      logEvent("stream_message_loaded", { title: rec.title, size: rec.size });
      setBounded(this.msgCache, rec.id, { msg, at: Date.now() }, MSG_CACHE_MAX);
      return msg;
    })().finally(() => this.msgInflight.delete(rec.id));
    this.msgInflight.set(rec.id, run);
    return run;
  }

  /**
   * Cold start: right after a search, load the Telegram message (and open the data-centre connection) for the top
   * results in the background, so tapping one starts with a single Telegram round trip. Bounded: top 3, at most one
   * batch every 1.5 s, nothing already cached, failures ignored.
   */
  prewarm(rows, limit = 3) {
    if (!this.ready || !Array.isArray(rows)) return;
    const now = Date.now();
    if (now - this.lastPrewarm < 1500) return;
    this.lastPrewarm = now;
    for (const rec of rows.slice(0, limit)) {
      const c = this.msgCache.get(rec.id);
      if (!rec.peerId || (c && now - c.at < 300_000)) continue;
      this.message(rec).then((msg) => { this.client.getSender(utils.getFileInfo(msg.media).dcId).catch(() => {}); }).catch(() => {});
    }
  }

  /**
   * One Telegram chunk. Identical requests in flight share one download, and recently fetched chunks are reused for a
   * short time, so overlapping player ranges and two listeners on the same song cost one Telegram request.
   */
  chunk(rec, ctx, off) {
    const key = rec.id + ":" + off, hit = this.chunkCache.get(key);
    if (hit && Date.now() - hit.at < CHUNK_TTL_MS) return hit.promise;
    const promise = this.fetchChunk(rec, ctx, off);
    setBounded(this.chunkCache, key, { promise, at: Date.now() }, CHUNK_CACHE_MAX);
    promise.catch(() => { if (this.chunkCache.get(key)?.promise === promise) this.chunkCache.delete(key); });
    return promise;
  }

  async fetchChunk(rec, ctx, off) {
    let lastError, refreshed = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await this.client.invokeWithSender(
          new Api.upload.GetFile({ location: ctx.info.location, offset: bigInt(off), limit: REQ }), ctx.sender);
        return res.bytes;
      } catch (e) {
        lastError = e;
        if (e.newDc) {
          logEvent("telegram_file_dc_changed", { title: rec.title, dc: e.newDc });
          try { ctx.sender = await this.client.getSender(e.newDc); } catch (senderError) { lastError = senderError; }
        } else if (!refreshed && /FILE_REFERENCE/.test(String(e.errorMessage || e.message))) {
          // Expired file reference: reload the message once and carry on, instead of failing the stream.
          refreshed = true; attempt--;
          this.msgCache.delete(rec.id);
          try { ctx.info = utils.getFileInfo((await this.message(rec)).media); } catch (refreshError) { lastError = refreshError; break; }
        } else if (attempt < 3) {
          logEvent("telegram_file_chunk_retry", { title: rec.title, offset: off, attempt, error: e.message });
          await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
          try {
            if (!this.client.connected) await this.client.connect();
            ctx.sender = await this.client.getSender(ctx.info.dcId);
          } catch (reconnectError) { lastError = reconnectError; }
        }
      }
    }
    logEvent("telegram_file_chunk_failed", { title: rec.title, offset: off, error: lastError.message }, true);
    this.msgCache.delete(rec.id); // stale file reference: next request refetches the message
    throw lastError;
  }

  /**
   * Inclusive byte range [start, end] of the original file, no transcoding. Chunks are fetched ahead of the listener
   * (about 12 s of audio, bounded) and only as playback advances, so a song is never downloaded in full unless it is played.
   */
  async *stream(id, start, end) {
    const rec = this.cache.peek(id);
    if (!rec) return;
    const msg = await this.message(rec);
    const ctx = { info: utils.getFileInfo(msg.media), sender: null };
    ctx.sender = await this.client.getSender(ctx.info.dcId);
    const bytesPerSec = rec.duration > 0 && rec.size > 0 ? rec.size / rec.duration : 0;
    const ahead = bytesPerSec ? Math.min(READ_AHEAD_MAX, Math.max(READ_AHEAD_MIN, Math.ceil((bytesPerSec * READ_AHEAD_SECONDS) / REQ))) : READ_AHEAD_DEFAULT;
    const first = start - (start % REQ);
    const pending = [];
    let next = first;
    const fill = () => {
      while (next <= end && pending.length <= ahead) {
        const off = next, p = this.chunk(rec, ctx, off);
        p.catch(() => {}); // a read-ahead the listener never reaches must not become an unhandled rejection
        pending.push({ off, p });
        next += REQ;
      }
    };
    try {
      fill();
      while (pending.length) {
        const { off, p } = pending.shift();
        const buf = await p;
        fill(); // keep the window full as playback advances
        if (!buf?.length) return;
        const from = Math.max(start - off, 0);
        const to = Math.min(end - off + 1, buf.length);
        if (to > from) yield buf.subarray(from, to);
        if (buf.length < REQ) return;
      }
    } finally { pending.length = 0; }
  }
}