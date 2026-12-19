// Temporary addons: independent, revocable, limited copies of the addon that can be handed to guests.
//
// Security model
//   * The URL token is 256 random bits. Only its SHA-256 is stored, so a leaked state file cannot be turned into
//     working URLs. The token is shown once, at creation or regeneration.
//   * The public addon id is unrelated to the token and is never part of any URL a guest sees.
//   * Nothing from the main addon (secret, Telegram, Deplexo, Render) is read or written by this module.
//
// Bandwidth model (see `mode`)
//   measured   - Render serves the audio itself, so every byte written to the guest is counted.
//   estimated  - Deplexo serves the audio. Deplexo only reports process-wide counters, so each stream link that is
//                issued is charged the file's full size up front. This is conservative for tracks that are not
//                finished and cannot see re-downloads made with an already issued link.
//
// Persistence: `persist(json)` / `load()` are injected (Telegram Saved Messages in production). Writes are debounced
// and flushed immediately for create / terminate / regenerate. If the saved state cannot be read at startup the store
// fails closed and never writes, so an empty state can never overwrite real usage.
import crypto from "node:crypto";

export const STATE_VERSION = 1;
const DAY = 86_400_000;
export const LIMITS = {
  nameMax: 60,
  maxAddons: 200,
  minBandwidth: 1_000_000, // 1 MB
  maxBandwidth: 10 * 1024 ** 4, // 10 TiB
  maxDeviceLimit: 50,
  maxLifetimeMs: 5 * 365 * DAY,
  maxDevicesTracked: 100,
  deviceForgetMs: 30 * DAY,
};

export class TempAddonError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const newToken = () => crypto.randomBytes(32).toString("base64url");
const newId = () => `ta_${crypto.randomBytes(6).toString("hex")}`;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function parseBandwidthBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < LIMITS.minBandwidth || n > LIMITS.maxBandwidth) {
    throw new TempAddonError("bad_bandwidth", "Bandwidth allowance must be between 1 MB and 10 TB");
  }
  return Math.floor(n);
}

export class TempAddonStore {
  constructor({ now = Date.now, persist = null, load = null, deviceSalt = "", mode = "estimated", activeWindowMs = 10 * 60_000, saveDebounceMs = 15_000, log = () => {} } = {}) {
    this.now = now;
    this.persist = persist;
    this.loadFn = load;
    this.salt = String(deviceSalt || crypto.randomBytes(16).toString("hex"));
    this.mode = mode; // "measured" | "estimated"
    this.activeWindowMs = activeWindowMs;
    this.saveDebounceMs = saveDebounceMs;
    this.log = log;
    this.addons = new Map(); // id -> record
    this.byToken = new Map(); // sha256(token) -> id
    this.settings = {};
    this.state = "new"; // new | ready | failed
    this.loadError = null;
    this.dirty = false;
    this.timer = null;
    this.saving = null;
    this.streams = new Map(); // id -> Set<() => void>  (live measured streams, so Terminate can cut them)
  }

  get ready() { return this.state === "ready"; }

  async init() {
    if (this.state === "ready") return;
    try {
      const raw = this.loadFn ? await this.loadFn() : null;
      if (raw) this.#hydrate(typeof raw === "string" ? JSON.parse(raw) : raw);
      this.state = "ready";
      this.loadError = null;
    } catch (e) {
      this.state = "failed"; // fail closed: never overwrite saved usage with an empty state
      this.loadError = e.message;
      this.log("temp_addons_load_failed", { error: e.message });
      throw e;
    }
  }

  #hydrate(s) {
    if (!s || s.v !== STATE_VERSION || typeof s.addons !== "object") throw new Error("unrecognised temporary addon state");
    this.settings = s.settings && typeof s.settings === "object" ? s.settings : {};
    for (const a of Object.values(s.addons)) {
      if (!a?.id) continue;
      a.devices = a.devices && typeof a.devices === "object" ? a.devices : {};
      this.addons.set(a.id, a);
      if (a.tokenHash) this.byToken.set(a.tokenHash, a.id);
    }
  }

  snapshot() {
    return JSON.stringify({ v: STATE_VERSION, savedAt: this.now(), settings: this.settings, addons: Object.fromEntries(this.addons) });
  }

  #markDirty({ immediate = false } = {}) {
    this.dirty = true;
    if (!this.persist || !this.ready) return;
    if (immediate) { this.flush().catch((e) => this.log("temp_addons_save_failed", { error: e.message })); return; }
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush().catch((e) => this.log("temp_addons_save_failed", { error: e.message })); }, this.saveDebounceMs);
    this.timer.unref?.();
  }

  /** Write pending changes now. Safe to call repeatedly; used on shutdown. */
  async flush() {
    if (!this.persist || !this.ready) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    while (this.saving) await this.saving.catch(() => {});
    if (!this.dirty) return;
    this.dirty = false;
    this.saving = Promise.resolve(this.persist(this.snapshot())).catch((e) => { this.dirty = true; throw e; });
    try { await this.saving; } finally { this.saving = null; }
  }

  // ---- status ---------------------------------------------------------------------------------------------------
  statusOf(a, at = this.now()) {
    if (a.terminatedAt) return "terminated";
    if (a.expiresAt !== null && a.expiresAt !== undefined && at >= a.expiresAt) return "expired";
    if (a.bandwidthLimit !== null && a.bytesUsed >= a.bandwidthLimit) return "exhausted";
    return "active";
  }

  #activeDevices(a, at = this.now()) {
    let n = 0;
    for (const d of Object.values(a.devices)) if (at - d[1] <= this.activeWindowMs) n++;
    return n;
  }

  view(a, { devices = false } = {}) {
    const at = this.now();
    const remaining = a.bandwidthLimit === null ? null : Math.max(0, a.bandwidthLimit - a.bytesUsed);
    const out = {
      id: a.id,
      name: a.name,
      status: this.statusOf(a, at),
      createdAt: a.createdAt,
      expiresAt: a.expiresAt,
      service: a.service || "bitchord",
      resourceMode: a.resourceMode || "limited",
      terminatedAt: a.terminatedAt || null,
      tokenRegeneratedAt: a.tokenRegeneratedAt || null,
      bandwidth: {
        limit: a.bandwidthLimit,
        used: a.bytesUsed,
        remaining,
        percent: a.bandwidthLimit ? Math.min(100, Math.round((a.bytesUsed / a.bandwidthLimit) * 1000) / 10) : null,
        mode: this.mode,
      },
      requests: { streams: a.streamRequests, successful: a.streamOk, failed: a.streamFailed },
      lastActivityAt: a.lastActivityAt || null,
      devices: {
        limit: a.deviceLimit,
        active: this.#activeDevices(a, at),
        unique: a.uniqueDevices,
        lastConnectionAt: a.lastConnectionAt || null,
        activeWindowMinutes: Math.round(this.activeWindowMs / 60_000),
        accuracy: "approximate: devices are told apart by a salted hash of network address and app identity",
      },
    };
    if (devices) {
      out.devices.list = Object.entries(a.devices)
        .sort((x, y) => y[1][1] - x[1][1])
        .map(([h, d], i) => ({ label: `Device ${h.slice(0, 4)}`, firstSeen: d[0], lastSeen: d[1], active: at - d[1] <= this.activeWindowMs, n: i + 1 }));
    }
    return out;
  }

  list() {
    return [...this.addons.values()].sort((x, y) => y.createdAt - x.createdAt).map((a) => this.view(a));
  }

  summary() {
    const s = { total: 0, active: 0, expired: 0, exhausted: 0, terminated: 0, bytesUsed: 0, connectedDevices: 0, mode: this.mode, nearestExpiryAt: null, latestCreatedAt: null, latestName: null, monthBytesUsed: null };
    const at = this.now();
    for (const a of this.addons.values()) {
      s.total++;
      const st = this.statusOf(a, at);
      s[st]++;
      s.bytesUsed += a.bytesUsed;
      if (!a.terminatedAt) s.connectedDevices += this.#activeDevices(a, at);
      // Read-only extras for the Overview card, taken from records already in memory (no new counters).
      if (st === "active" && a.expiresAt && (s.nearestExpiryAt === null || a.expiresAt < s.nearestExpiryAt)) s.nearestExpiryAt = a.expiresAt;
      if (s.latestCreatedAt === null || a.createdAt > s.latestCreatedAt) { s.latestCreatedAt = a.createdAt; s.latestName = a.name; }
    }
    // monthBytesUsed stays null: only lifetime byte counters are stored, so a monthly figure would have to be invented.
    return s;
  }

  get(id) {
    const a = this.addons.get(String(id));
    if (!a) throw new TempAddonError("not_found", "Temporary addon not found", 404);
    return a;
  }

  // ---- lifecycle ------------------------------------------------------------------------------------------------
  create({ name, expiresAt, bandwidthBytes, deviceLimit = 0, service = "bitchord", resourceMode = "limited", noExpiry = false }) {
    this.#requireReady();
    if (this.addons.size >= LIMITS.maxAddons) throw new TempAddonError("too_many", `At most ${LIMITS.maxAddons} temporary addons can be stored; delete old ones first`);
    const cleanName = String(name ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
    if (!cleanName || cleanName.length > LIMITS.nameMax) throw new TempAddonError("bad_name", `Name is required (max ${LIMITS.nameMax} characters)`);
    const at = this.now();
    if (!["bitchord", "mochy", "lastwave", "eclipse", "revera"].includes(service)) throw new TempAddonError("bad_service", "Service must be BitChord, Mochy, LastWave, Eclipse or Revera");
    if (!["limited", "full"].includes(resourceMode)) throw new TempAddonError("bad_resource_mode", "Resource mode must be limited or full");
    const permanent = noExpiry === true;
    const exp = permanent ? null : (typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt));
    if (!permanent && (!Number.isFinite(exp) || exp <= at)) throw new TempAddonError("bad_expiry", "Expiration must be a valid date in the future");
    if (!permanent && exp - at > LIMITS.maxLifetimeMs) throw new TempAddonError("bad_expiry", "Expiration is too far in the future (max 5 years)");
    const limit = resourceMode === "full" ? null : parseBandwidthBytes(bandwidthBytes);
    const dev = resourceMode === "full" ? 0 : Number(deviceLimit || 0);
    if (!Number.isInteger(dev) || dev < 0 || dev > LIMITS.maxDeviceLimit) throw new TempAddonError("bad_devices", `Device limit must be 0 (unlimited) to ${LIMITS.maxDeviceLimit}`);
    const token = newToken();
    const a = {
      id: newId(), name: cleanName, tokenHash: sha256(token), createdAt: at, expiresAt: exp,
      service, resourceMode, bandwidthLimit: limit, deviceLimit: dev, bytesUsed: 0, streamRequests: 0, streamOk: 0, streamFailed: 0,
      lastActivityAt: 0, lastConnectionAt: 0, uniqueDevices: 0, devices: {}, terminatedAt: 0, tokenRegeneratedAt: 0,
    };
    this.addons.set(a.id, a);
    this.byToken.set(a.tokenHash, a.id);
    this.#markDirty({ immediate: true });
    return { addon: this.view(a), token };
  }

  regenerateToken(id) {
    this.#requireReady();
    const a = this.get(id);
    if (a.terminatedAt) throw new TempAddonError("terminated", "A terminated addon cannot be given a new token", 409);
    if (a.tokenHash) this.byToken.delete(a.tokenHash);
    const token = newToken();
    a.tokenHash = sha256(token);
    a.tokenRegeneratedAt = this.now();
    this.byToken.set(a.tokenHash, a.id);
    this.#cutStreams(a.id);
    this.#markDirty({ immediate: true });
    return { addon: this.view(a), token };
  }

  terminate(id) {
    this.#requireReady();
    const a = this.get(id);
    if (!a.terminatedAt) {
      a.terminatedAt = this.now();
      if (a.tokenHash) this.byToken.delete(a.tokenHash);
      a.tokenHash = null;
      this.#cutStreams(a.id);
      this.#markDirty({ immediate: true });
    }
    return this.view(a);
  }

  /** Remove a record entirely (history is lost). Only terminated / expired / exhausted addons can be deleted. */
  remove(id) {
    this.#requireReady();
    const a = this.get(id);
    if (this.statusOf(a) === "active") throw new TempAddonError("still_active", "Terminate the addon before deleting it", 409);
    this.addons.delete(a.id);
    this.#markDirty({ immediate: true });
  }

  setSetting(key, value) { this.#requireReady(); this.settings[key] = value; this.#markDirty({ immediate: true }); }

  #requireReady() {
    if (!this.ready) throw new TempAddonError("unavailable", "Temporary addon storage is not available yet", 503);
  }

  // ---- request path -----------------------------------------------------------------------------------------------
  /**
   * Resolve a URL token. Revoked, regenerated and unknown tokens are indistinguishable ("unknown").
   * Returns { ok:true, addon } or { ok:false, reason: "unavailable"|"unknown"|"expired"|"exhausted" }.
   */
  authenticate(token) {
    if (!this.ready) return { ok: false, reason: "unavailable" };
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return { ok: false, reason: "unknown" };
    const id = this.byToken.get(sha256(token));
    const a = id && this.addons.get(id);
    if (!a || a.terminatedAt) return { ok: false, reason: "unknown" };
    const st = this.statusOf(a);
    if (st === "expired" || st === "exhausted") return { ok: false, reason: st, addon: a };
    return { ok: true, addon: a };
  }

  /** Register a request from a device. Returns false when a new device would exceed the device limit. */
  touchDevice(a, ip, userAgent) {
    const at = this.now();
    const hash = crypto.createHmac("sha256", this.salt).update(`${a.id}\n${ip || ""}\n${String(userAgent || "").slice(0, 200)}`).digest("hex").slice(0, 16);
    const known = a.devices[hash];
    if (!known && a.deviceLimit > 0 && this.#activeDevices(a, at) >= a.deviceLimit) return false;
    if (known) known[1] = at;
    else {
      a.devices[hash] = [at, at];
      a.uniqueDevices++;
      this.#pruneDevices(a, at);
    }
    a.lastConnectionAt = at;
    a.lastActivityAt = at;
    this.#markDirty();
    return true;
  }

  #pruneDevices(a, at) {
    const entries = Object.entries(a.devices);
    for (const [h, d] of entries) if (at - d[1] > LIMITS.deviceForgetMs) delete a.devices[h];
    const left = Object.entries(a.devices);
    if (left.length > LIMITS.maxDevicesTracked) {
      left.sort((x, y) => x[1][1] - y[1][1]);
      for (const [h] of left.slice(0, left.length - LIMITS.maxDevicesTracked)) delete a.devices[h];
    }
  }

  /**
   * Estimated mode: charge one issued stream link. Synchronous check-and-add, so concurrent requests cannot
   * both pass on the same remaining quota. Rejects a track that does not fit in what is left.
   */
  chargeGrant(a, sizeBytes) {
    const size = Math.max(0, Number(sizeBytes) || 0);
    a.streamRequests++;
    if (a.bandwidthLimit !== null && a.bytesUsed + size > a.bandwidthLimit) {
      a.streamFailed++;
      this.#markDirty();
      return { ok: false, reason: "quota" };
    }
    a.bytesUsed += size;
    a.streamOk++;
    a.lastActivityAt = this.now();
    this.#markDirty();
    return { ok: true };
  }

  /** Seconds a Deplexo link for this addon may live: never past the addon's own expiry. */
  linkTtlSeconds(a, ceilingSeconds) {
    if (a.expiresAt === null || a.expiresAt === undefined) return ceilingSeconds;
    const left = Math.floor((a.expiresAt - this.now()) / 1000);
    return Math.max(30, Math.min(ceilingSeconds, left));
  }

  // ---- measured streaming (Render serves the bytes) ------------------------------------------------------------
  beginStream(a, cut) {
    a.streamRequests++;
    let set = this.streams.get(a.id);
    if (!set) this.streams.set(a.id, (set = new Set()));
    set.add(cut);
    return () => { set.delete(cut); if (!set.size) this.streams.delete(a.id); };
  }

  /** Count delivered bytes. Returns how many of `n` may be sent (the rest would exceed the allowance). */
  addBytes(a, n) {
    const room = a.bandwidthLimit === null ? n : Math.max(0, a.bandwidthLimit - a.bytesUsed);
    const allowed = Math.min(n, room);
    a.bytesUsed += allowed;
    a.lastActivityAt = this.now();
    this.#markDirty();
    return allowed;
  }

  endStream(a, ok) {
    if (ok) a.streamOk++; else a.streamFailed++;
    this.#markDirty();
  }

  rejectStream(a) { a.streamRequests++; a.streamFailed++; this.#markDirty(); }

  #cutStreams(id) {
    const set = this.streams.get(id);
    if (!set) return;
    for (const cut of [...set]) { try { cut(); } catch {} }
    this.streams.delete(id);
  }
}
