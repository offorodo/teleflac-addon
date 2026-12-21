import express from "express";
import { readFile } from "node:fs/promises";
import { mediaAllowed, parseRange, safeEqual, signedQuery, formatInfo, formatBytes } from "./util.js";
import { sealToken } from "./token.js";
import { createSync, createRenderFetchers, createDeplexoFetchers, describeShape } from "./telemetry.js";
import crypto from "node:crypto";
import path from "node:path";
import { TempAddonStore, TempAddonError } from "./temp-addons.js";
import { CapacityEstimator } from "./capacity.js";
import { TEMP_UI } from "./temp-ui.js";
import { CACHE_UI } from "./cache-ui.js";
import { LAYOUT_UI, arrangeManager } from "./layout-ui.js";
import { BACKUP_UI } from "./backup/ui.js";
import { mountBackupRoutes } from "./backup/routes.js";
import { activity, recordActivity as addActivityEvent } from "./activity.js";
import { createDeplexoRuntimeLogPoller } from "./deplexo-logs.js";

const TEMP_TAG = "teleflac-temp-v1"; // Saved Messages document holding temporary addon state
const TEMP_LINK_CEILING_SECONDS = Number(process.env.TEMP_STREAM_TTL) >= 60 ? Number(process.env.TEMP_STREAM_TTL) : 3600;

const KNOWN_AUDIO_FORMATS = new Set(["flac","aac","wav","mp3","opus","m4a","ogg","wma","aif","aiff"]);
const managerFormat = (rec) => {
  const ext = String(formatInfo(rec.fileName, rec.mime).ext || "").toLowerCase();
  return KNOWN_AUDIO_FORMATS.has(ext) ? ext : "other";
};
 
/**
 * source must implement:
 *   ready: boolean, size: number
 *   search(q): Promise<Record[]>
 *   get(id): Promise<Record|null>
 *   stream(id, start, end): AsyncIterable<Buffer>   (inclusive byte range)
 * Record: { id, title, artist, duration, fileName, mime, size }
 *
 * secret set   -> routes live under /<secret>/...            (private link)
 * secret empty -> routes are open at /manifest.json, /search, /stream/:id   (OPEN_ACCESS=1)
 */
export function createApp(source, { secret, mediaSecret, publicUrl, version = "1.0.0", delivery = null, deplexoApi = null, telemetry: telemetryOptions = {}, temp: tempOptions = {} }) {
  if (process.env.DATA_DIR) activity.file = path.join(process.env.DATA_DIR, "activity-v1.json");
  activity.load();
  // delivery = { url, key, ttl }: audio is served by another host and this process never sends audio bytes.
  const renderApiConfig = { token: (process.env.RENDER_API_KEY || "").trim(), serviceId: (process.env.RENDER_SERVICE_ID || "srv-dcf0cu5g1s2s7390ebi0").trim(), ownerId: (process.env.RENDER_OWNER_ID || "tea-dcdeinc9v7es73be6jgg").trim() };
  const deliveryUrl = (rec, ttl = delivery.ttl) => {
    const p = source.peerRef?.(rec);
    if (!p) return null;
    const token = sealToken(delivery.key, { p, m: Number(rec.msgId), z: Number(rec.size), c: rec.mime || "", t: rec.title || rec.fileName || "Unknown track", a: rec.artist || "" }, ttl);
    source.cache?.grant?.(rec); // remembered only to attribute Deplexo's own finished-stream report; no change to the link or protocol
    return `${delivery.url}/a/${token}`;
  };
  const app = express();
  app.set("trust proxy", true);
  app.disable("x-powered-by");
  const traffic = { startedAt: Date.now(), streamRequests: 0, completedStreams: 0, interruptedStreams: 0, bytesServed: 0, searchRequests: 0, uniqueTrackIds: new Set(), recent: [] };
  let cpuPrevious = { usage: process.cpuUsage(), at: process.hrtime.bigint() };
  const readCgroupNumber = async (path) => {
    try { const value = (await readFile(path, "utf8")).trim(); return value === "max" ? null : Number(value); }
    catch { return null; }
  };
  const runtimeResources = async () => {
    const now = process.hrtime.bigint();
    const usage = process.cpuUsage();
    const elapsedUs = Number(now - cpuPrevious.at) / 1000;
    const cpuUs = (usage.user - cpuPrevious.usage.user) + (usage.system - cpuPrevious.usage.system);
    cpuPrevious = { usage, at: now };
    const cpuPercent = elapsedUs > 0 ? Math.max(0, cpuUs / elapsedUs * 100) : null;
    const [memoryCurrent, memoryMax, cpuMax] = await Promise.all([
      readCgroupNumber("/sys/fs/cgroup/memory.current"),
      readCgroupNumber("/sys/fs/cgroup/memory.max"),
      readFile("/sys/fs/cgroup/cpu.max", "utf8").catch(() => "")
    ]);
    let cpuLimitCores = null;
    const parts = String(cpuMax).trim().split(/\s+/);
    if (parts.length === 2 && parts[0] !== "max") {
      const quota = Number(parts[0]), period = Number(parts[1]);
      if (quota > 0 && period > 0) cpuLimitCores = quota / period;
    }
    const memory = process.memoryUsage();
    return {
      cpuPercent: cpuPercent === null ? null : Number(cpuPercent.toFixed(2)),
      cpuLimitCores,
      cpuLimitPercent: cpuPercent === null || !cpuLimitCores ? null : Number((cpuPercent / cpuLimitCores).toFixed(2)),
      memoryUsedBytes: memoryCurrent ?? memory.rss,
      memoryLimitBytes: memoryMax,
      memoryPercent: memoryCurrent != null && memoryMax ? Number((memoryCurrent / memoryMax * 100).toFixed(2)) : null,
      processRssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      scope: memoryCurrent != null ? "container" : "process",
      sampledAt: new Date().toISOString()
    };
  };
  const recordActivity = (type, details = {}) => {
    traffic.recent.unshift({ type, at: new Date().toISOString(), ...details });
    if (traffic.recent.length > 20) traffic.recent.length = 20;
  };
  app.use(express.json({ limit: "1mb" }));
  const EVENT_LABELS = {
    search_started: "Search Started",
    search_found: "Search Found",
    search_not_found: "Search Not Found",
    search_error: "Search Failed",
    service_not_ready: "Service Not Ready",
    playback_started: "Streaming",
    playback_completed: "Stream Completed",
    playback_interrupted: "Stream Interrupted",
    playback_rejected: "Stream Rejected",
    playback_not_found: "Track Not Found",
    playback_head_checked: "Stream Probe",
    playback_error: "Stream Failed",
    stream_info_requested: "Stream Ready",
    stream_info_not_found: "Stream Track Missing",
    channel_management_started: "Channel Management Started",
    channel_management_result: "Channel Manager",
    track_lookup_failed: "Track Lookup Failed",
    request_failed: "Request Failed",
    channel_add_failed: "Channel Add Failed",
  };
  // A Telegram hiccup mid-song resumes from the byte already delivered (twice at most) instead of cutting playback off.
  const streamResumable = async function* (rec, start, end, isClosed) {
    let sent = 0;
    for (let attempt = 0; ; attempt++) {
      try { for await (const c of source.stream(rec.id, start + sent, end)) { sent += c.length; yield c; } return; }
      catch (e) {
        if (isClosed() || attempt >= 2 || start + sent > end) throw e;
        log("playback_resumed", { title: rec.title, artist: rec.artist, resumedAt: start + sent, attempt: attempt + 1, error: e.message });
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
  };
  const log = (event, details = {}, error = false) => {
    const label = EVENT_LABELS[event] || event.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
    const track = [details.title, details.artist].filter(Boolean).join(" — ");
    const parts = [];
    if (track) parts.push(track);
    if (details.query) parts.push(`query "${details.query}"`);
    if (details.count !== undefined) parts.push(`${Number(details.count).toLocaleString()} tracks`);
    if (details.size !== undefined) parts.push(formatBytes(details.size));
    if (details.bytesSent !== undefined) parts.push(`sent ${formatBytes(details.bytesSent)}`);
    if (details.expectedBytes !== undefined) parts.push(`expected ${formatBytes(details.expectedBytes)}`);
    if (details.range) parts.push(`range ${details.range}`);
    if (details.method && details.method !== "GET") parts.push(details.method);
    if (details.reason) parts.push(String(details.reason));
    if (details.status !== undefined) parts.push(`HTTP ${details.status}`);
    if (details.added !== undefined) parts.push(details.added ? "added" : "already configured");
    if (details.ref) parts.push(String(details.ref));
    if (details.format) parts.push(String(details.format).toUpperCase());
    if (details.quality) parts.push(String(details.quality));
    if (details.error) parts.push(String(details.error));
    const line = `[${label}]${parts.length ? " · " + parts.join(" · ") : ""}`;
    (error ? console.error : console.log)(line);
    addActivityEvent("app", event, details, error);
    if (["search_found","search_not_found","playback_started","playback_completed","playback_interrupted","playback_error"].includes(event)) recordActivity(event, { title: details.title, artist: details.artist, query: details.query, bytes: details.bytesSent, status: details.status });
    if (event === "search_found") {
      for (const [i, item] of (details.tracks || []).entries()) {
        console.log(`  ${String(i + 1).padStart(2, " ")}. ${item.title || "Unknown title"} — ${item.artist || "Unknown artist"} · ${formatBytes(item.size || 0)}`);
      }
      if ((details.count || 0) > (details.tracks || []).length) {
        console.log(`  …and ${(details.count - details.tracks.length).toLocaleString()} more result(s)`);
      }
    }
  };
 
  const base = (req) =>
    (publicUrl || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
  let deliveryConnectionState = null;
  const readDeliveryStats = async () => {
    if (!delivery?.url || !delivery?.key) return { configured: false, available: false };
    try {
      const response = await fetch(`${delivery.url}/delivery/stats`, {
        headers: { Authorization: `Bearer ${delivery.key}` },
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (deliveryConnectionState !== "ok" && deliveryConnectionState !== null) addActivityEvent("delivery", "delivery_connection_restored", {});
      deliveryConnectionState = "ok";
      return { configured: true, available: true, ...data };
    } catch (error) {
      const message = error.name === "TimeoutError" ? "Delivery metrics timed out" : error.message;
      if (deliveryConnectionState !== "error") addActivityEvent("delivery", "delivery_connection_failed", { error: message }, true);
      deliveryConnectionState = "error";
      return { configured: true, available: false, error: message };
    }
  };
  // The cache manager shares the dashboard's single-flight reader, so there is one /delivery/stats request in flight at most.
  source.cache?.attachDelivery?.(async () => { const v = await cachedDeliveryStats(); return v.available && (v.ageMs ?? 0) < 10_000 ? v : null; });
  // Provider-reported usage. Local audio counters are never an input to any of these (see src/telemetry.js).
  const providerFetch = (...args) => (telemetryOptions.fetchImpl || globalThis.fetch)(...args);
  const allowanceGb = Number(process.env.RENDER_BANDWIDTH_ALLOWANCE_GB);
  const renderFetchers = createRenderFetchers({ token: renderApiConfig.token, serviceId: renderApiConfig.serviceId, allowanceBytes: (allowanceGb > 0 ? allowanceGb : 5) * 1e9, fetchImpl: providerFetch });
  const loggedShapes = new Set();
  const deplexoFetchers = createDeplexoFetchers({
    token: deplexoApi?.token, appId: deplexoApi?.appId, fetchImpl: providerFetch,
    allowanceBytes: (Number(process.env.DEPLEXO_BANDWIDTH_ALLOWANCE_GIB) > 0 ? Number(process.env.DEPLEXO_BANDWIDTH_ALLOWANCE_GIB) : 100) * 1024 ** 3,
    cpuLimitCores: Number(process.env.DEPLEXO_CPU_LIMIT_VCPU) > 0 ? Number(process.env.DEPLEXO_CPU_LIMIT_VCPU) : 0.25,
    onRaw: (name, raw) => {
      if (!telemetryOptions.logResults || loggedShapes.has(name)) return;
      loggedShapes.add(name);
      console.log(`[Telemetry] Deplexo ${name} response fields · ${describeShape(raw).join(" | ")}`);
    },
  });
  const renderConfigured = { configured: Boolean(renderApiConfig.token), notConfigured: "Set RENDER_API_KEY in Render environment variables" };
  const deplexoConfigured = { configured: Boolean(deplexoApi?.token && deplexoApi?.appId), notConfigured: "Set DEPLEXO_TOKEN and DEPLEXO_APP_ID in Render environment variables" };
  const deplexoRuntimeLogs = createDeplexoRuntimeLogPoller({ token: deplexoApi?.token, appId: deplexoApi?.appId, fetchImpl: providerFetch });
  let deplexoLogsUnavailable = false;
  const importDeplexoRuntimeLogs = async () => {
    const result = await deplexoRuntimeLogs.poll();
    if (!result.configured || result.skipped) return;
    if (!result.available) {
      if (!deplexoLogsUnavailable) activity.addRaw({ service: "deplexo", category: "system", severity: "warn", title: "Deplexo runtime logs unavailable", message: result.status === 403 ? "The Deplexo API key needs the logs:read permission." : result.error || "The Deplexo runtime log stream could not be read.", action: "Check DEPLEXO_TOKEN, DEPLEXO_APP_ID and the Deplexo API key scopes.", recovery: "attention", event: "deplexo_runtime_logs_unavailable" });
      deplexoLogsUnavailable = true;
      return;
    }
    if (deplexoLogsUnavailable) {
      activity.addRaw({ service: "deplexo", category: "system", severity: "success", title: "Deplexo runtime logs restored", message: "The Deplexo runtime log stream is responding again.", event: "deplexo_runtime_logs_restored" });
      deplexoLogsUnavailable = false;
    }
    for (const line of result.lines) {
      const raw = typeof line === "string" ? line : String(line?.message ?? line?.text ?? line?.log ?? JSON.stringify(line));
      if (!raw.trim()) continue;
      const level = String(line?.level ?? line?.severity ?? (/\b(error|fatal|panic)\b/i.test(raw) ? "error" : /\b(warn|warning)\b/i.test(raw) ? "warn" : "info")).toLowerCase();
      const severity = /error|fatal|panic/.test(level) ? "error" : /warn/.test(level) ? "warn" : "info";
      const timeValue = typeof line === "object" ? (line.timestamp ?? line.ts ?? line.time) : null;
      const parsedTime = timeValue ? (typeof timeValue === "number" ? (timeValue < 1e12 ? timeValue * 1000 : timeValue) : Date.parse(timeValue)) : 0;
      activity.addRaw({ service: "deplexo", category: "system", severity, title: `Deplexo runtime · ${severity.toUpperCase()}`, message: raw, event: "deplexo_runtime_log", details: { line: raw, level, at: Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : undefined } });
    }
  };
  const deplexoLogPollTimer = setInterval(() => importDeplexoRuntimeLogs().catch(() => {}), 15_000);
  deplexoLogPollTimer.unref();
  importDeplexoRuntimeLogs().catch(() => {});
  const syncs = {
    render: {
      bandwidth: createSync({ name: "render.bandwidth", ...renderConfigured, fetchFn: renderFetchers.bandwidth }),
      resources: createSync({ name: "render.resources", ...renderConfigured, fetchFn: renderFetchers.resources }),
    },
    deplexo: {
      usage: createSync({ name: "deplexo.usage", ...deplexoConfigured, fetchFn: deplexoFetchers.usage }),
      live: createSync({ name: "deplexo.live", ...deplexoConfigured, fetchFn: deplexoFetchers.live }),
    },
  };
  const readTelemetry = async (force) => {
    const out = { render: {}, deplexo: {} };
    await Promise.all(Object.entries(syncs).flatMap(([provider, group]) => Object.entries(group).map(async ([key, sync]) => {
      out[provider][key] = await sync.read({ force, waitMs: 900 });
    })));
    return out;
  };
  // Called once at startup so the deploy logs show whether each provider sync works.
  app.locals.warmTelemetry = async () => {
    telemetryOptions = { ...telemetryOptions, logResults: true };
    for (const sync of Object.values(syncs).flatMap((g) => Object.values(g))) {
      await sync.refresh();
      const snap = sync.snapshot(), v = snap.value;
      let detail = snap.error ? `${snap.error.code}: ${snap.error.message}` : "";
      if (v && sync.name === "render.bandwidth") detail = `${(v.bytes / 1e6).toFixed(2)} MB since ${v.firstPointAt} (${v.points} samples)`;
      if (v && sync.name === "deplexo.usage") detail = `${(v.bandwidthUsedBytes / 1024 ** 3).toFixed(2)} GiB this month`;
      if (v && (sync.name === "render.resources" || sync.name === "deplexo.live")) detail = ["cpu", "memory"].map((k) => v[k] ? `${k} ${v[k].used} / ${v[k].limit}` : `${k} unavailable`).join(" · ");
      console.log(`[Telemetry] ${sync.name} · ${snap.status}${detail ? " · " + detail : ""}`);
    }
  };
  const deliveryCache = { value: null, checkedAt: 0, goodAt: 0 };
  let deliveryInflight = null;
  const cachedDeliveryStats = async () => {
    if (!delivery?.url || !delivery?.key) return { configured: false, available: false };
    if (Date.now() - deliveryCache.checkedAt > 1000 && !deliveryInflight) {
      deliveryInflight = readDeliveryStats().then((value) => {
        deliveryCache.checkedAt = Date.now();
        if (value.available) { deliveryCache.value = value; deliveryCache.goodAt = Date.now(); try { source.cache?.ingestDelivery?.(value); } catch {} }
      }).finally(() => { deliveryInflight = null; });
    }
    if (deliveryInflight) await Promise.race([deliveryInflight, new Promise((resolve) => setTimeout(resolve, deliveryCache.value ? 150 : 800))]);
    return deliveryCache.value ? { ...deliveryCache.value, ageMs: Date.now() - deliveryCache.goodAt } : { configured: true, available: false, pending: Boolean(deliveryInflight) };
  };
  const notFound = (res) => res.status(404).end();

  // ---- temporary addons + indexing capacity (see src/temp-addons.js, src/capacity.js) ----
  const tempMode = delivery ? "estimated" : "measured";
  const tempStore = tempOptions.store || new TempAddonStore({
    mode: tempMode,
    deviceSalt: Buffer.from(crypto.hkdfSync("sha256", String(mediaSecret || "x"), "teleflac", "temp-device-salt-v1", 32)).toString("hex"),
    persist: source.saveStateDoc ? (json) => source.saveStateDoc(TEMP_TAG, json) : null,
    load: source.loadStateDoc ? () => source.loadStateDoc(TEMP_TAG) : null,
    log: (event, details) => log(event, details, true),
  });
  const capacity = tempOptions.capacity || new CapacityEstimator({
    songCount: () => source.size,
    envLimitBytes: Number(process.env.RENDER_MEMORY_LIMIT_MB) > 0 ? Number(process.env.RENDER_MEMORY_LIMIT_MB) * 1024 * 1024 : null,
    safetyPercent: Number(process.env.INDEX_SAFETY_PERCENT) >= 5 ? Number(process.env.INDEX_SAFETY_PERCENT) : 15,
  });
  source.cache?.bind?.({ safetyPercent: () => capacity.safetyPercent });
  let tempInitTimer = null;
  // Called once Telegram is connected. Retries until the saved state can be read; until then temporary addons fail closed.
  app.locals.initTempAddons = async () => {
    try {
      await tempStore.init();
      if (Number.isFinite(Number(tempStore.settings.safetyPercent))) { try { capacity.setSafetyPercent(tempStore.settings.safetyPercent); } catch {} }
      console.log(`[Temporary Addons] ready · ${tempStore.addons.size} stored · bandwidth ${tempMode}`);
    } catch (e) {
      console.error(`[Temporary Addons] could not read saved state (${e.message}); retrying in 30s`);
      tempInitTimer = setTimeout(() => app.locals.initTempAddons(), 30_000);
      tempInitTimer.unref?.();
    }
  };
  app.locals.flushTempAddons = () => tempStore.flush();
  app.locals.flushCache = () => source.cache?.flush?.({ force: true }); // usage statistics only; never the index
  app.locals.tempAddons = tempStore;
  app.locals.capacity = capacity;
  if (!source.loadStateDoc) tempStore.init().catch(() => {}); // sources without Saved Messages (tests): in-memory only

  const providerMemoryLimit = () => {
    const v = syncs.render.resources.snapshot().value?.memory?.limit;
    return typeof v === "number" && v > 0 ? v : null;
  };

  const tempManifestUrl = (req, token) => `${base(req)}/temporary/${token}/manifest.json`;
  // LastWave displays the real FLAC sample rate and bit depth. Read STREAMINFO once per track
  // when available; never infer Hi-Res from the extension or bitrate.
  const flacMetadata = new Map();
  const readFlacMetadata = async (rec) => {
    if (flacMetadata.has(rec.id)) return flacMetadata.get(rec.id);
    const result = {};
    if (String(formatInfo(rec.fileName, rec.mime).ext).toLowerCase() === "flac") {
      try {
        let header = Buffer.alloc(0);
        for await (const chunk of source.stream(rec.id, 0, 41)) {
          header = Buffer.concat([header, chunk]);
          if (header.length >= 42) break;
        }
        if (header.length >= 42 && header.subarray(0, 4).toString("ascii") === "fLaC" &&
            (header[4] & 0x7f) === 0 && header.readUIntBE(5, 3) === 34) {
          const packed = header.readBigUInt64BE(18);
          const sampleRate = Number(packed >> 44n);
          const bitDepth = Number((packed >> 36n) & 0x1fn) + 1;
          if (sampleRate >= 8000 && sampleRate <= 384000) result.sampleRate = sampleRate;
          if (bitDepth >= 4 && bitDepth <= 32) result.bitDepth = bitDepth;
        }
      } catch (e) { log("audio_metadata_unavailable", { title: rec.title, error: e.message }); }
    }
    if (flacMetadata.size >= 512) flacMetadata.clear();
    flacMetadata.set(rec.id, result);
    return result;
  };
  const tempFail = (res, reason) => {
    res.set("Cache-Control", "no-store");
    if (reason === "unavailable") return res.set("Retry-After", "10").status(503).json({ error: "starting" });
    if (reason === "expired") return res.status(403).json({ error: "expired", message: "This temporary addon has expired." });
    if (reason === "exhausted") return res.status(403).json({ error: "bandwidth_exhausted", message: "This temporary addon has used its bandwidth allowance." });
    return notFound(res);
  };
  // Every temporary request is authenticated here, from the token alone. Unknown and revoked tokens look identical.
  const tempAuth = ({ devices }) => (req, res, next) => {
    const r = tempStore.authenticate(req.params.token);
    if (!r.ok) return tempFail(res, r.reason);
    if (devices && !tempStore.touchDevice(r.addon, req.ip, req.get("user-agent"))) {
      return res.set("Cache-Control", "no-store").status(429).json({ error: "device_limit", message: "This temporary addon is already in use on the maximum number of devices." });
    }
    req.temp = r.addon;
    next();
  };
  const tempManifest = (req, res) => {
    const a = req.temp;
    const common = { id: `app.teleflac.guest.${crypto.createHash("sha256").update(a.tokenHash || "").digest("hex").slice(0, 10)}`, name: a.name, version, resources: ["search", "stream"], allowDownloads: 0, checkValidLossless: 0 };
    if (a.service === "mochy") {
      const domains = [];
      try { if (delivery?.url) domains.push(new URL(delivery.url).hostname); } catch {}
      return res.set("Cache-Control", "no-store").json({ ...common, id: `teleflac-mochy-${a.id}`, description: "Private TeleFLAC Telegram music library", author: "TeleFLAC", domains });
    }
    if (a.service === "lastwave") {
      return res.set("Cache-Control", "no-store").json({ id: `teleflac-lastwave-${a.id}`, name: a.name, version, resources: ["search", "stream"] });
    }
    if (a.service === "eclipse") {
      return res.set("Cache-Control", "no-store").json({
        id: `app.teleflac.eclipse.${a.id}`, name: a.name, version,
        description: "Private Telegram music library · lossless formats when available",
        resources: ["search", "stream"], types: ["track"], contentType: "music",
      });
    }
    res.set("Cache-Control", "no-store").json(common);
  };
  const tempStreamInfo = async (req, res) => {
    if (!(await waitReady(res))) return;
    const a = req.temp;
    const rec = await source.get(req.params.id).catch((e) => { log("track_lookup_failed", { error: e.message }, true); return null; });
    if (!rec) return notFound(res);
    // The lookup above awaited: re-check, so an addon terminated or exhausted meanwhile cannot get a link.
    const st = tempStore.statusOf(a);
    if (st !== "active") return tempFail(res, st);
    const f = formatInfo(rec.fileName, rec.mime);
    const bitrate = rec.duration ? Math.round((rec.size * 8) / rec.duration) : undefined;
    let url;
    if (delivery) {
      url = deliveryUrl(rec, tempStore.linkTtlSeconds(a, Math.min(delivery.ttl, TEMP_LINK_CEILING_SECONDS)));
      if (!url) return notFound(res);
      if (!tempStore.chargeGrant(a, rec.size).ok) return res.set("Cache-Control", "no-store").status(403).json({ error: "bandwidth_exceeded", message: "Not enough bandwidth allowance left for this track." });
    } else {
      if (a.bandwidthLimit !== null && a.bytesUsed >= a.bandwidthLimit) return tempFail(res, "exhausted");
      url = `${base(req)}/temporary/${req.params.token}/media/${encodeURIComponent(rec.id)}`;
    }
    if (a.service === "mochy") {
      return res.set("Cache-Control", "no-store").json({ url, format: f.ext, codec: f.codec, quality: f.lossless ? "LOSSLESS" : "HIGH", encrypted: false });
    }
    if (a.service === "eclipse") {
      const metadata = await readFlacMetadata(rec);
      const lossless = Boolean(f.lossless);
      return res.set("Cache-Control", "no-store").json({
        url, format: f.ext, quality: lossless ? ((metadata.bitDepth > 16 || metadata.sampleRate > 44100) ? "Hi-Res Lossless" : "Lossless") : (bitrate ? `${Math.round(bitrate / 1000)} kbps` : "High"),
        codec: f.codec || f.ext, container: f.container || f.ext, manifest: "none", encrypted: false,
        ...(metadata.sampleRate ? { sampleRate: metadata.sampleRate } : {}),
        ...(lossless && metadata.bitDepth ? { bitDepth: metadata.bitDepth } : {}),
      });
    }
    if (a.service === "revera") {
      const metadata = await readFlacMetadata(rec);
      return res.set("Cache-Control", "no-store").json({
        url, format: f.ext, codec: f.codec || f.ext, container: f.container || f.ext,
        mimeType: rec.mime || "application/octet-stream",
        durationMs: rec.duration ? rec.duration * 1000 : undefined,
        sizeHint: rec.size, expiresInMs: 600000,
        quality: f.lossless ? ((metadata.bitDepth > 16 || metadata.sampleRate > 44100) ? "Hi-Res FLAC" : "Lossless FLAC") : (bitrate ? `${Math.round(bitrate / 1000)} kbps` : "High"),
        ...(metadata.sampleRate ? { sampleRate: metadata.sampleRate } : {}),
        ...(f.lossless && metadata.bitDepth ? { bitDepth: metadata.bitDepth } : {}),
        encrypted: false,
      });
    }
    if (a.service === "lastwave") {
      const metadata = await readFlacMetadata(rec);
      const isLossless = Boolean(f.lossless);
      const isHiRes = isLossless && ((metadata.bitDepth || 0) > 16 || (metadata.sampleRate || 0) > 44100);
      return res.set("Cache-Control", "no-store").json({
        url, format: f.ext, codec: f.codec || f.ext, container: f.container || f.ext,
        ...(metadata.sampleRate ? { sampleRate: metadata.sampleRate } : {}),
        ...(isLossless && metadata.bitDepth ? { bitDepth: metadata.bitDepth } : {}),
        quality: isLossless ? (isHiRes ? "Hi-Res Lossless" : "Lossless") : "High",
        encrypted: false, ...(bitrate ? { bitrate } : {}),
      });
    }
    res.set("Cache-Control", "no-store").json({
      url, format: f.ext, quality: `${f.ext.toUpperCase()}${bitrate ? ` · ${Math.round(bitrate / 1000)} kbps` : ""}`,
      codec: f.codec, container: f.container, manifest: "none", encrypted: false, bitrate,
    });
  };
  // Measured mode only: Render sends the bytes, so each one is counted and the stream stops at the allowance.
  const tempMedia = async (req, res) => {
    if (delivery) return notFound(res);
    if (!(await waitReady(res))) return;
    const a = req.temp;
    const rec = await source.get(req.params.id).catch(() => null);
    if (!rec) return notFound(res);
    const st = tempStore.statusOf(a);
    if (st !== "active") return tempFail(res, st);
    const range = parseRange(req.headers.range, rec.size);
    if (range === "invalid") { res.set("Content-Range", `bytes */${rec.size}`); return res.status(416).end(); }
    const start = range ? range.start : 0, end = range ? range.end : rec.size - 1;
    res.status(range ? 206 : 200).set({
      "Content-Type": rec.mime || "application/octet-stream", "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1), "Cache-Control": "private, no-store",
    });
    if (range) res.set("Content-Range", `bytes ${start}-${end}/${rec.size}`);
    if (req.method === "HEAD") return res.end();
    let closed = false, delivered = 0, limited = false, errored = false;
    const cut = () => { closed = true; res.destroy(); };
    const release = tempStore.beginStream(a, cut);
    const endStream = source.cache?.beginStream?.(rec.id) || (() => {});
    res.on("close", () => { if (!res.writableFinished) closed = true; });
    try {
      for await (const chunk of streamResumable(rec, start, end, () => closed)) {
        if (closed) break;
        if (tempStore.statusOf(a) !== "active") { limited = true; cut(); break; }
        const allowed = tempStore.addBytes(a, chunk.length);
        delivered += allowed;
        if (allowed > 0 && !res.write(allowed < chunk.length ? chunk.subarray(0, allowed) : chunk)) {
          await new Promise((resolve) => { const done = () => { res.off("drain", done); res.off("close", done); resolve(); }; res.once("drain", done); res.once("close", done); });
        }
        if (allowed < chunk.length) { limited = true; cut(); break; }
      }
    } catch (e) {
      log("playback_error", { error: e.message, reason: "temporary stream" }, true);
      closed = true; errored = true;
    }
    release();
    endStream({ bytesSent: delivered, expectedBytes: rec.size, completed: !closed && !limited && delivered >= rec.size, failed: errored });
    tempStore.endStream(a, !closed && !limited && delivered >= end - start + 1);
    if (!res.destroyed) res.end();
  };
  // Starting a scan or adding a channel is refused while RAM is already past the safety margin.
  const memoryGuard = async (req, res, next) => {
    if (req.body?.force === true) return next();
    let g;
    try { g = await capacity.guard({ providerLimitBytes: providerMemoryLimit() }); } catch { return next(); } // an estimator fault must not block the manager
    if (g.allowed) return next();
    log("indexing_blocked", { reason: "memory past safety margin" });
    res.status(409).json({ error: `${g.reason} Free memory, or lower the safety margin in the Indexing capacity card, then try again.`, capacity: g.estimate });
  };
  const tempAdmin = (fn) => async (req, res) => {
    try { res.set("Cache-Control", "no-store"); await fn(req, res); }
    catch (e) {
      if (e instanceof TempAddonError) return res.status(e.status).json({ error: e.message, code: e.code });
      log("temp_admin_failed", { error: e.message }, true);
      res.status(500).json({ error: "Temporary addon request failed" });
    }
  };
  // After a Render cold start Telegram needs a few seconds. Wait for it (BitChord allows ~10 s per
  // source) rather than answering with an empty result that BitChord would cache for 10 minutes.
  const waitReady = async (res) => {
    if (source.ready || (await source.waitReady?.(8000))) return true;
    log("service_not_ready", { reason: "Telegram is still connecting" });
    res.set("Retry-After", "10").status(503).json({ error: "starting" });
    return false;
  };
 
  app.get("/favicon.svg", (_req, res) => res.set("Cache-Control", "public, max-age=86400").type("image/svg+xml").send(FAVICON_SVG));
  app.get("/", (_req, res) => res.set("Cache-Control", "no-store").type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><title>TeleFLAC</title><style>:root{color-scheme:dark;font:15px system-ui;background:#090d14;color:#e8eef8}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px}.panel{width:min(560px,100%);background:#121a27;border:1px solid #29384d;border-radius:20px;padding:28px;box-shadow:0 20px 70px #0008}h1{font-size:27px;margin:0 0 5px}.muted{color:#9cabc0;margin:0 0 24px}.status{display:flex;align-items:center;gap:10px;padding:14px;background:#0b121e;border:1px solid #29384d;border-radius:12px;margin:18px 0}.dot{width:10px;height:10px;border-radius:50%;background:#e5a93d}.dot.ok{background:#45ce91}.stats{display:grid;grid-template-columns:1fr 1fr;gap:10px}.stat{padding:14px;background:#0b121e;border-radius:12px}.value{font-size:22px;font-weight:700}.label{font-size:12px;color:#9cabc0}.scan{margin-top:14px;padding:14px;background:#0b121e;border:1px solid #29384d;border-radius:12px}.scanhead{display:flex;justify-content:space-between;gap:12px;align-items:center}.scantrack{height:9px;background:#263449;border-radius:99px;overflow:hidden;margin-top:11px}.scanbar{height:100%;width:0;background:#60a5fa;transition:width .35s}.scanmeta{font-size:12px;color:#9cabc0;margin-top:8px}.links{display:flex;gap:12px;flex-wrap:wrap;margin:18px 0 24px}a{color:#a9c9ff}form{border-top:1px solid #29384d;padding-top:20px}label{display:block;margin-bottom:9px;font-weight:600}input{width:100%;padding:13px;background:#0b121e;border:1px solid #394a63;border-radius:10px;color:white;font:inherit}button{margin-top:10px;padding:12px 17px;border:0;border-radius:10px;background:#dbeafe;color:#111827;font-weight:700;cursor:pointer}small{display:block;color:#9cabc0;margin-top:10px}
/* TeleFLAC visual refresh: clean, editorial, product-led design inspired by Apple's restraint. */
:root{color-scheme:light;font:15px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text",Inter,system-ui,sans-serif;background:#f5f5f7;color:#1d1d1f;--line:#e5e5ea;--muted:#6e6e73;--blue:#06c;--green:#248a50}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:#f5f5f7;color:#1d1d1f;-webkit-font-smoothing:antialiased}
.wrap{max-width:1320px;margin:auto;padding:26px 30px 64px}
button,input,select{font:inherit}
button{cursor:pointer;border:1px solid #d2d2d7;background:#fff;color:#1d1d1f;border-radius:999px;padding:10px 17px;font-weight:600;letter-spacing:-.01em;transition:background .18s,border-color .18s,transform .18s,box-shadow .18s}
button:hover{border-color:#a1a1a6;background:#f5f5f7;box-shadow:0 2px 8px #0000000b}
button:active{transform:scale(.985)}
button:disabled{opacity:.45;cursor:wait;box-shadow:none}
.primary{background:#0071e3;color:#fff;border-color:#0071e3}
.primary:hover{background:#0077ed;border-color:#0077ed}
.danger{background:#fff1f0;border-color:#ffd5d2;color:#c9342b}
.quiet{background:transparent;border-color:transparent;color:#06c}
.top,.hero,.sectionhead,.split{display:flex;justify-content:space-between;align-items:center;gap:16px}
.top{margin-bottom:32px;padding:4px 0 18px;border-bottom:1px solid #dcdce1}
.brand{display:flex;align-items:center;gap:14px}
.logo{width:42px;height:42px;border-radius:14px;background:#1d1d1f;display:grid;place-items:center;color:#fff;font-size:24px;font-weight:700;box-shadow:0 5px 16px #00000016}
.eyebrow{font-size:10px;letter-spacing:.17em;color:#6e6e73;font-weight:750}
.brand h1{font-size:22px;line-height:1.15;letter-spacing:-.045em;margin:2px 0;color:#1d1d1f}
.sub{color:#6e6e73;font-size:13px;margin:4px 0}
.pill{display:inline-flex;align-items:center;gap:8px;border:1px solid #e1e1e6;background:#fff;border-radius:99px;padding:7px 12px;color:#424245;font-size:12px}
.dot{width:7px;height:7px;border-radius:50%;background:#a1a1a6}.dot.ok{background:#30a46c}.dot.bad{background:#e5484d}
.hero{padding:54px 52px;border:1px solid #e5e5ea;border-radius:28px;background:linear-gradient(135deg,#fff 0%,#f1f5fb 55%,#e8f0fb 100%);margin-bottom:28px;min-height:210px;box-shadow:0 12px 40px #00000008}
.hero h2{margin:0;font-size:clamp(30px,4.4vw,52px);line-height:1.04;letter-spacing:-.055em;font-weight:700;color:#1d1d1f}
.hero p{margin:12px 0 0;color:#6e6e73;font-size:16px;max-width:520px}
.actions{display:flex;gap:9px;flex-wrap:wrap;align-items:center}
.tabs{display:flex;gap:7px;border:1px solid #e5e5ea;border-radius:999px;background:#fff;padding:5px;overflow:auto;margin:22px 0 26px;position:sticky;top:10px;z-index:5;box-shadow:0 4px 18px #00000008}
.tab{border:0;border-radius:999px;background:transparent;color:#6e6e73;padding:9px 17px;white-space:nowrap}
.tab:hover{background:#f5f5f7;box-shadow:none}
.tab.active{color:#fff;background:#1d1d1f;border:0;box-shadow:none}
.view{display:none}.view.active{display:block}
.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px}
.card{min-width:0;background:#fff;border:1px solid #e5e5ea;border-radius:20px;padding:21px;box-shadow:0 3px 14px #00000005}
.kicker{font-size:12px;color:#6e6e73;display:flex;justify-content:space-between;gap:8px;font-weight:550}
.metric{font-size:clamp(27px,3vw,36px);font-weight:700;letter-spacing:-.055em;margin:12px 0 0;overflow-wrap:anywhere;color:#1d1d1f}
.hint{font-size:12px;color:#86868b;margin-top:5px}
.icon{width:30px;height:30px;border-radius:50%;background:#f5f5f7;color:#424245;display:grid;place-items:center}
.section{margin-top:18px}
.scan{padding:24px}
.track{height:7px;background:#e8e8ed;border-radius:99px;overflow:hidden;margin:14px 0}
.bar{height:100%;width:0;background:linear-gradient(90deg,#0071e3,#63a8ff);border-radius:99px;transition:width .35s}
.scanmeta{font-size:12px;color:#6e6e73;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
.cols{display:grid;grid-template-columns:1.2fr .8fr;gap:14px}
.event{padding:12px 0;border-bottom:1px solid #ededf0;font-size:13px;color:#424245;overflow-wrap:anywhere}
.event:last-child{border:0}
.time{font-size:11px;color:#86868b;margin-top:3px}
.activity{max-height:none;overflow:visible}
.row{display:flex;justify-content:space-between;gap:10px;padding:12px 0;border-bottom:1px solid #ededf0;font-size:13px;color:#424245}
.row:last-child{border:0}
.toolbar{display:flex;gap:9px;flex-wrap:wrap}
.input{width:100%;padding:12px 14px;background:#fff;border:1px solid #d2d2d7;border-radius:12px;color:#1d1d1f;outline:none;transition:border-color .15s,box-shadow .15s}
.input:focus{border-color:#0071e3;box-shadow:0 0 0 4px #0071e31a}
.search{flex:1;min-width:190px}
.formcard{max-width:760px}
.label{display:block;color:#424245;font-size:12px;font-weight:650;margin:14px 0 7px}
.choice{display:flex;gap:12px;padding:13px;border:1px solid #e5e5ea;border-radius:14px;margin-top:9px;background:#fff}
.choice input{accent-color:#0071e3}
.choice small{display:block;color:#6e6e73;font-size:12px;margin-top:2px}
.status{min-height:22px;color:#06c;font-size:12px;margin:10px 0}
.channels{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
.channel{background:#fff;border:1px solid #e5e5ea;border-radius:18px;padding:18px;min-width:0;box-shadow:0 3px 14px #00000005}
.channelname{font-weight:700;letter-spacing:-.02em;overflow-wrap:anywhere;color:#1d1d1f}
.ref{font-size:11px;color:#86868b;overflow-wrap:anywhere}
.channelstats{display:flex;gap:24px;margin:15px 0}
.channelstats strong{display:block;font-size:20px;letter-spacing:-.04em;color:#1d1d1f}
.channelstats span{font-size:10px;color:#86868b}
.note{background:#f0f6ff;border:1px solid #dceaff;border-radius:14px;padding:14px;color:#4b627f;font-size:12px;margin-top:15px}
.empty{grid-column:1/-1;text-align:center;border:1px dashed #d2d2d7;border-radius:18px;padding:34px;color:#86868b;background:#fff}
.budget{max-width:170px}
#songRows table{border-collapse:separate;border-spacing:0;width:100%;background:#fff;border:1px solid #e5e5ea;border-radius:15px;overflow:hidden}
#songRows table tr:hover{background:#f5f8fc}
#songRows th{white-space:nowrap;background:#f5f5f7;color:#6e6e73;font-size:11px;font-weight:650}
#songRows td{vertical-align:top;color:#424245;font-size:12px}
.footer{text-align:center;color:#86868b;font-size:11px;margin-top:34px}
.sectionhead strong{letter-spacing:-.02em}
#songDetails,#duplicateResults{background:#fff;border:1px solid #e5e5ea;border-radius:18px}
@media(max-width:900px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}.cols{grid-template-columns:1fr}.hero{padding:38px 30px}}
@media(max-width:600px){.wrap{padding:16px 13px 42px}.top,.hero{align-items:flex-start;flex-direction:column}.top{gap:13px;margin-bottom:20px}.hero{padding:30px 23px;border-radius:22px;gap:22px}.hero .actions{width:100%}.hero button{flex:1}.channels{grid-template-columns:1fr}.metric{font-size:25px}.tabs{top:5px}.tab{padding:9px 13px}.sectionhead{align-items:flex-start;flex-wrap:wrap}.grid{gap:10px}.card{padding:16px;border-radius:16px}}
@media(prefers-reduced-motion:reduce){*{transition:none!important;scroll-behavior:auto!important}}
</style></head><body><main class="panel"><h1>TeleFLAC</h1><p class="muted">Your Telegram-powered BitChord music source</p><div class="status"><span id="dot" class="dot"></span><span id="state">Checking service…</span></div><div class="stats"><div class="stat"><div id="songs" class="value">—</div><div class="label">Indexed songs</div></div><div class="stat"><div id="channels" class="value">—</div><div class="label">Configured channels</div></div></div><section class="scan"><div class="scanhead"><strong>Index scan progress</strong><strong id="scanpercent">—</strong></div><div class="scantrack"><div id="scanbar" class="scanbar"></div></div><div id="scanmeta" class="scanmeta">Waiting for scan status…</div></section><div class="links"><a href="/health">Health JSON</a></div><form id="manager"><label for="secret">Open channel manager</label><input id="secret" type="password" autocomplete="off" placeholder="Enter your current addon secret" required><button type="submit">Open manager</button><small>Your secret is used only to open the protected manager. Never share it in chat.</small></form></main><script>async function refresh(){try{const r=await fetch("/health",{cache:"no-store"});if(!r.ok)throw Error("HTTP "+r.status);const j=await r.json();document.querySelector("#dot").className="dot"+(j.ready?" ok":"");document.querySelector("#state").textContent=j.ready?"Service online · Telegram ready":"Service online · Telegram is starting";document.querySelector("#songs").textContent=Number(j.indexed||0).toLocaleString();document.querySelector("#channels").textContent=j.channels??"—";const scan=j.scan||{};const pct=Math.max(0,Math.min(100,Number(scan.percent)||0));document.querySelector("#scanpercent").textContent=scan.active?pct+"%":(scan.percent===100?"100%":"—");document.querySelector("#scanbar").style.width=pct+"%";document.querySelector("#scanmeta").textContent=[scan.channel||"",scan.pass?"pass "+scan.pass+"/2":"",scan.message||"No scan has started",scan.total?Number(scan.checked||0).toLocaleString()+" / "+Number(scan.total).toLocaleString()+" audio posts":""].filter(Boolean).join(" · ")}catch(e){document.querySelector("#state").textContent="Health check failed: "+e.message}}refresh();setInterval(()=>{if(!document.hidden)refresh()},10000);document.querySelector("#manager").addEventListener("submit",e=>{e.preventDefault();const s=document.querySelector("#secret").value.trim();if(s)location.href="/"+encodeURIComponent(s)+"/manage"});</script></body></html>`));
  app.get("/health", (_req, res) => res.set("Cache-Control", "no-store").json({ ok: true, ready: source.ready, indexed: source.size, channels: source.listChannels?.().length ?? undefined, audio: delivery ? "external" : "local", scan: source.scanProgress || { active: false, percent: 0, message: "Scan status unavailable" } }));
 
  // ---- audio bytes (signed, short-lived; the player sends no BitChord headers) ----
  const media = async (req, res) => {
    const id = req.params.id;
    if (!(await waitReady(res))) return;
    if (!mediaAllowed(mediaSecret, id, req.query.exp, req.query.sig)) { log("playback_rejected", { trackId: id, reason: "invalid_or_expired_signature" }); return notFound(res); }
    const rec = await source.get(id).catch((e) => { log("track_lookup_failed", { error: e.message }, true); return null; });
    if (!rec) { log("playback_not_found", { reason: "track is not indexed" }); return notFound(res); }
    if (delivery) {
      // Links issued before the switch, or cached by the player: point them at the delivery host.
      const target = deliveryUrl(rec);
      if (!target) { log("playback_not_found", { reason: "the track's source is no longer configured" }); return notFound(res); }
      return res.set({ "Cache-Control": "no-store", Location: target }).status(302).end();
    }
    const playT0 = Date.now();
    let firstAudioLogged = false;
    log("playback_started", { title: rec.title, artist: rec.artist, size: rec.size, range: req.headers.range || "full", method: req.method });
    if (req.method !== "HEAD") traffic.streamRequests++;
 
    const range = parseRange(req.headers.range, rec.size);
    if (range === "invalid") {
      log("playback_rejected", { title: rec.title, artist: rec.artist, reason: "invalid byte range" });
      res.set("Content-Range", `bytes */${rec.size}`);
      return res.status(416).end();
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : rec.size - 1;
    res.status(range ? 206 : 200);
    res.set({
      "Content-Type": rec.mime || "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1),
      "Cache-Control": "private, no-store",
    });
    if (range) res.set("Content-Range", `bytes ${start}-${end}/${rec.size}`);
    if (req.method === "HEAD") { log("playback_head_checked", { title: rec.title, artist: rec.artist, size: end - start + 1 }); return res.end(); }
 
    let closed = false;
    let bytesSent = 0;
    let lastProgress = 0;
    let streamFailed = false;
    const expectedBytes = end - start + 1;
    const endStream = source.cache?.beginStream?.(rec.id) || (() => {}); // pinned in the cache until this stream ends
    res.on("close", () => { if (!res.writableFinished) closed = true; });
    try {
      for await (const chunk of streamResumable(rec, start, end, () => closed)) {
        if (closed) break;
        if (!firstAudioLogged) { firstAudioLogged = true; log("playback_first_audio", { title: rec.title, artist: rec.artist, firstAudioMs: Date.now() - playT0 }); }
        bytesSent += chunk.length;
        traffic.bytesServed += chunk.length;
        const percent = Math.min(100, Math.floor((bytesSent / expectedBytes) * 100));
        if (percent >= lastProgress + 10 || percent === 100) {
          lastProgress = percent;
          console.log(`[Stream Progress] ${String(percent).padStart(3, " ")}% · ${formatBytes(Math.min(bytesSent, expectedBytes))} / ${formatBytes(expectedBytes)} · ${rec.title || "Unknown title"}${rec.artist ? " — " + rec.artist : ""}`);
        }
        if (!res.write(chunk)) {
          await new Promise((resolve, reject) => {
            const cleanup = () => {
              res.off("drain", onDrain);
              res.off("close", onClose);
              res.off("error", onError);
            };
            const onDrain = () => { cleanup(); resolve(); };
            const onClose = () => { closed = true; cleanup(); resolve(); };
            const onError = (error) => { cleanup(); reject(error); };
            res.once("drain", onDrain);
            res.once("close", onClose);
            res.once("error", onError);
          });
        }
      }
    } catch (e) {
      log("playback_error", { title: rec.title, artist: rec.artist, bytesSent, error: e.message }, true);
      streamFailed = true;
      if (!res.headersSent) { endStream({ bytesSent, expectedBytes: rec.size, failed: true }); return res.status(502).end(); }
    }
    const interrupted = closed || bytesSent < expectedBytes;
    // Success is judged against the whole file: a short seek range is not a listen.
    endStream({ bytesSent, expectedBytes: rec.size, completed: !interrupted && bytesSent >= rec.size, failed: streamFailed });
    if (interrupted) traffic.interruptedStreams++;
    else { traffic.completedStreams++; traffic.uniqueTrackIds.add(rec.id); }
    log(interrupted ? "playback_interrupted" : "playback_completed", { title: rec.title, artist: rec.artist, bytesSent, expectedBytes });
    res.end();
  };
  app.get("/media/:id", media);
  app.head("/media/:id", media);
 
  // ---- BitChord addon handlers ----
  const manifest = (_req, res) => {
    // BitChord has no library screen for addons, so the song count goes in the name.
    // Shown only once the first full index pass is done (a partial count would mislead).
    const ready = source.indexedOnce && source.size > 0;
    const total = ready && source.totalBytes > 0 ? ` · ${formatBytes(source.totalBytes)}` : "";
    const count = ready ? ` (${source.size.toLocaleString("en-US")} songs${total})` : "";
    res.set("Cache-Control", "no-store").json({
      id: "app.bitchord-telegram-addon",
      name: `Telegram Music${count}`,
      version,
      resources: ["search", "stream"],
      allowDownloads: 1,
      checkValidLossless: 0,
    });
  };
 
  const search = async (req, res) => {
    const q = String(req.query.q || "").slice(0, 200).trim();
    if (!q) return res.json({ tracks: [] });
    if (!(await waitReady(res))) return;
    log("search_started", { query: q });
    const searchT0 = performance.now();
    traffic.searchRequests++;
    try {
      const paged = req.query.limit !== undefined || req.query.cursor !== undefined;
      let rows, nextCursor = null;
      if (paged && source.searchPage) {
        const lim = Number(req.query.limit), cursor = String(req.query.cursor || "").slice(0, 400) || null;
        ({ rows, nextCursor } = await source.searchPage(q, { limit: lim > 0 ? lim : undefined, cursor }));
        if (!rows.length && !cursor) rows = await source.search(q, { skipLocal: true }); // live-Telegram fallback only: the local index was just searched
      } else rows = await source.search(q);
      if (!delivery) source.prewarm?.(rows); // streaming is served from here: have the top results ready to play
      log(rows.length ? "search_found" : "search_not_found", { query: q, count: rows.length, tookMs: Math.round(performance.now() - searchT0), tracks: rows.map(r => ({ id: r.id, title: r.title, artist: r.artist, size: r.size })) });
      res.set("Cache-Control", "no-store").json({
        tracks: rows.map((r) => {
          const f = formatInfo(r.fileName, r.mime);
          if (req.temp?.service === "mochy") return { id: r.id, title: r.title, artist: r.artist || undefined, album: r.album || undefined, duration: r.duration || undefined, codec: f.codec, quality: f.lossless ? "LOSSLESS" : "HIGH" };
          if (req.temp?.service === "lastwave") return { id: r.id, title: r.title, artist: r.artist || undefined, album: r.album || undefined, duration: r.duration || undefined, format: f.ext, audioQuality: f.lossless ? "LOSSLESS" : "HIGH" };
          if (req.temp?.service === "eclipse") return { id: r.id, title: r.title, artist: r.artist || "Unknown Artist", album: r.album || undefined, duration: r.duration || undefined, format: f.ext };
          if (req.temp?.service === "revera") return { id: r.id, title: r.title, artist: r.artist || "Unknown Artist", album: r.album || undefined, duration: r.duration || undefined, format: f.ext, size: r.size };
          return { id: r.id, title: r.title, artist: r.artist || undefined, duration: r.duration || undefined, format: f.ext, audioQuality: f.lossless ? "LOSSLESS" : "HIGH" };
        }),
        ...(paged ? { nextCursor } : {}),
      });
    } catch (e) {
      log("search_error", { query: q, tookMs: Math.round(performance.now() - searchT0), error: e.message }, true);
      res.status(502).json({ tracks: [], error: "telegram unavailable" });
    }
  };
 
  const streamInfo = async (req, res) => {
    if (!(await waitReady(res))) return;
    const preparationT0 = performance.now();
    const memoryBefore = process.memoryUsage();
    const rec = await source.get(req.params.id).catch((e) => { log("track_lookup_failed", { error: e.message }, true); return null; });
    if (!rec) { log("stream_info_not_found", { reason: "track is not in the index" }); return notFound(res); }
    log("stream_info_requested", { title: rec.title, artist: rec.artist, size: rec.size });
    const f = formatInfo(rec.fileName, rec.mime);
    const bitrate = rec.duration ? Math.round((rec.size * 8) / rec.duration) : undefined;
    const url = delivery ? deliveryUrl(rec) : `${base(req)}/media/${encodeURIComponent(rec.id)}?${signedQuery(mediaSecret, rec.id)}`;
    if (!url) { log("stream_info_not_found", { reason: "the track's source is no longer configured" }); return notFound(res); }
    const memoryAfter = process.memoryUsage();
    log("stream_link_preparation_measured", {
      title: rec.title, artist: rec.artist,
      durationMs: Math.round((performance.now() - preparationT0) * 100) / 100,
      rssBeforeBytes: memoryBefore.rss, rssAfterBytes: memoryAfter.rss,
      heapBeforeBytes: memoryBefore.heapUsed, heapAfterBytes: memoryAfter.heapUsed,
    });
    res.set("Cache-Control", "no-store").json({
      url,
      format: f.ext,
      quality: `${f.ext.toUpperCase()}${bitrate ? ` · ${Math.round(bitrate / 1000)} kbps` : ""}`,
      codec: f.codec,
      container: f.container,
      manifest: "none",
      encrypted: false,
      bitrate,
    });
  };
 
  // Build the manager's paginated library view from the existing in-memory index.
  // This is deliberately read-only: it never fetches or mutates Telegram media.
  const channelIndex = () => ({
    byPeer: new Map((source.listChannels?.() || []).map(channel => [String(channel.peerId), channel]))
  });
  const peerTotals = () => {
    const songCounts = new Map(), channelBytes = new Map();
    if (source.peerStats instanceof Map) {
      for (const [key, st] of source.peerStats) { songCounts.set(key, st.songs); channelBytes.set(key, st.bytes); }
    } else {
      for (const track of source.records?.values?.() || []) {
        const key = String(track.peerId);
        songCounts.set(key, (songCounts.get(key) || 0) + 1);
        channelBytes.set(key, (channelBytes.get(key) || 0) + (Number(track.size) || 0));
      }
    }
    return { songCounts, channelBytes };
  };
  // Incrementally maintain normalized dashboard rows from the source change journal.
  let managerRecordsCache = null, managerRecordsCacheSize = -1, managerPositions = null;
  const managerItem = (rec) => {
    const title = rec.title || "Untitled", artist = rec.artist || "", album = rec.album || "", fileName = rec.fileName || "";
    return { rec, ext: managerFormat(rec), title, artist, album, fileName,
      titleKey: title.toLowerCase(), artistKey: artist.toLowerCase(), fileNameKey: fileName.toLowerCase(),
      searchKey: [title, artist, album, fileName, rec.id, rec.msgId, rec.peerId].join(" ").toLowerCase(),
      size: Number(rec.size) || 0, duration: Number(rec.duration) || 0,
      peerId: String(rec.peerId), msgId: rec.msgId || 0, date: Number(rec.date) || 0 };
  };
  const managerRecords = () => {
    const size = Number(source.size) || 0;
    const changes = typeof source.takeChanges === "function" ? source.takeChanges() : undefined;
    if (!managerRecordsCache || changes === null || (!changes?.length && size !== managerRecordsCacheSize)) {
      managerRecordsCache = [...(source.records?.values?.() || [])].map(managerItem);
      managerPositions = null;
    } else if (changes?.length) {
      managerPositions ||= new Map(managerRecordsCache.map((item, i) => [String(item.rec.id), i]));
      let removed = false;
      for (const id of changes) {
        const key = String(id), rec = source.records.get(id), at = managerPositions.get(key);
        if (rec && at !== undefined) managerRecordsCache[at] = managerItem(rec);
        else if (rec) { managerPositions.set(key, managerRecordsCache.length); managerRecordsCache.push(managerItem(rec)); }
        else if (at !== undefined) { managerRecordsCache[at] = null; managerPositions.delete(key); removed = true; }
      }
      if (removed) { managerRecordsCache = managerRecordsCache.filter(Boolean); managerPositions = null; }
    }
    managerRecordsCacheSize = size;
    return managerRecordsCache;
  };

  // Query the already-restored index without allocating and sorting a second full-library array.
  // A bounded max-heap retains only the best records needed for the requested page.
  const songRowsFor = (req, page, limit) => {
    const channels = source.listChannels?.() || [];
    const byPeer = new Map(channels.map(channel => [String(channel.peerId), channel]));
    const q = String(req.query.q || "").trim().toLowerCase();
    if (typeof source.records?.listPage === "function") {
      // SQLite-backed index: filter, sort and page inside the database. Only this page's records are ever read into JavaScript.
      const num = (v) => Math.max(0, Number(v) || 0);
      const { rows, total } = source.records.listPage({
        q, format: String(req.query.format || "all").toLowerCase(), peer: String(req.query.source || ""),
        minSize: num(req.query.minSize), maxSize: num(req.query.maxSize), minDuration: num(req.query.minDuration), maxDuration: num(req.query.maxDuration),
        peersMatchingQuery: q ? channels.filter((c) => String(c.title || c.ref || c.peerId).toLowerCase().includes(q)).map((c) => String(c.peerId)) : [],
        sort: String(req.query.sort || "title").toLowerCase(), limit, offset: (page - 1) * limit,
      });
      return {
        total, channels,
        rows: rows.map((rec) => {
          const peerId = String(rec.peerId), ch = byPeer.get(peerId);
          return { id: String(rec.id), title: rec.title || "Untitled", artist: rec.artist || "", album: rec.album || "", fileName: rec.fileName || "", format: managerFormat(rec),
            size: Number(rec.size) || 0, duration: Number(rec.duration) || 0, source: ch?.title || ch?.ref || peerId, peerId, msgId: rec.msgId || 0, date: Number(rec.date) || 0 };
        }),
      };
    }
    const format = String(req.query.format || "all").toLowerCase();
    const peer = String(req.query.source || "");
    const minSize = Math.max(0, Number(req.query.minSize) || 0);
    const maxSize = Math.max(0, Number(req.query.maxSize) || 0);
    const minDuration = Math.max(0, Number(req.query.minDuration) || 0);
    const maxDuration = Math.max(0, Number(req.query.maxDuration) || 0);
    const sort = String(req.query.sort || "title").toLowerCase();
    // ASCII-style case-insensitive comparison is much cheaper than localeCompare for a 200k+ index.
    const compareText = (a,b) => {
      const x=String(a || "").toLowerCase(), y=String(b || "").toLowerCase();
      return x<y?-1:x>y?1:0;
    };
    const compare = (a,b) => {
      let result = 0;
      switch (sort) {
        case "artist": result = compareText(a.artist,b.artist) || compareText(a.title,b.title); break;
        case "filename": result = compareText(a.fileName,b.fileName) || compareText(a.title,b.title); break;
        case "size": result = b.size-a.size; break;
        case "duration": result = b.duration-a.duration; break;
        case "newest": result = (b.date-a.date) || (Number(b.msgId)||0)-(Number(a.msgId)||0); break;
        case "oldest": result = (a.date-b.date) || (Number(a.msgId)||0)-(Number(b.msgId)||0); break;
        case "title":
        default: result = compareText(a.title,b.title) || compareText(a.artist,b.artist);
      }
      return result || a.order-b.order;
    };
    const keep = Math.max(1, (page-1)*limit+limit);
    const heap = [];
    let total = 0;
    const worse = (a,b) => compare(a,b) > 0;
    const siftDown = (at) => {
      for (;;) {
        const left=at*2+1, right=left+1;
        let worst=at;
        if(left<heap.length && worse(heap[left],heap[worst])) worst=left;
        if(right<heap.length && worse(heap[right],heap[worst])) worst=right;
        if(worst===at) break;
        [heap[at],heap[worst]]=[heap[worst],heap[at]];
        at=worst;
      }
    };
    let order=0;
    for (const item of managerRecords()) {
      const currentOrder=order++;
      const {rec,ext,size,duration,peerId,title,artist,album,fileName,msgId,date,searchKey}=item;
      if(format!=="all" && ext!==format) continue;
      if(peer && peerId!==peer) continue;
      if(minSize && size<minSize) continue;
      if(maxSize && size>maxSize) continue;
      if(minDuration && duration<minDuration) continue;
      if(maxDuration && duration>maxDuration) continue;
      const channel=byPeer.get(peerId);
      const sourceName=channel?.title||channel?.ref||peerId;
      if(q && !searchKey.includes(q) && !sourceName.toLowerCase().includes(q)) continue;
      const candidate={rec,order:currentOrder,id:String(rec.id),title,artist,album,fileName,format:ext,size,duration,source:sourceName,
        peerId,msgId,date};
      total++;
      if(heap.length<keep) {
        heap.push(candidate);
        let at=heap.length-1;
        while(at>0) {
          const parent=Math.floor((at-1)/2);
          if(!worse(heap[at],heap[parent])) break;
          [heap[at],heap[parent]]=[heap[parent],heap[at]];
          at=parent;
        }
      } else if(compare(candidate,heap[0])<0) {
        heap[0]=candidate;
        siftDown(0);
      }
    }
    heap.sort(compare);
    const offset=(page-1)*limit;
    return { rows:heap.slice(offset,offset+limit).map(({order,rec,...row})=>row), total, channels };
  };

  app.use("/temporary/:token", (req, res, next) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Range, Content-Type, X-LW-TS, X-LW-Sign, X-Eclipse-Access");
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });
  app.get("/temporary/:token/manifest.json", tempAuth({ devices: true }), tempManifest);
  app.get("/temporary/:token/search", tempAuth({ devices: true }), search);
  app.get("/temporary/:token/stream/:id", tempAuth({ devices: true }), tempStreamInfo);
  app.get("/temporary/:token/media/:id", tempAuth({ devices: false }), tempMedia);
  app.head("/temporary/:token/media/:id", tempAuth({ devices: false }), tempMedia);

  if (secret) {
    const guard = (req, res, next) => (safeEqual(req.params.secret, secret) ? next() : notFound(res));
    app.get("/:secret/manage", guard, (_req, res) => res.set("Cache-Control", "no-store").type("html").send(MANAGE_HTML));
    app.get("/:secret/admin/channels", guard, (_req, res) => {
      const { songCounts, channelBytes } = peerTotals();
      const channels = source.listChannels().map(channel => ({ ...channel, songs: songCounts.get(String(channel.peerId)) || 0, bytes: channelBytes.get(String(channel.peerId)) || 0 }));
      res.set("Cache-Control", "no-store").json({ channels, indexed: source.size });
    });
    const loadDeployments = async () => {
      const toLines = (value) => {
        if (typeof value === "string") return value.split(/\r?\n/).filter(Boolean).slice(-100);
        if (Array.isArray(value)) return value.slice(-100).map((line) => typeof line === "string" ? line : line?.message || line?.text || JSON.stringify(line));
        if (value && typeof value === "object") {
          for (const key of ["lines", "logs", "buildLogs", "entries", "data"]) if (value[key] != null) return toLines(value[key]);
        }
        return [];
      };
      const requestJsonOnce = async (url, headers) => {
        const response = await fetch(url, { headers, signal: AbortSignal.timeout(6500) });
        let body = null;
        try { body = await response.json(); } catch { body = await response.text().catch(() => ""); }
        if (!response.ok) {
          const detail = body?.error?.message || body?.message || body?.error || "API request failed";
          const error = new Error("HTTP " + response.status + " · " + String(detail).slice(0, 220));
          error.transient = response.status === 429 || response.status >= 502;
          throw error;
        }
        return body;
      };
      // One retry, only for rate limits / gateway errors / connection resets. Timeouts are never retried: the provider is
      // already slow, and a second attempt would only add load.
      const requestJson = async (url, headers) => {
        try { return await requestJsonOnce(url, headers); } catch (error) {
          const reset = error.name === "TypeError";
          if (!(error.transient || reset)) throw error;
          await new Promise((resolve) => setTimeout(resolve, 500));
          return requestJsonOnce(url, headers);
        }
      };
      const renderPromise = (async () => {
        if (!renderApiConfig.token) return { configured: false, available: false, message: "Set RENDER_API_KEY in Render environment variables." };
        const headers = { Authorization: "Bearer " + renderApiConfig.token, Accept: "application/json" };
        const [deployResult, logResult] = await Promise.allSettled([
          requestJson("https://api.render.com/v1/services/" + encodeURIComponent(renderApiConfig.serviceId) + "/deploys?limit=3", headers),
          (() => {
            const params = new URLSearchParams({ ownerId: renderApiConfig.ownerId, direction: "backward", limit: "80" });
            params.append("resource", renderApiConfig.serviceId);
            params.append("type", "app");
            params.append("type", "build");
            return requestJson("https://api.render.com/v1/logs?" + params.toString(), headers);
          })()
        ]);
        const rows = deployResult.status === "fulfilled" ? (Array.isArray(deployResult.value) ? deployResult.value : deployResult.value?.deploys || []).map((row) => row.deploy || row) : [];
        const latest = rows[0] || null;
        const logs = logResult.status === "fulfilled" ? toLines(logResult.value?.logs ?? logResult.value?.data ?? logResult.value) : [];
        return { configured: true, available: Boolean(latest || logResult.status === "fulfilled"), status: latest?.status || "Unknown", latest: latest ? { id: latest.id, commit: latest.commit?.id, message: latest.commit?.message, createdAt: latest.createdAt, startedAt: latest.startedAt, finishedAt: latest.finishedAt } : null, logs, error: deployResult.status === "rejected" ? deployResult.reason.message : logResult.status === "rejected" ? logResult.reason.message : null };
      })();
      const deplexoPromise = (async () => {
        if (!deplexoApi?.token || !deplexoApi?.appId) return { configured: false, available: false, message: "Set DEPLEXO_TOKEN and DEPLEXO_APP_ID in Render environment variables." };
        const headers = { Authorization: "Bearer " + deplexoApi.token, Accept: "application/json" };
        const deployments = await requestJson("https://deplexo.com/user/api/v1/apps/" + encodeURIComponent(deplexoApi.appId) + "/deployments?limit=3&offset=0", headers);
        const rows = Array.isArray(deployments) ? deployments : deployments?.data || deployments?.deployments || [];
        const latest = rows[0]?.deployment || rows[0] || null;
        const [buildResult, runtimeResult] = latest?.id ? await Promise.allSettled([
          requestJson("https://deplexo.com/user/api/v1/deployments/" + encodeURIComponent(latest.id) + "/logs", headers),
          requestJson("https://deplexo.com/user/api/v1/apps/" + encodeURIComponent(deplexoApi.appId) + "/logs/runtime?limit=80", headers)
        ]) : [null, null];
        const build = buildResult?.status === "fulfilled" ? buildResult.value : null;
        const runtime = runtimeResult?.status === "fulfilled" ? runtimeResult.value : null;
        const logs = [...toLines(build?.buildLogs ?? build?.logs ?? build?.lines), ...toLines(runtime?.lines ?? runtime?.logs)].slice(-100);
        const errors = [buildResult?.status === "rejected" ? buildResult.reason.message : null, runtimeResult?.status === "rejected" ? runtimeResult.reason.message : null].filter(Boolean);
        return { configured: true, available: Boolean(latest || build || runtime), status: build?.status || latest?.status || "Unknown", latest: latest ? { id: latest.id || latest.deploymentId, commit: latest.commitSha || latest.commit?.sha || latest.commit?.id, message: latest.commitMessage || latest.commit?.message, createdAt: latest.createdAt || latest.created_at, startedAt: latest.startedAt, finishedAt: latest.finishedAt } : null, logs, error: errors.join(" · ") || null };
      })();
      const [render, deplexo] = await Promise.allSettled([renderPromise, deplexoPromise]);
      return {
        render: render.status === "fulfilled" ? render.value : { configured: Boolean(renderApiConfig.token), available: false, error: render.reason?.message || "Render API unavailable" },
        deplexo: deplexo.status === "fulfilled" ? deplexo.value : { configured: Boolean(deplexoApi?.token), available: false, error: deplexo.reason?.message || "Deplexo API unavailable" },
        checkedAt: new Date().toISOString()
      };
    };
    // Deployments & logs: concurrent dashboard requests share one upstream round trip, results are reused for a short
    // time, and a provider that fails keeps showing its last good data (flagged stale) instead of blanking the panel.
    const deployCache = { value: null, at: 0, inflight: null, good: {} };
    const DEPLOY_TTL_MS = Number(process.env.DEPLOY_CACHE_TTL_MS) >= 0 ? Number(process.env.DEPLOY_CACHE_TTL_MS) : 15_000;
    const readDeployments = (force) => {
      if (!force && deployCache.value && Date.now() - deployCache.at < DEPLOY_TTL_MS) return Promise.resolve(deployCache.value);
      if (deployCache.inflight) return deployCache.inflight;
      deployCache.inflight = loadDeployments().then((fresh) => {
        const merged = { checkedAt: fresh.checkedAt };
        for (const key of ["render", "deplexo"]) {
          const next = fresh[key];
          if (next.available || next.configured === false) {
            const panel = { ...next, lastSuccessAt: next.configured === false ? null : fresh.checkedAt };
            if (next.available) deployCache.good[key] = panel;
            merged[key] = panel;
          } else if (deployCache.good[key]) {
            merged[key] = { ...deployCache.good[key], stale: true, error: next.error || next.message || "Provider unavailable" };
          } else merged[key] = next;
        }
        merged.lastSuccessAt = [merged.render.lastSuccessAt, merged.deplexo.lastSuccessAt].filter(Boolean).sort().at(-1) || null;
        deployCache.value = merged; deployCache.at = Date.now();
        return merged;
      }).finally(() => { deployCache.inflight = null; });
      return deployCache.inflight;
    };
    app.get("/:secret/admin/deployments", guard, async (req, res) => {
      try { res.set("Cache-Control", "no-store").json(await readDeployments(req.query.refresh === "1")); }
      catch (error) { res.status(502).json({ error: "Deployment status is temporarily unavailable: " + error.message }); }
    });
    app.post("/:secret/admin/deploy-render", guard, async (_req, res) => {
      if (!renderApiConfig.token) return res.status(503).json({ error: "Render deployment is not configured. Set RENDER_API_KEY in Render environment variables." });
      try {
        const response = await fetch("https://api.render.com/v1/services/" + encodeURIComponent(renderApiConfig.serviceId) + "/deploys", {
          method: "POST",
          headers: { Authorization: "Bearer " + renderApiConfig.token, Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({ clearCache: "do_not_clear" }),
          signal: AbortSignal.timeout(15000)
        });
        let body = null;
        try { body = await response.json(); } catch { body = null; }
        if (!response.ok) {
          const detail = body?.error?.message || body?.message || body?.error || "Render rejected the deployment request";
          return res.status(response.status >= 500 ? 502 : response.status).json({ error: "Render API · HTTP " + response.status + " · " + String(detail).slice(0, 220) });
        }
        const deploy = body?.deploy || body;
        deployCache.at = 0; // the next dashboard read must see the new deploy
        res.set("Cache-Control", "no-store").status(202).json({
          accepted: true,
          id: deploy?.id || null,
          status: deploy?.status || "queued",
          message: "Render accepted the deployment request for the latest commit on its connected branch."
        });
      } catch (error) {
        res.status(502).json({ error: error.name === "TimeoutError" ? "Render deployment request timed out. Check Deployments & Logs before retrying." : "Could not reach Render API: " + error.message });
      }
    });
    app.get("/:secret/admin/telemetry/raw", guard, async (_req, res) => {
      if (!deplexoConfigured.configured) return res.status(503).json({ error: deplexoConfigured.notConfigured });
      res.set("Cache-Control", "no-store").json({ deplexo: await deplexoFetchers.probe() });
    });
    const statsCache = { body: null, at: 0, inflight: null };
    const STATS_TTL_MS = 1500;
    app.get("/:secret/admin/stats", guard, async (req, res) => {
      const force = req.query.refresh === "1";
      try {
        if (!force && statsCache.body && Date.now() - statsCache.at < STATS_TTL_MS) return res.set("Cache-Control", "no-store").json(statsCache.body);
        if (!statsCache.inflight || force) {
          const run = computeStats(force).then((body) => { statsCache.body = body; statsCache.at = Date.now(); return body; }).finally(() => { if (statsCache.inflight === run) statsCache.inflight = null; });
          statsCache.inflight = run;
        }
        res.set("Cache-Control", "no-store").json(await statsCache.inflight);
      } catch (e) {
        log("manager_stats_failed", { error: e.message }, true);
        res.status(500).json({ error: "Stats calculation failed: " + e.message });
      }
    });
    const computeStats = async (force) => {
      {
        const { songCounts, channelBytes } = peerTotals();
        const channels = source.listChannels().map(channel => ({
          ...channel,
          songs: songCounts.get(String(channel.peerId)) || 0,
          bytes: channelBytes.get(String(channel.peerId)) || 0
        }));
        // Each upstream is isolated: a slow or failing provider degrades its own card, never the whole response.
        const [deliveryResult, telemetryResult, processResult] = await Promise.allSettled([cachedDeliveryStats(), readTelemetry(force), runtimeResources()]);
        const deliveryStats = deliveryResult.status === "fulfilled" ? deliveryResult.value : { configured: Boolean(delivery?.url), available: false, error: deliveryResult.reason?.message || "Delivery metrics unavailable" };
        const telemetry = telemetryResult.status === "fulfilled" ? telemetryResult.value : { render: {}, deplexo: {}, error: telemetryResult.reason?.message || "Provider telemetry unavailable" };
        const localProcess = processResult.status === "fulfilled" ? processResult.value : null;
        const count = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
        return ({
          indexedSongs: source.size, indexedBytes: source.totalBytes || 0, channels,
          ready: source.ready, telegramConnected: Boolean(source.client?.connected),
          uptimeMs: Date.now() - traffic.startedAt, streamRequests: traffic.streamRequests,
          completedStreams: traffic.completedStreams, interruptedStreams: traffic.interruptedStreams,
          uniqueSongsStreamed: traffic.uniqueTrackIds.size, bytesServed: traffic.bytesServed,
          searchRequests: traffic.searchRequests, recent: traffic.recent,
          scan: source.scanProgress || { active: false, percent: 0, message: "No scan status" },
          snapshotSaved: Boolean(source.snapshotSaved),
          snapshotRestored: Boolean(source.snapshotRestored),
          snapshotImportBytes: Number(source.snapshotImportBytes) || 0,
          indexSource: source.snapshotRestored ? "Saved Messages export" : "local cache/current index",
          delivery: deliveryStats,
          telemetry,
          audio: { scope: "local", sinceRestart: true, renderBytes: traffic.bytesServed, deplexoBytes: count(deliveryStats.totals?.bytesOut), activeStreams: count(deliveryStats.streams?.active) },
          renderResources: localProcess, localProcess,
          generatedAt: new Date().toISOString()
        });
      }
    };
    app.get("/:secret/admin/songs", guard, (req, res) => {
      const page = Math.max(1, Math.min(100000, Number.parseInt(req.query.page, 10) || 1));
      const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 50));
      const { rows, total, channels } = songRowsFor(req, page, limit);
      const pages = Math.max(1, Math.ceil(total / limit));
      res.set("Cache-Control","no-store").json({
        songs:rows, total, page, pages, limit,
        indexSource: source.snapshotRestored ? "Saved Messages export" : "local cache/current index",
        snapshotRestored: Boolean(source.snapshotRestored),
        formats:["all","flac","aac","wav","mp3","opus","m4a","ogg","wma","aif","aiff","other"],
        sources:channels.map(c=>({peerId:String(c.peerId),title:c.title||c.ref}))
      });
    });
    app.get("/:secret/admin/songs/:id", guard, (req, res) => {
      const rec = source.records?.get(decodeURIComponent(req.params.id));
      if (!rec) return res.status(404).json({ error: "Song is not in the current index." });
      const channel = channelIndex().byPeer.get(String(rec.peerId));
      const info = formatInfo(rec.fileName, rec.mime);
      res.set("Cache-Control","no-store").json({
        id:rec.id,title:rec.title||"Untitled",artist:rec.artist||"",album:rec.album||"",
        fileName:rec.fileName||"",mime:rec.mime||"",format:managerFormat(rec),
        duration:Number(rec.duration)||0,peerId:String(rec.peerId),source:channel?.title||channel?.ref||String(rec.peerId),
        msgId:rec.msgId,date:Number(rec.date)||0,telegramMessageUrl:channel?.username&&rec.msgId?("https://t.me/"+channel.username+"/"+rec.msgId):null,
        indexed:true,streamEndpoint:"stream/"+encodeURIComponent(rec.id)
      });
    });
    app.post("/:secret/admin/songs/:id/test", guard, async (req, res) => {
      const id = decodeURIComponent(req.params.id);
      const rec = source.records?.get(id);
      if (!rec) return res.status(404).json({ ok:false, error:"Song is not indexed." });
      if (!source.ready) return res.status(503).json({ ok:false, error:"Telegram is not connected." });
      try {
        let bytes = 0;
        const end = Math.max(0, Math.min((Number(rec.size)||1)-1, 65535));
        for await (const chunk of source.stream(id, 0, end)) {
          bytes += chunk.length;
          if (bytes >= 65536) break;
        }
        const ok = bytes > 0;
        log(ok ? "playback_head_checked" : "playback_error", { title:rec.title, artist:rec.artist, bytesSent:bytes, reason:ok?"playback probe passed":"Telegram returned no audio bytes" }, !ok);
        res.set("Cache-Control","no-store").json({ok,bytesTested:bytes,checkedRange:"0-"+Math.max(0,bytes-1),message:ok?"Telegram returned audio bytes; stream is reachable.":"No audio bytes were returned."});
      } catch(e) {
        log("playback_error",{title:rec.title,artist:rec.artist,error:e.message},true);
        res.status(502).json({ok:false,error:e.message});
      }
    });
    app.get("/:secret/admin/duplicates", guard, (_req, res) => {
      if (typeof source.records?.duplicateGroups === "function") {
        const out = source.records.duplicateGroups(500);
        const shape = (r) => ({ id: r.id, title: r.title || "", artist: r.artist || "", fileName: r.fileName || "", size: Number(r.size) || 0, duration: Number(r.duration) || 0, peerId: String(r.peerId), msgId: r.msgId });
        return res.set("Cache-Control", "no-store").json({ groups: out.groups.map((g) => ({ confidence: "metadata + duration + exact size", songs: g.map(shape) })), totalGroups: out.totalGroups, totalEntries: out.totalEntries, note: "Candidates only. No entries are removed automatically." });
      }
      const groups = new Map();
      for (const r of source.records?.values?.() || []) {
        const title = String(r.title||"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
        const artist = String(r.artist||"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
        if (!title || title === "untitled") continue;
        const duration = Number(r.duration)||0, size = Number(r.size)||0;
        const key = [title,artist,duration,size].join("|");
        const list = groups.get(key)||[];
        list.push({id:r.id,title:r.title||"",artist:r.artist||"",fileName:r.fileName||"",size,duration,peerId:String(r.peerId),msgId:r.msgId});
        groups.set(key,list);
      }
      const duplicates = [...groups.values()].filter(g=>g.length>1).map(songs=>({confidence:"metadata + duration + exact size",songs}));
      res.set("Cache-Control","no-store").json({groups:duplicates.slice(0,500),totalGroups:duplicates.length,totalEntries:duplicates.reduce((n,g)=>n+g.songs.length,0),note:"Candidates only. No entries are removed automatically."});
    });
    app.delete("/:secret/admin/songs", guard, async (req, res) => {
      try {
        const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
        const format = String(req.body?.format || "").toLowerCase();
        let targets = ids.map(String);
        if (!targets.length && format) {
          targets = [...(source.records?.values?.() || [])].filter(r => managerFormat(r) === format).map(r=>r.id);
        }
        if (!targets.length) return res.status(400).json({error:"Select songs or choose a format to delete."});
        if (!format && targets.length > 5000) return res.status(400).json({error:"Select at most 5,000 individual entries per operation, or use a format filter for a format-wide deletion."});
        res.set("Cache-Control","no-store").json(await source.deleteIndexed(targets));
      } catch(e) { res.status(409).json({error:e.message}); }
    });
    app.post("/:secret/admin/songs/reindex", guard, async (req, res) => {
      try {
        const ids=Array.isArray(req.body?.ids)?req.body.ids:[];
        if (!ids.length || ids.length>500) return res.status(400).json({error:"Select between 1 and 500 songs to re-index."});
        res.set("Cache-Control","no-store").json(await source.reindexRecords(ids));
      } catch(e) { res.status(409).json({error:e.message}); }
    });
    app.post("/:secret/admin/channels", guard, memoryGuard, async (req, res) => {
      const channel = String(req.body?.channel || "").trim();
      const initialMode = req.body?.initialMode === "popular" ? "popular" : "all";
      if (!channel || channel.length > 200) return res.status(400).json({ error: "Enter a channel ID, @username, or t.me link (max 200 characters)." });
      log("channel_management_started", { ref: channel });
      try { const result = await source.addChannel(channel, initialMode); log("channel_management_result", result); res.status(result.added ? 201 : 200).json({ ...result, initialMode }); }
      catch (e) { log("channel_add_failed", { ref: channel, error: e.message }, true); res.status(400).json({ error: e.message }); }
    });
    app.post("/:secret/admin/scan", guard, memoryGuard, async (_req, res) => {
      if (!source.ready) return res.status(503).json({ error: "Telegram source is not ready yet." });
      const queued = Boolean(source.indexing);
      source.indexAll().catch((e) => log("manual_scan_failed", { error: e.message }, true));
      res.status(202).json({ started: !queued, queued, message: queued ? "Another scan is running; an incremental scan was queued." : "Incremental scan started." });
    });
    app.delete("/:secret/admin/channels/:peerId", guard, async (req, res) => {
      try {
        const result = await source.removeChannel(req.params.peerId);
        log("channel_management_result", result);
        res.json(result);
      } catch (e) { res.status(400).json({ error: e.message }); }
    });
    // ---- backup & recovery (separate index; see src/backup) ----
    app.get("/:secret/admin/activity", guard, async (req, res) => {
      try { await importDeplexoRuntimeLogs(); } catch { /* external log polling must never break the manager API */ }
      const limit = Math.max(1, Math.min(400, Number.parseInt(req.query.limit, 10) || 150));
      const service = String(req.query.service || "");
      const severity = String(req.query.severity || "");
      const category = String(req.query.category || "");
      const since = Math.max(0, Number(req.query.since) || 0);
      const rows = activity.query({ since, limit, filter: (e) =>
        (!service || e.service === service) && (!severity || e.severity === severity) && (!category || e.category === category)
      });
      activity.persist();
      res.set("Cache-Control", "no-store").json({ events: rows, revision: activity.revision, counts: activity.counts(), processes: activity.processList().slice(0, 30) });
    });
    mountBackupRoutes(app, { guard, getService: () => app.locals.backup || null });
    // ---- indexing capacity ----
    app.get("/:secret/admin/capacity", guard, tempAdmin(async (_req, res) => res.json(await capacity.estimate({ providerLimitBytes: providerMemoryLimit() }))));
    app.post("/:secret/admin/capacity/safety", guard, tempAdmin(async (req, res) => {
      try { capacity.setSafetyPercent(req.body?.percent); } catch (e) { return res.status(400).json({ error: e.message }); }
      if (tempStore.ready) tempStore.setSetting("safetyPercent", capacity.safetyPercent);
      res.json(await capacity.estimate({ providerLimitBytes: providerMemoryLimit() }));
    }));
    // ---- intelligent cache manager (Hot / Warm over the persistent index) ----
    // Nothing here can reach the index itself: the controls only change cache behaviour or clear temporary memory.
    app.get("/:secret/admin/cache", guard, async (_req, res) => {
      res.set("Cache-Control", "no-store");
      if (!source.cache) return res.json({ available: false });
      try { res.json({ available: true, ...(await source.cache.snapshot()), safetyPercent: capacity.safetyPercent }); }
      catch (e) { res.status(500).json({ available: false, error: e.message }); }
    });
    app.get("/:secret/admin/cache/events", guard, (req, res) => {
      const limit = Math.max(1, Math.min(500, Number.parseInt(req.query.limit, 10) || 100));
      res.set("Cache-Control", "no-store").json({ events: source.cache?.events.list({ limit, type: String(req.query.type || "") }) || [], summary: source.cache?.events.summary() || {} });
    });
    app.post("/:secret/admin/cache/settings", guard, (req, res) => {
      if (!source.cache) return res.status(404).json({ error: "The cache manager is not available." });
      try {
        const b = req.body || {};
        if (b.safetyPercent !== undefined) { capacity.setSafetyPercent(b.safetyPercent); if (tempStore.ready) tempStore.setSetting("safetyPercent", capacity.safetyPercent); }
        res.set("Cache-Control", "no-store").json({ ok: true, settings: source.cache.updateSettings(b), safetyPercent: capacity.safetyPercent });
      } catch (e) { res.status(400).json({ error: e.message }); }
    });
    app.post("/:secret/admin/cache/clear", guard, (req, res) => {
      if (!source.cache) return res.status(404).json({ error: "The cache manager is not available." });
      const scope = req.body?.scope === "stats" ? "stats" : "cache";
      if (scope === "stats" && req.body?.confirm !== true) return res.status(400).json({ error: "Clearing usage statistics needs confirm: true. The song index is not affected either way." });
      res.set("Cache-Control", "no-store").json({ ok: true, ...source.cache.clearTemporary(scope) });
    });
    // ---- temporary addons ----
    app.get("/:secret/admin/temporary", guard, tempAdmin(async (_req, res) => res.json({ ready: tempStore.ready, loadError: tempStore.loadError ? "Saved state could not be read yet" : null, mode: tempMode, summary: tempStore.summary(), addons: tempStore.list() })));
    app.post("/:secret/admin/temporary", guard, tempAdmin(async (req, res) => {
      const b = req.body || {};
      const { addon, token } = tempStore.create({ name: b.name, expiresAt: b.expiresAt, bandwidthBytes: b.bandwidthBytes, deviceLimit: b.deviceLimit, service: b.service, resourceMode: b.resourceMode, noExpiry: b.noExpiry });
      res.status(201).json({ addon, manifestUrl: tempManifestUrl(req, token), shownOnce: true });
    }));
    app.get("/:secret/admin/temporary/summary", guard, tempAdmin(async (_req, res) => res.json({ ready: tempStore.ready, mode: tempMode, summary: tempStore.summary() })));
    app.get("/:secret/admin/temporary/:id", guard, tempAdmin(async (req, res) => res.json({ addon: tempStore.view(tempStore.get(req.params.id), { devices: true }) })));
    app.post("/:secret/admin/temporary/:id/terminate", guard, tempAdmin(async (req, res) => {
      if (req.body?.confirm !== true) return res.status(400).json({ error: "Confirmation required to terminate an addon" });
      res.json({ addon: tempStore.terminate(req.params.id) });
    }));
    app.post("/:secret/admin/temporary/:id/regenerate", guard, tempAdmin(async (req, res) => {
      if (req.body?.confirm !== true) return res.status(400).json({ error: "Confirmation required to replace the access token" });
      const { addon, token } = tempStore.regenerateToken(req.params.id);
      res.json({ addon, manifestUrl: tempManifestUrl(req, token), shownOnce: true });
    }));
    app.delete("/:secret/admin/temporary/:id", guard, tempAdmin(async (req, res) => { tempStore.remove(req.params.id); res.json({ removed: true }); }));
    // Private mode: everything under the secret path segment.
    app.get("/:secret/manifest.json", guard, manifest);
    app.get("/:secret/search", guard, search);
    app.get("/:secret/stream/:id", guard, streamInfo);
  } else {
    // Open mode: plain links, no secret in the path.
    app.get("/manifest.json", manifest);
    app.get("/search", search);
    app.get("/stream/:id", streamInfo);
  }
 
  app.use((err, req, res, next) => {
    log("request_failed", { method: req.method, status: err.status || 500, error: err.message }, true);
    if (res.headersSent) return next(err);
    res.status(err.status || 500).json({ error: err.status && err.status < 500 ? "invalid request" : "internal server error" });
  });
  app.use((_req, res) => notFound(res));
  return app;
}
 
const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#d7e8ff"/><stop offset="1" stop-color="#6594d0"/></linearGradient></defs><rect width="64" height="64" rx="17" fill="#101b2b"/><rect x="4" y="4" width="56" height="56" rx="15" fill="url(#g)"/><path d="M15 35h5l4-12 7 25 7-34 6 28 4-13h5" fill="none" stroke="#102038" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const MANAGE_BASE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#f5f5f7"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><title>TeleFLAC — Music, beautifully organized</title><style>
:root{color-scheme:dark;font:14px/1.5 system-ui;background:#0a101b;color:#eaf0fa;--line:#29384e;--muted:#8ea0b9;--blue:#91baff;--green:#53d6a1}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 50% -15%,#203958 0,transparent 45%),#0a101b}.wrap{max-width:1160px;margin:auto;padding:26px 20px 55px}button,input,select{font:inherit}button{cursor:pointer;border:1px solid #354862;background:#18263a;color:#eaf1ff;border-radius:10px;padding:9px 13px;font-weight:650}button:hover{border-color:#8ab4ff;background:#20334d}button:disabled{opacity:.5;cursor:wait}.primary{background:#dce9ff;color:#111c2c;border-color:#dce9ff}.danger{background:#271821;border-color:#67404e;color:#ffb4b4}.quiet{background:transparent}.top,.hero,.sectionhead,.split{display:flex;justify-content:space-between;align-items:center;gap:14px}.top{margin-bottom:22px}.brand{display:flex;align-items:center;gap:12px}.logo{width:42px;height:42px;border-radius:13px;background:linear-gradient(145deg,#c1d9ff,#668fc5);display:grid;place-items:center;color:#101b2b;font-size:23px;font-weight:900}.eyebrow{font-size:10px;letter-spacing:.16em;color:#8daedb;font-weight:800}.brand h1{font-size:21px;margin:1px 0}.sub{color:var(--muted);font-size:12px;margin:2px 0}.pill{display:inline-flex;align-items:center;gap:7px;border:1px solid var(--line);border-radius:99px;padding:6px 10px;color:#b9c9df;font-size:11px}.dot{width:7px;height:7px;border-radius:50%;background:#71829b}.dot.ok{background:var(--green)}.dot.bad{background:#ff8989}.hero{padding:19px 21px;border:1px solid #304561;border-radius:16px;background:linear-gradient(110deg,#1a2c44,#111b2a);margin-bottom:18px}.hero h2{margin:0;font-size:16px}.hero p{margin:4px 0 0;color:#9eafc5;font-size:12px}.actions{display:flex;gap:8px;flex-wrap:wrap}.tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);overflow:auto;margin:17px 0}.tab{border:0;border-radius:8px 8px 0 0;background:transparent;color:#91a2ba;border-bottom:2px solid transparent;white-space:nowrap}.tab.active{color:#edf4ff;border-bottom-color:#91baff;background:#17263b}.view{display:none}.view.active{display:block}.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:11px}.card{min-width:0;background:linear-gradient(155deg,#141f30,#101825);border:1px solid var(--line);border-radius:13px;padding:15px}.kicker{font-size:11px;color:#9bacc2;display:flex;justify-content:space-between;gap:8px}.metric{font-size:25px;font-weight:780;letter-spacing:-.03em;margin:7px 0 0;overflow-wrap:anywhere}.hint{font-size:11px;color:#7f91a9;margin-top:3px}.icon{width:28px;height:28px;border-radius:9px;background:#1d3049;color:#a9caff;display:grid;place-items:center}.section{margin-top:14px}.scan{padding:16px}.track{height:8px;background:#293950;border-radius:99px;overflow:hidden;margin:11px 0}.bar{height:100%;width:0;background:linear-gradient(90deg,#6599e6,#b1d5ff);transition:width .3s}.scanmeta{font-size:11px;color:#95a7c0;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}.cols{display:grid;grid-template-columns:1.2fr .8fr;gap:11px}.event{padding:9px 0;border-bottom:1px solid #263449;font-size:12px;color:#d5dfed;overflow-wrap:anywhere}.event:last-child{border:0}.time{font-size:10px;color:#7589a4;margin-top:2px}.activity{max-height:none;overflow:visible}.row{display:flex;justify-content:space-between;gap:10px;padding:9px 0;border-bottom:1px solid #263449;font-size:12px}.row:last-child{border:0}.toolbar{display:flex;gap:9px;flex-wrap:wrap}.input{width:100%;padding:11px 12px;background:#0b1421;border:1px solid #354862;border-radius:10px;color:#edf3ff}.search{flex:1;min-width:190px}.formcard{max-width:720px}.label{display:block;color:#bdcbe0;font-size:12px;font-weight:700;margin:12px 0 6px}.choice{display:flex;gap:10px;padding:10px;border:1px solid #30425a;border-radius:10px;margin-top:8px}.choice input{accent-color:#91baff}.choice small{display:block;color:#91a2ba;font-size:11px}.status{min-height:22px;color:#a9caff;font-size:12px;margin:9px 0}.channels{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.channel{background:#121d2c;border:1px solid #2b3c54;border-radius:12px;padding:14px;min-width:0}.channelname{font-weight:750;overflow-wrap:anywhere}.ref{font-size:10px;color:#8497b2;overflow-wrap:anywhere}.channelstats{display:flex;gap:20px;margin:12px 0}.channelstats strong{display:block;font-size:17px}.channelstats span{font-size:9px;color:#879ab3}.note{background:#101e30;border:1px solid #2a405e;border-radius:10px;padding:11px;color:#9fb3d0;font-size:11px;margin-top:13px}.empty{grid-column:1/-1;text-align:center;border:1px dashed #354862;border-radius:12px;padding:25px;color:#8193ad}.budget{max-width:170px}#songRows table tr:hover{background:#17263b}#songRows th{white-space:nowrap}#songRows td{vertical-align:top}.budget{max-width:170px}.footer{text-align:center;color:#62738b;font-size:10px;margin-top:24px}
@media(max-width:850px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}.cols{grid-template-columns:1fr}}@media(max-width:600px){.wrap{padding:17px 12px 40px}.top,.hero{align-items:flex-start;flex-direction:column}.top{gap:12px}.channels{grid-template-columns:1fr}.hero .actions{width:100%}.hero button{flex:1}.metric{font-size:22px}}@media(prefers-reduced-motion:reduce){*{transition:none!important}}

/* Apple-inspired TeleFLAC manager refresh — applies to the actual /:secret/manage dashboard. */
:root{color-scheme:light!important;font:15px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text",Inter,system-ui,sans-serif!important;background:#f5f5f7!important;color:#1d1d1f!important;--line:#e5e5ea;--muted:#6e6e73;--blue:#0071e3;--green:#248a50}
html{scroll-behavior:smooth}
body{background:#f5f5f7!important;color:#1d1d1f!important;-webkit-font-smoothing:antialiased}
.wrap{max-width:1320px!important;padding:28px 30px 70px!important}
button,input,select{font:inherit}
button{border:1px solid #d2d2d7!important;background:#fff!important;color:#1d1d1f!important;border-radius:999px!important;padding:10px 17px!important;font-weight:600;letter-spacing:-.01em;transition:background .18s,border-color .18s,transform .18s,box-shadow .18s}
button:hover{border-color:#a1a1a6!important;background:#f5f5f7!important;box-shadow:0 2px 8px #0000000b}
button:active{transform:scale(.985)}
button:disabled{opacity:.45;cursor:wait;box-shadow:none}
button.primary,.primary{background:#0071e3!important;color:#fff!important;border-color:#0071e3!important}
button.primary:hover,.primary:hover{background:#0077ed!important;border-color:#0077ed!important}
button.danger,.danger{background:#fff1f0!important;border-color:#ffd5d2!important;color:#c9342b!important}
button.quiet,.quiet{background:transparent!important;border-color:transparent!important;color:#06c!important}
.top,.hero,.sectionhead,.split{gap:16px}
.top{margin-bottom:30px!important;padding:4px 0 18px;border-bottom:1px solid #dcdce1}
.logo{width:44px!important;height:44px!important;border-radius:15px!important;background:#1d1d1f!important;color:#fff!important;box-shadow:0 5px 16px #00000016;font-size:24px!important}
.eyebrow{color:#6e6e73!important;letter-spacing:.17em}
.brand h1{font-size:23px!important;letter-spacing:-.045em;color:#1d1d1f}
.sub,.muted{color:#6e6e73!important}
.pill{background:#fff!important;border:1px solid #e1e1e6!important;color:#424245!important}
.dot.ok{background:#30a46c!important}
.hero{padding:52px!important;border:1px solid #e5e5ea!important;border-radius:28px!important;background:linear-gradient(135deg,#fff 0%,#f1f5fb 55%,#e8f0fb 100%)!important;margin-bottom:26px!important;min-height:205px;box-shadow:0 12px 40px #00000008}
.hero h2{font-size:clamp(34px,4.5vw,54px)!important;line-height:1.04;letter-spacing:-.055em;font-weight:700;color:#1d1d1f}
.hero p{font-size:16px!important;color:#6e6e73!important;max-width:540px}
.tabs{display:flex;gap:7px;border:1px solid #e5e5ea!important;border-radius:999px!important;background:#fff!important;padding:5px!important;overflow:auto;margin:22px 0 26px!important;position:sticky;top:10px;z-index:5;box-shadow:0 4px 18px #00000008}
.tab{border:0!important;border-radius:999px!important;background:transparent!important;color:#6e6e73!important;padding:9px 17px!important}
.tab:hover{background:#f5f5f7!important;box-shadow:none}
.tab.active{color:#fff!important;background:#1d1d1f!important;border:0!important;box-shadow:none}
.card,.channel{background:#fff!important;border:1px solid #e5e5ea!important;border-radius:20px!important;box-shadow:0 3px 14px #00000005}
.card{padding:21px!important}
.kicker,.label{color:#6e6e73!important}
.metric{color:#1d1d1f!important;font-size:clamp(28px,3vw,37px)!important;letter-spacing:-.055em}
.hint,.ref,.time,.footer{color:#86868b!important}
.icon{background:#f5f5f7!important;color:#424245!important;border-radius:50%!important}
.scan{padding:24px!important}
.track{height:7px!important;background:#e8e8ed!important}
.bar{background:linear-gradient(90deg,#0071e3,#63a8ff)!important}
.scanmeta{color:#6e6e73!important}
.cols{gap:14px}
.event,.row{border-color:#ededf0!important;color:#424245!important}
.input{background:#fff!important;border:1px solid #d2d2d7!important;border-radius:12px!important;color:#1d1d1f!important;padding:12px 14px!important;outline:none}
.input:focus{border-color:#0071e3!important;box-shadow:0 0 0 4px #0071e31a}
.choice{background:#fff!important;border:1px solid #e5e5ea!important;border-radius:14px!important;padding:13px!important}
.choice input{accent-color:#0071e3!important}
.status{color:#06c!important}
.channel{padding:19px!important}
.channelstats strong{color:#1d1d1f!important}
.channelstats span{color:#86868b!important}
.note{background:#f0f6ff!important;border:1px solid #dceaff!important;border-radius:14px!important;color:#4b627f!important}
.empty{background:#fff!important;border:1px dashed #d2d2d7!important;border-radius:18px!important;color:#86868b!important}
#songRows table{border-collapse:separate;border-spacing:0;width:100%;background:#fff;border:1px solid #e5e5ea;border-radius:15px;overflow:hidden}
#songRows th{background:#f5f5f7!important;color:#6e6e73!important;font-size:11px;font-weight:650}
#songRows td{color:#424245!important;font-size:12px}
#songRows table tr:hover{background:#f5f8fc!important}
#songDetails,#duplicateResults{background:#fff!important;border:1px solid #e5e5ea!important;border-radius:18px!important}
.footer{margin-top:34px!important}
@media(max-width:900px){.hero{padding:36px!important}}
@media(max-width:600px){.wrap{padding:16px 13px 44px!important}.top,.hero{align-items:flex-start;flex-direction:column}.hero{padding:29px 22px!important;border-radius:22px!important}.hero .actions{width:100%}.hero button{flex:1}.channels{grid-template-columns:1fr}.tabs{top:5px}.tab{padding:9px 13px!important}.card{padding:16px!important;border-radius:16px!important}.metric{font-size:25px!important}}
@media(prefers-reduced-motion:reduce){*{transition:none!important;scroll-behavior:auto!important}}

/* Overview redesign: hero with live panel, grouped metric panels */
.hero.hero2{display:grid!important;grid-template-columns:minmax(0,1.1fr) minmax(300px,.9fr);gap:40px!important;align-items:center!important;padding:44px 48px!important;min-height:0!important}
.heroText{display:flex;flex-direction:column;justify-content:center}
.heroText h2{margin:0}
.heroText .actions{margin-top:26px}
.now{position:relative;overflow:hidden;background:#1d1d1f;color:#f5f5f7;border-radius:24px;padding:20px 22px 22px;box-shadow:0 22px 48px #00000030;display:flex;flex-direction:column;gap:16px;min-height:190px}
.now::after{content:"";position:absolute;right:-90px;bottom:-130px;width:300px;height:300px;background:radial-gradient(circle,#0071e366,transparent 66%);pointer-events:none}
.nowhead{display:flex;align-items:center;justify-content:space-between;gap:12px;position:relative;z-index:1}
.nowtitle{display:flex;align-items:center;gap:10px;font-size:11px;font-weight:700;letter-spacing:.16em;color:#a1a1a6}
.nowvia{font-size:11px;color:#8e8e93}
.eq{display:inline-flex;align-items:flex-end;gap:3px;height:16px}
.eq i{display:block;width:3px;height:28%;border-radius:2px;background:#636366}
.now.live .eq i{background:#30d158;animation:eq 1s ease-in-out infinite}
.now.live .eq i:nth-child(2){animation-delay:.18s}.now.live .eq i:nth-child(3){animation-delay:.36s}.now.live .eq i:nth-child(4){animation-delay:.54s}
@keyframes eq{0%,100%{height:25%}50%{height:100%}}
.nowlist{position:relative;z-index:1;max-height:240px;overflow:auto;color:#f5f5f7;margin:0}
.nowlist[data-mode=text]{color:#a1a1a6;font-size:15px;padding:18px 0 6px}
.nowlist.skel{width:75%;height:1.5em;overflow:hidden;margin-top:8px}
.now .skel{background:linear-gradient(90deg,#2c2c2e 25%,#3a3a3c 50%,#2c2c2e 75%);background-size:200% 100%}
.trk{padding:12px 0;border-top:1px solid #ffffff1a}.trk:first-child{border-top:0;padding-top:2px}
.trkname{font-size:15px;font-weight:650;line-height:1.3;letter-spacing:-.01em;overflow-wrap:anywhere}
.trkbar{height:4px;margin:9px 0 6px;border-radius:9px;background:#ffffff24;overflow:hidden}
.trkbar i{display:block;height:100%;width:0;border-radius:9px;background:linear-gradient(90deg,#30d158,#7ee8a6);transition:width .9s linear}
.trkmeta{font-size:12px;color:#a1a1a6;font-variant-numeric:tabular-nums}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px}
.kpi{display:flex;flex-direction:column}
.kpihead{display:flex;align-items:center;justify-content:space-between;gap:10px}
.kpihead .kicker{font-size:13px;font-weight:600}
.chip{width:34px;height:34px;border-radius:11px;display:grid;place-items:center;font-size:16px;font-style:normal}
.c1{background:#e8f1ff;color:#0071e3}.c2{background:#e9f8ef;color:#1f9d55}.c3{background:#fff3e2;color:#c26a00}.c4{background:#f2eaff;color:#7c3aed}
.bw{padding:14px 16px!important;margin-bottom:14px}
.bwhead{display:flex;align-items:center;justify-content:space-between;gap:10px}
.bwhead strong{font-size:14px;letter-spacing:-.02em}
.bwgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:10px}
.bwrow{background:#f5f5f7;border-radius:13px;padding:10px 12px;min-width:0}
.bwtop{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:#6e6e73}
.bwtop strong{color:#1d1d1f;font-variant-numeric:tabular-nums}
.bwused{font-size:17px;font-weight:650;letter-spacing:-.02em;color:#1d1d1f;margin-top:3px;overflow-wrap:anywhere}
.bwtrack{height:5px;border-radius:5px;background:#e4e4e9;overflow:hidden;margin:7px 0 5px}
.bwtrack i{display:block;height:100%;width:0;background:#0071e3;border-radius:5px;transition:width .3s}
.bwrow small{display:block;font-size:10.5px;line-height:1.35;color:#86868b;overflow-wrap:anywhere}
@media(max-width:600px){.bwgrid{grid-template-columns:1fr}}
.split2{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);gap:14px}
.panel .sectionhead{align-items:flex-start;margin-bottom:6px}
.panel .sectionhead strong{font-size:16px;letter-spacing:-.02em}
.bigfig{margin-top:14px}
.bigfig .metric{font-size:clamp(36px,4.4vw,54px)!important;margin-top:6px}
.mini{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:20px}
.mini>div{display:flex;flex-direction:column;gap:3px;background:#f5f5f7;border-radius:15px;padding:14px 16px;min-width:0}
.mini span{font-size:12px;color:#6e6e73}
.mini strong{font-size:17px;letter-spacing:-.02em;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.mini .skel,.bigfig .skel{display:block}
.mini strong.skel{width:8ch;height:1.15em}
.panel .row{padding:11px 0}
.deploygrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.deploypanel{min-width:0}.deploymeta{font-size:12px;color:var(--muted);overflow-wrap:anywhere;margin:8px 0}.logbox{background:#080e18;border:1px solid var(--line);border-radius:12px;padding:12px;min-height:240px;max-height:430px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;color:#c9d8ed}.deploystatus{font-size:13px;font-weight:700}.deploystatus.ok{color:#53d6a1}.deploystatus.bad{color:#ff9999}
@media(max-width:900px){.deploygrid{grid-template-columns:1fr}}
@media(max-width:900px){.hero.hero2{grid-template-columns:1fr!important;gap:28px!important;padding:32px 26px!important}.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.split2{grid-template-columns:1fr}}
@media(max-width:600px){.hero.hero2{padding:26px 20px!important}.mini{grid-template-columns:1fr 1fr}.kpis{gap:10px}.kpi{padding:16px!important}}
@media(prefers-reduced-motion:reduce){.eq i,.trkbar i{animation:none!important;transition:none!important}}
.scan .split .pill{margin:0 auto 0 12px}@media(min-width:901px){.hero.hero2{padding:26px 40px!important;gap:32px!important}.hero h2{font-size:clamp(28px,3.4vw,40px)!important}.hero p{font-size:15px!important;margin-top:8px!important}}details.advanced>summary{cursor:pointer;list-style:none;padding:2px 0}details.advanced[open]>summary{margin-bottom:10px}details.advanced>.card{border:0;padding:0;background:transparent;box-shadow:none}.updated{margin:8px 0 0}#autoRefresh[aria-pressed="true"]{color:#0071e3}.dot.warn{background:#f6c66b}.subtle{font-size:12px;opacity:.7}
button.info{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:none;width:15px;height:15px;margin-left:6px;vertical-align:middle;border:1.2px solid #a1a1a6;border-radius:50%;color:#86868b;font:italic 700 10px/1 Georgia,serif;cursor:pointer;transition:color .15s,border-color .15s,background .15s}
button.info:hover,button.info[aria-expanded="true"]{color:#0071e3;border-color:#0071e3}
button.info:focus-visible{outline:2px solid #0071e3;outline-offset:2px}
#infoPop{position:fixed;z-index:50;max-width:min(280px,calc(100vw - 20px));padding:10px 12px;background:#fff;color:#1d1d1f;border:1px solid #d2d2d7;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.14);font:400 12.5px/1.45 system-ui,sans-serif;letter-spacing:0;text-transform:none}
#infoPop[hidden]{display:none}
#infoPop:has(.cm-help){max-width:min(520px,calc(100vw - 20px));max-height:min(78vh,680px);overflow:auto;padding:18px 20px;font-size:13px;line-height:1.5}
#infoPop .cm-help h3{font-size:15px;margin:0 0 8px;font-weight:650}
#infoPop .cm-help p{margin:0 0 9px;color:#515154}
#infoPop .cm-help-chart{padding:12px 14px;background:#f5f5f7;border-radius:12px;margin:12px 0}
#infoPop .cm-help-chart-title{font-weight:600;margin-bottom:8px}
#infoPop .cm-help-bar-row{display:grid;grid-template-columns:32px 1fr 48px;gap:8px;align-items:center;margin:6px 0;font-variant-numeric:tabular-nums}
#infoPop .cm-help-bar-row>span{font-weight:600}
#infoPop .cm-help-track{height:9px;border-radius:99px;background:#e5e5ea;overflow:hidden}
#infoPop .cm-help-track i{display:block;height:100%;border-radius:99px;background:#16834a}
#infoPop .cm-help-bar-row.off .cm-help-track i{background:#8e8e93}
#infoPop .cm-help-bar-row b{text-align:right}
#infoPop .cm-help-table{width:100%;border-collapse:collapse;margin:10px 0;font-size:12px}
#infoPop .cm-help-table th,#infoPop .cm-help-table td{padding:8px 7px;text-align:right;border-bottom:1px solid #e5e5ea;font-variant-numeric:tabular-nums}
#infoPop .cm-help-table th:first-child,#infoPop .cm-help-table td:first-child{text-align:left}
#infoPop .cm-help-table th{color:#6e6e73;font-weight:600}
#infoPop .cm-help-takeaway{background:#f5f5f7;border-radius:12px;padding:10px 14px;margin:10px 0}
#infoPop .cm-help-takeaway ul{margin:6px 0 0;padding-left:18px}
#infoPop .cm-help-foot{font-size:11.5px;color:#6e6e73!important;margin-top:10px!important}</style></head><body><main class="wrap">
<header class="top"><div class="brand"><div class="logo">♫</div><div><div class="eyebrow">YOUR PERSONAL MUSIC CLOUD</div><h1>TeleFLAC</h1><p class="sub subtle">Channel manager · Library · Sources · Streaming · Service health</p></div></div><div class="actions"><span class="pill"><i id="healthdot" class="dot"></i><span id="health">Connecting…</span></span><button id="refresh" class="quiet">↻ Refresh</button></div></header>
<section class="hero hero2"><div class="heroText"><h2>All your music.<br>One beautiful place.</h2><p>Your Telegram music library, thoughtfully organized. Discover, manage and stream with ease.</p><div class="actions"><button id="scanNow" class="primary">▶ Scan for new songs</button><button id="export" class="quiet">⇩ Export report</button></div></div>
<aside id="nowCard" class="now" aria-live="polite"><div class="nowhead"><div class="nowtitle"><span class="eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>Now streaming</div><span class="nowvia">via Deplexo</span></div><div id="currentTracks" class="nowlist skel">Loading live streams</div></aside></section>
<nav class="tabs"><button class="tab active" data-tab="overview">Overview</button><button class="tab" data-tab="sources">Sources & indexing</button><button class="tab" data-tab="library">Music library</button><button class="tab" data-tab="activity">Activity & logs</button><button class="tab" data-tab="deployments">Deployments</button></nav>
<section id="overview" class="view active">
<div class="kpis">
<div class="card kpi"><div class="kpihead"><span class="kicker">Indexed songs</span><i class="chip c1">♫</i></div><div id="songs" class="metric">—</div></div>
<div class="card kpi"><div class="kpihead"><span class="kicker">Library size</span><i class="chip c2">▤</i></div><div id="librarySize" class="metric">—</div></div>
<div class="card kpi"><div class="kpihead"><span class="kicker">Sources</span><i class="chip c3">◎</i></div><div id="sourceCount" class="metric">—</div></div>
<div class="card kpi"><div class="kpihead"><span class="kicker"><span>Songs streamed<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Unique songs fully delivered.">i</button></span></span><i class="chip c4">▶</i></div><div id="played" class="metric">—</div></div>
</div>
<div class="card bw section" aria-label="Monthly bandwidth used"><div class="bwhead"><strong>Bandwidth used this month</strong><span class="pill">Provider data</span></div><div class="bwgrid"><div class="bwrow"><div class="bwtop"><span>Deplexo · this app</span><strong id="deplexoBandwidthPercent">—</strong></div><div id="deplexoBandwidthUsed" class="bwused">—</div><div class="bwtrack"><i id="deplexoBandwidthBar"></i></div><small id="deplexoBandwidthStatus">Waiting for Deplexo…</small></div><div class="bwrow"><div class="bwtop"><span>Render · this service</span><strong id="renderBandwidthPercent">—</strong></div><div id="renderBandwidthUsed" class="bwused">—</div><div class="bwtrack"><i id="renderBandwidthBar"></i></div><small id="renderBandwidthStatus">Waiting for Render…</small></div></div></div>
<div class="section">CACHE_OVERVIEW_SLOT</div>
<div class="ovgrid">BACKUP_OVERVIEW_SLOT
TEMP_OVERVIEW_SLOT
</div>
<div class="card scan section"><div class="split"><strong>Indexing progress</strong><span id="scanState" class="pill">Idle</span><strong id="scanPercent" class="metric" style="font-size:19px">—</strong></div><div class="track"><div id="scanBar" class="bar"></div></div><div class="scanmeta"><span id="scanMessage">Waiting for scan status…</span><span id="scanDetail"></span></div></div>
<div class="card section ovcard" id="ovHealthCard" aria-label="Service health"><div class="ovhead"><div><strong>Service health</strong><p class="sub" id="ovHealthSummary">Checking everything…</p></div><span id="ovHealthPill" class="ovpill tone-idle">Checking</span></div><div id="ovHealthItems" class="ovhealthlist"></div><ul id="ovHealthIssues" hidden></ul></div>

<div class="card section"><div class="sectionhead"><strong>Recent activity</strong><button class="quiet" data-goto="activity">View activity →</button></div><div id="recent" class="activity muted">No activity yet.</div></div></section>
<section id="sources" class="view"><div class="sectionhead"><div><strong>Telegram sources<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Add or remove channels and groups included in your library.">i</button></strong></div><button id="sourceRefresh" class="quiet">↻ Refresh list</button></div><div class="sectionhead section"><div><strong>Configured sources</strong></div></div><div class="toolbar"><input id="sourceSearch" class="input search" placeholder="Search source name or ID…"><select id="sourceSort" class="input" style="width:auto"><option value="songs">Most songs</option><option value="name">Name A–Z</option></select></div><div id="channels" class="channels section"><div class="empty">Loading sources…</div></div><div class="card formcard section"><strong>Add a source<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Your Telegram account must already have access to the source.">i</button></strong><form id="add"><label class="label" for="channel">Channel ID, @username or t.me link</label><input class="input" id="channel" placeholder="-1001234567890 or @username" maxlength="200" required><label class="label">Initial indexing mode</label><label class="choice"><input type="radio" name="initialMode" value="all" checked><span><b>Index all audio</b><small>Keep every valid audio post on the first scan.</small></span></label><label class="choice"><input type="radio" name="initialMode" value="popular"><span><b>One-time popularity filter</b><small>Keep songs with more than 5 reactions OR views above channel average. Future uploads are always indexed without filters.</small></span></label><div class="split" style="margin-top:12px"><span class="hint">The initial scan starts automatically.</span><button id="submit" class="primary">＋ Add source</button></div></form><div id="addStatus" class="status" role="status"></div></div><div class="note">Removing a source deletes its indexed songs and checkpoint. Copies from other channels remain.</div></section>
<section id="library" class="view">
<div class="sectionhead"><div><strong>Indexed music library</strong><p class="sub">Deleting here removes only the index entry, never the Telegram file.</p></div><button id="libraryRefresh" class="quiet">↻ Refresh library</button></div>
<div class="card panel section"><div class="grid" style="grid-template-columns:minmax(0,1fr)"><div><div class="kicker">Indexed source size</div><div id="storageAudio" class="metric">—</div></div></div></div>
<div class="card section">
<div class="toolbar"><input id="songSearch" class="input search" placeholder="Search title, artist, album, filename, source, message ID or song ID…"><select id="songFormat" class="input" style="width:auto"><option value="all">All formats</option><option value="flac">FLAC</option><option value="aac">AAC</option><option value="wav">WAV</option><option value="mp3">MP3</option><option value="opus">OPUS</option><option value="m4a">M4A</option><option value="ogg">OGG</option><option value="wma">WMA</option><option value="aif">AIF</option><option value="aiff">AIFF</option><option value="other">Other / unknown</option></select><select id="songSource" class="input" style="width:auto"><option value="">All sources</option></select><select id="songSort" class="input" style="width:auto"><option value="title">Title A–Z</option><option value="artist">Artist A–Z</option><option value="filename">Filename A–Z</option><option value="size">Largest first</option><option value="duration">Longest first</option><option value="newest">Newest first</option><option value="oldest">Oldest first</option></select></div><div class="toolbar section"><input id="minSize" class="input" type="number" min="0" placeholder="Min size MB" style="max-width:125px"><input id="maxSize" class="input" type="number" min="0" placeholder="Max size MB" style="max-width:125px"><input id="minDuration" class="input" type="number" min="0" placeholder="Min duration sec" style="max-width:145px"><input id="maxDuration" class="input" type="number" min="0" placeholder="Max duration sec" style="max-width:145px"><button id="clearSongFilters" class="quiet">Clear filters</button></div>
<div class="sectionhead section"><span id="songCount" class="muted">Loading library…</span><div class="actions"><button id="selectPage" class="quiet">Select page</button><button id="reindexSelected">Re-index selected</button><button id="deleteSelected" class="danger">Delete selected index</button></div></div>
<details class="section advanced"><summary><strong>More tools · duplicates, export, bulk delete</strong></summary><div class="toolbar section"><button id="findDuplicates" class="quiet">Find duplicates</button><button id="exportSongs" class="quiet">Export CSV</button><button id="exportSongsJson" class="quiet">Export JSON</button><button id="deleteFormat" class="danger quiet">Delete all entries in selected format</button></div></details>
<div id="songRows" class="section"><div class="empty">Loading indexed songs…</div></div><div id="songDetails" class="card section" hidden></div><div id="duplicateResults" class="card section" hidden></div>
<div class="sectionhead section"><button id="songPrev" class="quiet">← Previous</button><span id="songPage" class="muted">Page 1</span><button id="songNext" class="quiet">Next →</button></div>
<div id="songStatus" class="status" role="status"></div>
</div></section>
<section id="deployments" class="view"><div class="sectionhead"><div><strong>Deployment monitor<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Live resource usage and build/runtime output from both hosting services. Auto refresh runs every 15 seconds while this tab is open and can be switched off.">i</button></strong></div><div class="toolbar"><button id="deployRender" class="primary">↻ Deploy latest Render commit</button><button id="autoRefresh" class="quiet" aria-pressed="true">Auto refresh: ON</button><button id="deploymentRefresh" class="quiet">↻ Refresh now</button></div></div><div class="card panel section"><div class="sectionhead"><div><strong>Live resource usage<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="CPU and RAM as reported by the Render and Deplexo APIs.">i</button></strong></div><span class="pill">Live</span></div><div class="split2"><div><strong>Render · Controller</strong><div class="mini"><div><span>CPU</span><strong id="renderCpu">—</strong><small id="renderCpuDetail">of container limit</small></div><div><span>RAM</span><strong id="renderRam">—</strong><small id="renderRamDetail">— / — MB</small></div></div></div><div><strong>Deplexo · Audio delivery</strong><div class="mini"><div><span>CPU</span><strong id="deplexoCpu">—</strong><small id="deplexoCpuDetail">of container limit</small></div><div><span>RAM</span><strong id="deplexoRam">—</strong><small id="deplexoRamDetail">— / — MB</small></div></div></div></div><p class="hint" id="resourceStatus">Waiting for live resource metrics…</p></div><div class="deploygrid section"><div class="card deploypanel"><div class="sectionhead"><div><strong>Render · Controller</strong><div id="renderDeployStatus" class="deploystatus">Waiting for API</div></div><span class="pill">Render</span></div><div id="renderDeployMeta" class="deploymeta">Latest deployment and commit details</div><pre id="renderDeployLogs" class="logbox">Waiting for Render logs…</pre></div><div class="card deploypanel"><div class="sectionhead"><div><strong>Deplexo · Audio delivery</strong><div id="deplexoDeployStatus" class="deploystatus">Waiting for API</div></div><span class="pill">Deplexo</span></div><div id="deplexoDeployMeta" class="deploymeta">Latest deployment and commit details</div><pre id="deplexoDeployLogs" class="logbox">Waiting for Deplexo logs…</pre></div></div><p id="deploymentHelp" class="hint section">The Render button queues the latest commit on Render’s connected branch without clearing build cache. Confirm before deploying. Deplexo is monitored here but is not redeployed from this dashboard. Credentials stay server-side.</p><details class="card section advanced"><summary><strong>Advanced · audio delivery counters</strong></summary><div class="card panel section"><div class="sectionhead"><div><strong>Audio delivery · local counters</strong><p class="sub">Audio is delivered straight to your player by Deplexo</p></div></div>
<div class="bigfig"><div class="kicker"><span>Total audio transferred<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Audio bytes delivered by each service since its last restart. These live counters are not the providers’ authoritative monthly billing meters.">i</button></span></div><div id="totalAudioBytes" class="metric skel">—</div></div>
<div class="mini"><div><span>Streamed by Deplexo</span><strong id="deliveryBytes" class="skel">—</strong></div><div><span>Served directly by Render</span><strong id="sent">—</strong></div><div><span>Streams · done / started</span><strong id="streams">—</strong></div><div><span>Deplexo streams</span><strong id="deliveryStreams" class="skel">—</strong></div><div><span>Active streams</span><strong id="activeStreams">—</strong></div></div></div></details></section>
<section id="activity" class="view"><div class="sectionhead"><div><strong>Activity & logs</strong></div><button id="activityRefresh" class="quiet">↻ Refresh</button></div><div class="card section"><strong>Diagnostics<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Export report downloads stats and recent events only. It never includes your Telegram session or manager secret.">i</button></strong><div class="row"><span class="muted">Telegram connection</span><strong id="diagTelegram">—</strong></div><div class="row"><span class="muted">Index ready</span><strong id="diagReady">—</strong></div><div class="row"><span class="muted">Saved Messages snapshot</span><strong id="diagSnapshot">—</strong></div><div class="row"><span class="muted">Deplexo delivery</span><strong id="diagDeplexo">—</strong></div><div class="row"><span class="muted">Deplexo streams now</span><strong id="diagDeplexoStreams">—</strong></div><div class="row"><span class="muted">Failed / busy-rejected streams</span><strong id="diagDeplexoFail">—</strong></div><div class="row"><span class="muted">Deplexo uptime · memory</span><strong id="diagDeplexoUp">—</strong></div></div><div class="card section"><div class="sectionhead"><strong>System activity <button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Shows recent activity from Telegram, indexing, cache, backups, Deplexo and the dashboard. Scroll down to browse older events. INFO means normal activity, WARN means something needs attention, and ERROR means something failed. Use the filter to show warnings or errors only. Recovered or Automatic retry means the system handled the issue; Needs attention means you may need to check it. The list refreshes when you open this tab or press Update.">i</button></strong><div class="toolbar"><select id="centralActivityFilter" class="input" style="width:auto"><option value="">All events</option><option value="error">Errors</option><option value="warn">Warnings</option></select><button id="centralActivityRefresh" class="quiet">↻ Update</button></div></div><div id="centralActivity" class="activity">Loading system activity…</div><p id="centralActivityMeta" class="hint">Telegram, Deplexo runtime, indexing, backup, cache and dashboard events.</p></div></section>
<section id="settings" class="view"><div class="sectionhead"><div><strong>Usage settings<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Compare provider-reported Deplexo usage against a monthly allowance you enter.">i</button></strong></div></div><div class="card formcard"><strong>Bandwidth planning<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Deplexo Free includes 100 GB/month shared across your Deplexo account; Render Hobby includes 5 GB/month shared across your Render workspace. Deplexo bandwidth comes only from its API’s monthly counter for this app. Render bandwidth comes from Render’s metrics API for this service only; it is not the workspace billing meter. A value that cannot be read is shown as Unavailable.">i</button></strong><label class="label" for="budget">Deplexo monthly transfer allowance (GB)</label><div class="toolbar"><input id="budget" class="input budget" type="number" min="0.1" step="0.1" placeholder="e.g. 100"><button id="saveBudget" class="primary">Save allowance</button></div><div class="section split"><span class="muted">Remaining</span><strong id="remaining">Not configured</strong></div><div class="track"><div id="budgetBar" class="bar"></div></div><p id="budgetNote" class="hint">Enter your monthly allowance to see an estimate.</p></div><div class="card section"><strong>Indexing behavior<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Manual scan checks for new posts; it does not intentionally rebuild or clear the existing index.">i</button></strong><div class="row"><span class="muted">Scheduled scans</span><strong>Incremental</strong></div><div class="row"><span class="muted">New audio uploads</span><strong>All valid audio included</strong></div><div class="row"><span class="muted">Popularity filter</span><strong>Initial scan only</strong></div><div class="row"><span class="muted">Recovery snapshot</span><strong>Telegram Saved Messages</strong></div></div></section><footer class="footer">TeleFLAC · Private manager · Process-local counters reset after restart</footer></main>
<style>
.skel{color:transparent!important;border-radius:9px;background:linear-gradient(90deg,#ececf0 25%,#f7f7fa 50%,#ececf0 75%);background-size:200% 100%;animation:skel 1.3s ease-in-out infinite;user-select:none}
.metric.skel{width:7ch;max-width:100%;height:1.15em;overflow:hidden}
.activity.skel{width:70%;height:1.4em;overflow:hidden}
@keyframes skel{to{background-position:-200% 0}}
.stale{opacity:.55}
.metric,#currentTracks{transition:opacity .3s}
.metric{font-variant-numeric:tabular-nums}
@media(prefers-reduced-motion:reduce){.skel{animation:none}}
</style>
<script>
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];let stats=null,channels=[];const fmt=n=>{n=Number(n)||0;const u=["B","KB","MB","GB","TB"];let i=0;while(n>=1024&&i<u.length-1){n/=1024;i++}return n.toFixed(i?2:0)+" "+u[i]},num=n=>(Number(n)||0).toLocaleString(),dur=ms=>{let s=Math.floor((Number(ms)||0)/1000),d=Math.floor(s/86400);s%=86400;let h=Math.floor(s/3600);s%=3600;let m=Math.floor(s/60);s%=60;return d?d+"d "+h+"h":h?h+"h "+m+"m":m?m+"m "+s+"s":s+"s"};
const managerAdminBase=location.pathname.slice(0,location.pathname.lastIndexOf("/manage"))+"/admin/";
window.addEventListener("error",e=>{const h=document.querySelector("#health");if(h)h.textContent="Dashboard script error: "+(e.message||"unknown error")});
window.addEventListener("unhandledrejection",e=>{const h=document.querySelector("#health");if(h)h.textContent="Dashboard request error: "+(e.reason?.message||String(e.reason||"unknown error"))});
const healthLabel=document.querySelector("#health");if(healthLabel)healthLabel.textContent="Loading dashboard…";
const apiInflight=new Map();
async function apiOnce(path,opts={}){const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000),ext=opts.signal;if(ext){if(ext.aborted)throw Object.assign(Error("cancelled"),{cancelled:true});ext.addEventListener("abort",()=>controller.abort(),{once:true})}try{const r=await fetch(new URL(managerAdminBase+path,location.origin),{cache:"no-store",...opts,signal:controller.signal});let j={};try{j=await r.json()}catch{}if(!r.ok){const err=Error(j.error||"Request failed ("+r.status+")");err.status=r.status;err.retryable=r.status===429||r.status===502||r.status===503||r.status===504;throw err}return j}catch(e){if(e.name==="AbortError"&&ext?.aborted)throw Object.assign(Error("cancelled"),{cancelled:true});if(e.name==="AbortError"){const err=Error("The server is slow to respond right now, so the last known data stays on screen.");err.timeout=true;throw err}if(e.name==="TypeError")e.retryable=true;throw e}finally{clearTimeout(timer)}}
async function apiGet(path,opts){let last;for(let i=0;i<2;i++){try{return await apiOnce(path,opts)}catch(e){last=e;if(!e.retryable||i===1)break;await new Promise(r=>setTimeout(r,700+Math.random()*500))}}throw last}
function api(path,opts={}){const method=String(opts.method||"GET").toUpperCase();if(method!=="GET")return apiOnce(path,opts);if(apiInflight.has(path))return apiInflight.get(path);const p=apiGet(path,opts).finally(()=>apiInflight.delete(path));apiInflight.set(path,p);return p}
function tab(id){const target=document.getElementById(id);if(!target||!target.classList.contains("view"))return;$$(".tab[data-tab]").forEach(x=>{const active=x.dataset.tab===id;x.classList.toggle("active",active);x.setAttribute("aria-selected",active?"true":"false")});$$(".view").forEach(x=>x.classList.toggle("active",x===target));if(id==="library")loadSongs();if(id==="sources")renderChannels();if(id==="activity"&&stats){loadCentralActivity()}if(Date.now()-lastStatsAt>10000&&!document.hidden)refresh();if(id==="deployments")loadDeploymentLogs();syncDeployTimer();schedulePoll()}document.querySelector(".tabs")?.addEventListener("click",e=>{const button=e.target.closest("button[data-tab]");if(!button)return;e.preventDefault();tab(button.dataset.tab)});$$("[data-goto]").forEach(x=>x.addEventListener("click",e=>{e.preventDefault();tab(x.dataset.goto)}));
let deploymentLoading=false,lastDeployOk=null,deployTimer=null,loading=false,forceTel=false,failStreak=0,lastStatsAt=0,lastStatsOk=null,pollTimer=null,sectionErrors=[];
function safe(label,fn){try{fn()}catch(error){sectionErrors.push(label);console.error("TeleFLAC dashboard section failed: "+label,error)}}
function readableDeplexoLine(raw){
 let value=String(raw??"").replace(/\\x1b\\[[0-9;]*m/g,"").trim();
 if(!value)return "";
 let parsed=null;
 try{parsed=JSON.parse(value)}catch{}
 if(parsed&&typeof parsed==="object"){
  const time=parsed.timestamp||parsed.time||parsed.createdAt||parsed.created_at;
  const date=time?(Number.isFinite(Number(time))?new Date(Number(time)<1e12?Number(time)*1000:Number(time)):new Date(time)):null;
  const stamp=date&&!Number.isNaN(date.getTime())?date.toLocaleTimeString():"";
  const level=String(parsed.level||parsed.severity||parsed.status||"INFO").toUpperCase();
  const message=parsed.message||parsed.msg||parsed.event||parsed.error?.message||parsed.error||parsed.text||"";
  const details=[];
  for(const [k,v] of Object.entries(parsed))if(!["timestamp","time","createdAt","created_at","level","severity","status","message","msg","event","error","text"].includes(k)&&v!=null&&typeof v!=="object")details.push(k.replace(/([A-Z])/g," $1").toLowerCase()+": "+v);
  return [stamp,level,message||"Log event",...details].filter(Boolean).join(" · ");
 }
 let m=value.match(/^\\[Delivery\\]\\s*start\\s*·\\s*(.*?)\\s*·\\s*(full file|bytes\\s+\\d+\\s*-\\s*\\d+)\\s*·\\s*(.+)$/i);
 if(m)return "STREAM STARTED · "+m[1]+" · "+(m[2].toLowerCase()==="full file"?"Full file requested":"Byte range "+m[2].replace(/^bytes\\s*/i,""))+" · "+m[3];
 m=value.match(/^\\[Delivery\\]\\s*done\\s*·\\s*(.*?)\\s*·\\s*(.+)$/i);
 if(m)return "TRANSFER COMPLETE · "+m[1]+" delivered · "+m[2];
 m=value.match(/^\\[Delivery\\]\\s*stopped by player\\s*·\\s*sent\\s+(.+?)\\s+of\\s+(.+)$/i);
 if(m)return "PLAYER STOPPED REQUEST · "+m[1]+" transferred out of "+m[2]+" requested";
 m=value.match(/^\\[Delivery\\]\\s*chunk_retry\\s*·\\s*(.*)$/i);
 if(m)return "CHUNK RETRY · "+m[1];
 if(/^sender already has some hanging states\\. reconnecting$/i.test(value))return "TELEGRAM CONNECTION · Sender stalled; reconnecting to Telegram";
 if(/^Error:\\s*TIMEOUT$/i.test(value))return "TELEGRAM CONNECTION WARNING · Telegram update loop timed out";
 if(/Cannot send requests while disconnected/i.test(value))return "TELEGRAM CHUNK RETRY · Disconnected during transfer; retrying chunk";
 if(/Telegram delivery disabled/i.test(value))return "DELIVERY SERVICE · Listening, but Telegram delivery is disabled";
 if(/Telegram delivery enabled/i.test(value))return "DELIVERY SERVICE · Listening with Telegram delivery enabled";
 if(/^\\[Delivery\\] ready/i.test(value))return "DELIVERY READY · Telegram connected";
 value=value.replace(/^\\[?(BUILD|RUNTIME)\\]?\\s*[:|·-]?\\s*/i,(_,kind)=>kind.toUpperCase()+" · ");
 const match=value.match(/^(\\d{4}-\\d\\d-\\d\\d[T ][^ ]+)\\s+(?:\\[?([A-Z]+)\\]?\\s+)?(.*)$/);
 if(match){const d=new Date(match[1]);const stamp=Number.isNaN(d.getTime())?match[1]:d.toLocaleTimeString();return [stamp,match[2]||"INFO",match[3]].join(" · ")}
 return value.replace(/\b(error|fatal|failed)\b/ig,"⚠ $1").replace(/\b(warn|warning)\b/ig,"⚡ $1");
}
function panelLogs(panel,statusId,metaId,logsId){
const status=$(statusId),meta=$(metaId),logs=$(logsId),latest=panel?.latest||{};
status.textContent=panel?.status||(!panel?.configured?"Not configured":"Unavailable");
status.className="deploystatus "+(/live|success|succeeded|ready/i.test(status.textContent)?"ok":/fail|error|unavailable/i.test(status.textContent)?"bad":"");
meta.textContent=latest.id?"Deploy "+latest.id+" · "+(latest.commit||"commit unavailable")+(latest.message?" · "+latest.message:"")+(latest.createdAt?" · "+new Date(latest.createdAt).toLocaleString():""):(panel?.message||panel?.error||"No deployment metadata returned.");
const lines=panel?.logs||[];
const readable=logsId==="#deplexoDeployLogs"?lines.map(readableDeplexoLine).filter(Boolean):lines;
logs.textContent=readable.length?readable.join("\\n"):(panel?.error||panel?.message||"No logs returned yet.");
if(panel?.error)logs.textContent+="\\n\\n"+(panel.stale?"Provider unavailable, showing the last successful data from "+(panel.lastSuccessAt?new Date(panel.lastSuccessAt).toLocaleTimeString():"earlier")+": ":"API issue: ")+panel.error;
}
const AUTO_KEY="teleflac-deploy-auto";
function autoOn(){try{return localStorage.getItem(AUTO_KEY)!=="off"}catch{return true}}
function syncDeployTimer(){clearInterval(deployTimer);deployTimer=null;const on=autoOn(),btn=$("#autoRefresh");if(btn){btn.setAttribute("aria-pressed",on?"true":"false");btn.textContent="Auto refresh: "+(on?"ON":"OFF")}if(on&&$("#deployments")?.classList.contains("active"))deployTimer=setInterval(()=>{if(!document.hidden)loadDeploymentLogs()},15000)}
async function loadDeploymentLogs(manual){
if(deploymentLoading)return;deploymentLoading=true;
$("#deploymentRefresh").disabled=true;
try{const result=await api("deployments"+(manual===true?"?refresh=1":""));safe("render logs",()=>panelLogs(result.render,"#renderDeployStatus","#renderDeployMeta","#renderDeployLogs"));safe("deplexo logs",()=>panelLogs(result.deplexo,"#deplexoDeployStatus","#deplexoDeployMeta","#deplexoDeployLogs"));lastDeployOk=Date.now();$("#deploymentHelp").textContent="Last checked "+new Date(result.checkedAt||Date.now()).toLocaleTimeString()+". Render API key and Deplexo logs:read token remain server-side."}
catch(error){$("#deploymentHelp").textContent="Could not refresh logs right now ("+error.message+"). The last successful logs stay on screen.";if(!lastDeployOk){$("#renderDeployLogs").textContent=error.message;$("#deplexoDeployLogs").textContent=error.message}}
finally{deploymentLoading=false;$("#deploymentRefresh").disabled=false}
}
$("#deploymentRefresh").onclick=async()=>{forceTel=true;await Promise.allSettled([loadDeploymentLogs(true),refresh()])};
$("#autoRefresh").onclick=()=>{try{localStorage.setItem(AUTO_KEY,autoOn()?"off":"on")}catch{}syncDeployTimer();if(autoOn())loadDeploymentLogs()};
$("#deployRender").onclick=async()=>{
 const button=$("#deployRender"),help=$("#deploymentHelp");
 if(!confirm("Deploy the latest commit from the branch connected to Render? This will start a new Render deployment."))return;
 button.disabled=true;button.textContent="Queueing Render deploy…";help.textContent="Sending deployment request to Render…";
 try{
  const result=await api("deploy-render",{method:"POST"});
  help.textContent="Render accepted deployment "+(result.id||"request")+" · status: "+(result.status||"queued")+". Refreshing deployment logs…";
  await loadDeploymentLogs(true);
 }catch(error){help.textContent="Render deployment was not confirmed: "+error.message}
 finally{button.disabled=false;button.textContent="↻ Deploy latest Render commit"}
};

async function loadCentralActivity(){const box=$("#centralActivity");if(!box)return;try{const severity=$("#centralActivityFilter")?.value||"";const q=new URLSearchParams({limit:"400"});if(severity)q.set("severity",severity);const j=await api("activity?"+q);box.replaceChildren();if(!j.events?.length){box.textContent="No matching system events yet.";$("#centralActivityMeta").textContent="The central activity log is connected.";return}for(const e of j.events.slice().reverse()){const row=document.createElement("div");row.className="event";const head=document.createElement("div");head.style.display="flex";head.style.justifyContent="space-between";head.style.gap="10px";const title=document.createElement("strong");title.textContent=e.title||e.event||"System event";const sev=document.createElement("span");sev.textContent=String(e.severity||"info").toUpperCase()+(e.count>1?" ×"+e.count:"");sev.style.color=e.severity==="error"?"#c62828":e.severity==="warn"?"#9a6700":"#6e6e73";head.append(title,sev);const msg=document.createElement("div");msg.textContent=e.message||"";const meta=document.createElement("div");meta.className="time";meta.textContent=[e.service,e.category,new Date(e.lastTs||e.ts).toLocaleString(),e.recovery==="recovered"?"Recovered":e.recovery==="auto"?"Automatic retry":e.recovery==="attention"?"Needs attention":""].filter(Boolean).join(" · ");row.append(head,msg,meta);box.append(row)}const c=j.counts||{};$("#centralActivityMeta").textContent=[j.events.length+" events shown",num(c.errors)+" errors",num(c.warnings)+" warnings",c.needsAttention?num(c.needsAttention)+" need attention":"No unresolved issues"].join(" · ")}catch(e){box.textContent="Could not load system activity: "+e.message}}
function events(items,target){target.replaceChildren();if(!items?.length){target.textContent="No activity recorded during this process uptime.";return}for(const e of items){const d=document.createElement("div");d.className="event";const t=document.createElement("div");t.textContent=(e.label||(e.type||"event").replace(/_/g," "))+(e.title?" · "+e.title:"")+(e.artist?" — "+e.artist:"")+(e.query?' · "'+e.query+'"':"")+(e.bytes?" · "+fmt(e.bytes):"");const tm=document.createElement("div");tm.className="time";tm.textContent=e.at?new Date(e.at).toLocaleString():"";d.append(t,tm);target.append(d)}}
function renderChannels(){const root=$("#channels"),q=$("#sourceSearch").value.toLowerCase().trim();let rows=channels.filter(c=>(c.title||c.ref||"").toLowerCase().includes(q)||String(c.ref||"").toLowerCase().includes(q)||String(c.peerId||"").includes(q));rows.sort($("#sourceSort").value==="name"?(a,b)=>(a.title||a.ref).localeCompare(b.title||b.ref):(a,b)=>(b.songs||0)-(a.songs||0));root.replaceChildren();if(!rows.length){const e=document.createElement("div");e.className="empty";e.textContent=channels.length?"No sources match your search.":"No sources configured. Add your first Telegram channel below.";root.append(e);return}for(const c of rows){const card=document.createElement("article");card.className="channel";const name=document.createElement("div");name.className="channelname";name.textContent=c.title||c.ref;const ref=document.createElement("div");ref.className="ref";ref.textContent=c.ref+(c.peerId?" · "+c.peerId:"");const st=document.createElement("div");st.className="channelstats";const a=document.createElement("div"),b=document.createElement("div");a.innerHTML="<strong>"+num(c.songs)+"</strong><span>INDEXED SONGS</span>";b.innerHTML="<strong>"+fmt(c.bytes||0)+"</strong><span>INDEXED SIZE</span>";st.append(a,b);const btn=document.createElement("button");btn.className="danger";btn.textContent="Remove source";btn.onclick=async()=>{if(!confirm("Remove "+(c.title||c.ref)+" and delete its indexed tracks? Copies from other sources remain."))return;btn.disabled=true;try{const out=await api("channels/"+encodeURIComponent(c.peerId||c.ref),{method:"DELETE"});$("#addStatus").textContent="Removed source and "+num(out.removedSongs)+" indexed tracks.";await refresh()}catch(e){$("#addStatus").textContent=e.message;btn.disabled=false}};const browse=document.createElement("button");browse.className="quiet";browse.textContent="View indexed songs";browse.onclick=()=>{tab("library");$("#songSource").value=String(c.peerId||"");resetSongPage()};const actions=document.createElement("div");actions.className="toolbar";actions.append(browse,btn);card.append(name,ref,st,actions);root.append(card)}}
let songPage=1,songPages=1,songRows=[],selectedSongs=new Set(),songDebounce=null;
function songQuery(){return new URLSearchParams({q:$("#songSearch").value,format:$("#songFormat").value,source:$("#songSource").value,sort:$("#songSort").value,minSize:String((Number($("#minSize").value)||0)*1024*1024),maxSize:String((Number($("#maxSize").value)||0)*1024*1024),minDuration:$("#minDuration").value,maxDuration:$("#maxDuration").value,page:String(songPage),limit:"50"}).toString()}
function renderSongRows(){const root=$("#songRows");root.replaceChildren();if(!songRows.length){const e=document.createElement("div");e.className="empty";e.textContent="No indexed songs match these filters.";root.append(e);return}
const table=document.createElement("div");table.style.overflowX="auto";const t=document.createElement("table");t.style.cssText="width:100%;border-collapse:collapse;font-size:12px;min-width:720px";
const head=document.createElement("tr");for(const label of ["","Song","Album","Format","Size","Duration","Source","Message ID","Inspect"]){const th=document.createElement("th");th.textContent=label;th.style.cssText="text-align:left;padding:10px;border-bottom:1px solid #354862;color:#91a2ba";head.append(th)}t.append(head);
for(const song of songRows){const tr=document.createElement("tr");tr.style.borderBottom="1px solid #263449";const check=document.createElement("input");check.type="checkbox";check.checked=selectedSongs.has(song.id);check.onchange=()=>check.checked?selectedSongs.add(song.id):selectedSongs.delete(song.id);const td0=document.createElement("td");td0.style.padding="10px";td0.append(check);tr.append(td0);
const td=document.createElement("td");td.style.padding="10px";const strong=document.createElement("strong");strong.textContent=song.title;const small=document.createElement("div");small.className="ref";small.textContent=(song.artist||"Unknown artist")+" · "+(song.fileName||"No filename");td.append(strong,small);tr.append(td);
for(const value of [song.album||"—",song.format.toUpperCase(),fmt(song.size),song.duration?dur(song.duration*1000):"—",song.source,String(song.msgId||"—")]){const cell=document.createElement("td");cell.textContent=value;cell.style.padding="10px";tr.append(cell)}const action=document.createElement("td");action.style.padding="8px";const inspect=document.createElement("button");inspect.textContent="Details";inspect.onclick=()=>showSongDetails(song.id);action.append(inspect);tr.append(action);t.append(tr)}table.append(t);root.append(table)}
let songAbort=null;
async function loadSongs(){const root=$("#songRows");root.textContent="Loading indexed songs…";songAbort?.abort();const ctl=songAbort=new AbortController();try{const j=await api("songs?"+songQuery(),{signal:ctl.signal});songRows=j.songs||[];songPages=j.pages||1;$("#songCount").textContent=num(j.total)+" matching indexed songs · "+num(selectedSongs.size)+" selected";$("#songPage").textContent="Page "+j.page+" of "+j.pages;$("#songPrev").disabled=j.page<=1;$("#songNext").disabled=j.page>=j.pages;const sel=$("#songSource"),old=sel.value;sel.replaceChildren(new Option("All sources",""));for(const c of j.sources||[])sel.add(new Option(c.title,c.peerId));sel.value=old;renderSongRows()}catch(e){if(e.cancelled)return;root.textContent=e.message;$("#songStatus").textContent=e.message}}
async function showSongDetails(id){const box=$("#songDetails");box.hidden=false;box.textContent="Loading song details…";try{const s=await api("songs/"+encodeURIComponent(id));box.replaceChildren();const h=document.createElement("strong");h.textContent=s.title+" · "+(s.artist||"Unknown artist");box.append(h);const fields=[["Album",s.album||"Not present in Telegram metadata"],["Filename",s.fileName],["Format / MIME",s.format+" · "+s.mime],["Size",fmt(s.size)],["Duration",s.duration?dur(s.duration*1000):"Unknown"],["Source",s.source],["Telegram peer ID",s.peerId],["Message ID",s.msgId],["Telegram message date",s.date?new Date(s.date*1000).toLocaleString():"Not recorded in older index entry"],["Index status",s.indexed?"Indexed":"Missing"]];for(const [k,v] of fields){const p=document.createElement("div");p.className="row";const a=document.createElement("span"),b=document.createElement("strong");a.textContent=k;b.textContent=String(v??"—");p.append(a,b);box.append(p)}if(s.telegramMessageUrl){const a=document.createElement("a");a.href=s.telegramMessageUrl;a.target="_blank";a.rel="noopener";a.textContent="Open Telegram message";box.append(a)}const controls=document.createElement("div");controls.className="toolbar section";const test=document.createElement("button");test.textContent="Test Telegram stream";test.onclick=async()=>{test.disabled=true;test.textContent="Testing…";try{const out=await api("songs/"+encodeURIComponent(id)+"/test",{method:"POST"});$("#songStatus").textContent=out.message+" ("+fmt(out.bytesTested)+")"}catch(e){$("#songStatus").textContent="Playback test failed: "+e.message}finally{test.disabled=false;test.textContent="Test Telegram stream"}};const remove=document.createElement("button");remove.className="danger";remove.textContent="Remove index entry";remove.onclick=async()=>{if(!confirm("Remove this song from the TeleFLAC index only? The Telegram message and audio file will remain untouched."))return;remove.disabled=true;try{const out=await api("songs",{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({ids:[id]})});selectedSongs.delete(id);$("#songStatus").textContent="Removed "+num(out.removed)+" index entry. Telegram audio is untouched.";box.hidden=true;await loadSongs();await refresh()}catch(e){$("#songStatus").textContent="Remove failed: "+e.message;remove.disabled=false}};const close=document.createElement("button");close.className="quiet";close.textContent="Close details";close.onclick=()=>box.hidden=true;controls.append(test,remove,close);box.append(controls)}catch(e){box.textContent="Could not load details: "+e.message}}
async function findDuplicates(){const box=$("#duplicateResults");box.hidden=false;box.textContent="Checking the indexed library for likely duplicates…";try{const out=await api("duplicates");box.replaceChildren();const h=document.createElement("strong");h.textContent=out.totalGroups+" candidate duplicate groups · "+out.totalEntries+" entries";box.append(h);const note=document.createElement("p");note.className="hint";note.textContent=out.note+" Matches require normalized title, artist, duration and exact file size; review before deleting.";box.append(note);if(!out.groups.length){const p=document.createElement("p");p.textContent="No likely duplicates found.";box.append(p)}for(const group of out.groups){const g=document.createElement("div");g.className="section";for(const song of group.songs){const p=document.createElement("div");p.className="row";const label=document.createElement("span");label.textContent=song.title+" · "+(song.artist||"Unknown artist")+" · "+song.peerId+" · message "+song.msgId;const pick=document.createElement("button");pick.textContent="Inspect";pick.onclick=()=>showSongDetails(song.id);p.append(label,pick);g.append(p)}box.append(g)}}catch(e){box.textContent="Duplicate scan failed: "+e.message}}
function resetSongPage(){songPage=1;loadSongs()}
$("#libraryRefresh").onclick=loadSongs;$("#findDuplicates").onclick=findDuplicates;$("#clearSongFilters").onclick=()=>{["songSearch","minSize","maxSize","minDuration","maxDuration"].forEach(id=>$("#"+id).value="");$("#songFormat").value="all";$("#songSource").value="";$("#songSort").value="title";resetSongPage()};$("#songSearch").oninput=()=>{clearTimeout(songDebounce);songDebounce=setTimeout(resetSongPage,250)};["songFormat","songSource","songSort","minSize","maxSize","minDuration","maxDuration"].forEach(id=>$("#"+id).onchange=resetSongPage);
$("#songPrev").onclick=()=>{if(songPage>1){songPage--;loadSongs()}};$("#songNext").onclick=()=>{if(songPage<songPages){songPage++;loadSongs()}};
$("#selectPage").onclick=()=>{for(const s of songRows)selectedSongs.add(s.id);loadSongs()};
$("#deleteSelected").onclick=async()=>{const ids=[...selectedSongs];if(!ids.length)return $("#songStatus").textContent="Select at least one song.";if(ids.length>5000)return $("#songStatus").textContent="Select at most 5,000 entries per delete operation.";if(!confirm("Delete "+ids.length+" selected index entr"+(ids.length===1?"y":"ies")+"? Telegram messages and audio files will NOT be deleted."))return;try{const out=await api("songs",{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({ids})});selectedSongs.clear();$("#songStatus").textContent="Deleted "+num(out.removed)+" index entries. Telegram files are untouched.";await loadSongs();await refresh()}catch(e){$("#songStatus").textContent=e.message}};
$("#deleteFormat").onclick=async()=>{const f=$("#songFormat").value;if(f==="all")return $("#songStatus").textContent="Choose one specific audio format first.";if(!confirm("Delete every indexed "+f.toUpperCase()+" entry from all sources? Telegram files will NOT be deleted."))return;try{const out=await api("songs",{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({format:f})});selectedSongs.clear();$("#songStatus").textContent="Deleted "+num(out.removed)+" "+f.toUpperCase()+" index entries. Telegram files are untouched.";await loadSongs();await refresh()}catch(e){$("#songStatus").textContent=e.message}};
$("#reindexSelected").onclick=async()=>{const ids=[...selectedSongs];if(!ids.length)return $("#songStatus").textContent="Select songs to re-index.";if(ids.length>500)return $("#songStatus").textContent="Select at most 500 songs per re-index operation.";try{const out=await api("songs/reindex",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({ids})});$("#songStatus").textContent="Re-indexed "+num(out.indexed)+" songs; "+num(out.missing)+" unavailable.";await loadSongs();await refresh()}catch(e){$("#songStatus").textContent=e.message}};
$("#exportSongsJson").onclick=async()=>{try{const params=new URLSearchParams({q:$("#songSearch").value,format:$("#songFormat").value,source:$("#songSource").value,sort:$("#songSort").value,minSize:String((Number($("#minSize").value)||0)*1024*1024),maxSize:String((Number($("#maxSize").value)||0)*1024*1024),minDuration:$("#minDuration").value,maxDuration:$("#maxDuration").value,page:"1",limit:"100"});let j=await api("songs?"+params);const all=[...j.songs];for(let p=2;p<=j.pages;p++){params.set("page",String(p));j=await api("songs?"+params);all.push(...j.songs)}const blob=new Blob([JSON.stringify({exportedAt:new Date().toISOString(),total:all.length,songs:all},null,2)],{type:"application/json"});const url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="teleflac-library.json";a.click();URL.revokeObjectURL(url);$("#songStatus").textContent="Exported "+num(all.length)+" songs as JSON."}catch(e){$("#songStatus").textContent="JSON export failed: "+e.message}};$("#exportSongs").onclick=async()=>{try{const params=new URLSearchParams({q:$("#songSearch").value,format:$("#songFormat").value,source:$("#songSource").value,sort:$("#songSort").value,minSize:String((Number($("#minSize").value)||0)*1024*1024),maxSize:String((Number($("#maxSize").value)||0)*1024*1024),minDuration:$("#minDuration").value,maxDuration:$("#maxDuration").value,page:"1",limit:"100"});const all=[];let j=await api("songs?"+params);all.push(...j.songs);for(let p=2;p<=j.pages;p++){params.set("page",String(p));j=await api("songs?"+params);all.push(...j.songs)}const cols=["title","artist","album","format","size","duration","source","peerId","msgId","date","id","fileName"];const csv=[cols.join(","),...all.map(x=>cols.map(k=>'"'+String(x[k]??"").replace(/"/g,'""')+'"').join(","))].join("\\n");const url=URL.createObjectURL(new Blob([csv],{type:"text/csv"})),a=document.createElement("a");a.href=url;a.download="teleflac-library.csv";a.click();URL.revokeObjectURL(url)}catch(e){$("#songStatus").textContent=e.message}};
function budgetUpdate(){if(!stats)return;const gb=Number($("#budget").value),u=stats.telemetry?.deplexo?.usage,used=u?.value?.bandwidthUsedBytes,ok=gb>0&&typeof used==="number";$("#remaining").textContent=!(gb>0)?"Not configured":ok?fmt(Math.max(0,gb*1024**3-used))+(u.status==="stale"?" · STALE":""):"Unavailable";$("#budgetNote").textContent=!(gb>0)?"Set the Deplexo monthly transfer allowance.":ok?"Based on "+gb+" GB minus "+fmt(used)+" reported by the Deplexo API for this app.":"Deplexo app usage is unavailable"+(u?.error?.message?": "+u.error.message:".");$("#budgetBar").style.width=ok?Math.min(100,used/(gb*1024**3)*100)+"%":"0%";$("#budgetBar").style.background=ok&&used/(gb*1024**3)>.85?"#f6c66b":""}
let deliveryLast=null,deliveryAt=0;const pageStart=Date.now(),reduceMotion=!!(window.matchMedia&&matchMedia("(prefers-reduced-motion: reduce)").matches);
/* Shows render(values) in el, counting smoothly from what is on screen to the new values. */
function tween(el,target,render,ms){
if(!el)return;el.classList.remove("skel");
const to=target.map(n=>Number(n)||0);
if(el._raf){cancelAnimationFrame(el._raf);el._raf=0}
const from=el._cur||to.map(()=>0);
if(reduceMotion||document.hidden||from.every((v,i)=>v===to[i])){el._cur=to;el.textContent=render(to);return}
const t0=performance.now(),d=ms||900;
const step=now=>{const p=Math.min(1,(now-t0)/d),k=1-Math.pow(1-p,3),cur=p>=1?to:to.map((v,i)=>from[i]+(v-from[i])*k);el._cur=cur;el.textContent=render(cur);if(p<1)el._raf=requestAnimationFrame(step);else el._raf=0};
el._raf=requestAnimationFrame(step)}
function nowLive(on){const n=$("#nowCard");if(n)n.classList.toggle("live",!!on)}
function renderTracks(list){
const box=$("#currentTracks"),card=$("#nowCard"),ease="cubic-bezier(.32,.72,0,1)";box.classList.remove("skel");
card.querySelector(".nowtitle").dataset.count=list.length;
if(!list.length){box.dataset.mode="text";delete box.dataset.n;nowLive(false);box.textContent="Nothing is streaming right now";return}
if(box.dataset.mode!=="list"){box.textContent="";box.dataset.mode="list"}
nowLive(true);
const seen={},items=list.slice().sort((a,b)=>(Date.parse(a.startedAt)||0)-(Date.parse(b.startedAt)||0)).map(x=>{const id=String(x.id||[x.startedAt,x.artist,x.title].join("|"));seen[id]=(seen[id]||0)+1;return{x,k:id+"#"+seen[id]}});
const rows=[...box.children].filter(r=>!r.classList.contains("out")),keys=items.map(t=>t.k),n=String(Math.min(items.length,3));
const changed=box.dataset.n!==n||rows.map(r=>r.dataset.k).join()!==keys.join(),motion=changed&&!reduceMotion&&!document.hidden&&!!box.offsetParent;
const height=card.offsetHeight,before=new Map(rows.map(r=>[r.dataset.k,r.getBoundingClientRect()]));
const gone=rows.filter(r=>!keys.includes(r.dataset.k)).map(r=>[r,r.offsetLeft,r.offsetTop,r.offsetWidth]);
for(const [r,l,t,w] of gone){if(!motion){r.remove();continue}r.classList.add("out");Object.assign(r.style,{position:"absolute",left:l+"px",top:t+"px",width:w+"px"});r.animate([{opacity:1},{opacity:0,transform:"scale(.92)",filter:"blur(8px)"}],{duration:300,easing:ease,fill:"forwards"}).onfinish=()=>r.remove()}
box.dataset.n=n;
const shown=items.map(({x,k})=>{let row=rows.find(r=>r.dataset.k===k);
if(!row){row=document.createElement("div");row.className="trk";row.dataset.k=k;
for(const c of ["trkart","trkname","trkartist","trkbar","trkmeta"]){const d=document.createElement("div");d.className=c;row.append(d)}
row.children[0].textContent="♫";row.children[1].textContent=x.title;row.children[2].textContent=x.artist||"Unknown artist";row.children[3].append(document.createElement("i"))}
if(changed)box.append(row);
const pct=x.expectedBytes?Math.min(100,(Number(x.bytesSent)||0)/x.expectedBytes*100):0;row.querySelector(".trkbar i").style.width=pct+"%";
tween(row.querySelector(".trkmeta"),[x.bytesSent],a=>fmt(a[0])+" sent"+(x.expectedBytes?" / "+fmt(x.expectedBytes):""));return row});
if(!motion)return;
for(const row of shown){const o=before.get(row.dataset.k),r=row.getBoundingClientRect();
row.animate(o?[{transform:"translate("+(o.left-r.left)+"px,"+(o.top-r.top)+"px)"},{transform:"none"}]:[{opacity:0,transform:"translateY(14px) scale(.94)",filter:"blur(10px)"},{opacity:1,transform:"none",filter:"blur(0)"}],{duration:520,easing:ease})}
card.animate([{height:height+"px"},{height:card.offsetHeight+"px"}],{duration:520,easing:ease})}
function renderDelivery(j,dl){
const all=[$("#deliveryBytes"),$("#deliveryStreams"),$("#totalAudioBytes"),$("#currentTracks")],box=$("#currentTracks");
if(dl.configured===false){for(const e of all.slice(0,2)){e.classList.remove("skel");e.textContent="—"}tween($("#totalAudioBytes"),[j.bytesServed],a=>fmt(a[0]));box.classList.remove("skel");box.dataset.mode="text";nowLive(false);box.textContent="Audio is served by this service";return}
const use=deliveryLast;
if(!use){if(Date.now()-pageStart>45000){for(const e of all.slice(0,3)){e.classList.remove("skel");e.textContent="—"}box.classList.remove("skel");box.dataset.mode="text";nowLive(false);box.textContent="Waiting for Deplexo to respond…"}else all.forEach(e=>e.classList.add("skel"));return}
const dt=use.totals||{},ds=use.streams||{};
tween($("#deliveryBytes"),[dt.bytesOut],a=>fmt(a[0]));
tween($("#deliveryStreams"),[ds.active,dt.started],a=>num(Math.round(a[0]))+" active · "+num(Math.round(a[1]))+" started");
tween($("#totalAudioBytes"),[(Number(j.bytesServed)||0)+(Number(dt.bytesOut)||0)],a=>fmt(a[0]));
renderTracks(use.currentStreams||[]);
const stale=(Number(dl.ageMs)||0)>20000||(!dl.available&&Date.now()-deliveryAt>20000);all.forEach(e=>e.classList.toggle("stale",stale))}
function mergedEvents(j){const D=j.delivery||{},ev=[...(j.recent||[])];
for(const c of D.currentStreams||[])ev.push({type:"deplexo_streaming",label:"Streaming now",at:c.startedAt,title:c.title,artist:c.artist,bytes:c.bytesSent});
for(const r of D.recent||[])ev.push({type:"deplexo_"+r.status,label:({completed:"Delivered",interrupted:"Stopped by player",failed:"Failed"})[r.status]||r.status,at:r.at,title:r.title,artist:r.artist,bytes:r.bytesSent});
return ev.sort((a,b)=>(Date.parse(b.at)||0)-(Date.parse(a.at)||0)).slice(0,30)}
function renderDeplexoDiag(D){const T=D.totals||{},S=D.streams||{},set=(id,v)=>{const el=$(id);if(el)el.textContent=v};
if(D.configured===false){set("#diagDeplexo","Not configured");set("#diagDeplexoStreams","—");set("#diagDeplexoFail","—");set("#diagDeplexoUp","—");return}
if(!D.totals){set("#diagDeplexo","Waiting for Deplexo…");set("#diagDeplexoStreams","—");set("#diagDeplexoFail","—");set("#diagDeplexoUp","—");return}
set("#diagDeplexo",(D.ready===false?"Starting":"Ready")+((D.ageMs||0)>20000?" · last update "+dur(D.ageMs)+" ago":""));
set("#diagDeplexoStreams",num(S.active)+" active · "+num(S.queued)+" queued · max "+num(S.max));
set("#diagDeplexoFail",num(T.failed)+" failed · "+num(T.rejectedBusy)+" busy-rejected");
set("#diagDeplexoUp",dur((Number(D.uptimeSec)||0)*1000)+(D.memory?.rssMB?" · "+D.memory.rssMB+" MB":""))}
function tsAgo(iso){return iso?dur(Math.max(0,Date.now()-Date.parse(iso)))+" ago":"never"}
function tsState(s){
 if(!s)return "Unavailable: no telemetry received";
 const e=s.error&&s.error.message;
 if(s.status==="ok")return "Current · last successful sync "+tsAgo(s.lastSuccessAt);
 if(s.status==="stale")return "STALE · last successful sync "+tsAgo(s.lastSuccessAt)+(e?" · latest sync failed: "+e:"");
 if(s.status==="pending")return "Syncing… · last successful sync: never";
 return "Unavailable: "+(e||"no data")+" · last successful sync: never";
}
function renderTelemetry(j){
 const T=j.telemetry||{},R=T.render||{},D=T.deplexo||{},NA="Unavailable";
 const set=(id,v)=>{const el=$("#"+id);if(el)el.textContent=v};
 const has=n=>typeof n==="number"&&isFinite(n);
 const pct=n=>has(n)?n.toFixed(2)+"%":NA;
 const mark=s=>s&&s.status==="stale"?" · STALE":"";
 const rb=R.bandwidth,rv=rb&&rb.value,du=D.usage,dv=du&&du.value;
 set("renderBandwidthPercent",rv?pct(rv.percent):NA);
 set("renderBandwidthUsed",rv&&has(rv.bytes)?fmt(rv.bytes)+" / "+(rv.allowanceBytes/1e9)+" GB"+mark(rb):NA);
 const rbu=$("#renderBandwidthUsed");if(rbu)rbu.title=rv&&rv.possiblyPartial?"Counted since "+String(rv.firstPointAt).slice(0,10):"";
 set("renderBandwidthStatus","Render · service-level · "+tsState(rb));
 set("deplexoBandwidthPercent",dv?pct(dv.percent):NA);
 set("deplexoBandwidthUsed",dv&&has(dv.bandwidthUsedBytes)?fmt(dv.bandwidthUsedBytes)+" / "+(has(dv.bandwidthAllowanceBytes)?fmt(dv.bandwidthAllowanceBytes):"allowance unavailable")+mark(du):NA);
 set("deplexoBandwidthStatus","Deplexo · app-level · "+tsState(du));
 const show=(prefix,s)=>{
  const v=s&&s.value,c=v&&v.cpu,m=v&&v.memory;
  const why=s&&s.error?s.error.message:"no sample";
  set(prefix+"Cpu",c?pct(c.percent):NA);
  set(prefix+"CpuDetail",c&&has(c.used)?c.used.toFixed(4)+" / "+(has(c.limit)?c.limit.toFixed(2):"limit unavailable")+" vCPU"+mark(s):why);
  const mb=n=>Math.round(n/1048576);
  set(prefix+"Ram",m&&has(m.used)?mb(m.used)+(has(m.limit)?" / "+mb(m.limit):"")+" MB":NA);
  set(prefix+"RamDetail",m&&has(m.used)?(has(m.percent)?pct(m.percent)+" used":"limit unavailable")+mark(s):why);
 };
 const bar=(id,v)=>{const el=$("#"+id);if(el&&el.style)el.style.width=(v&&has(v.percent)?Math.min(100,v.percent):0)+"%"};
 bar("renderBandwidthBar",rv);bar("deplexoBandwidthBar",dv);
 show("render",R.resources);show("deplexo",D.live);
 set("resourceStatus","Render: "+tsState(R.resources)+" | Deplexo: "+tsState(D.live));
 const a=j.audio&&j.audio.activeStreams;
 set("activeStreams",has(a)?num(a):NA);
}
function renderStats(j){safe("provider telemetry",()=>renderTelemetry(j));const dl=j.delivery||{};if(dl.available){deliveryLast=dl;deliveryAt=Date.now()}else if(deliveryLast)j.delivery=Object.assign({},deliveryLast);stats=j;
const D=j.delivery||{},T=D.totals||{},done=(Number(j.completedStreams)||0)+(Number(T.completed)||0),cut=(Number(j.interruptedStreams)||0)+(Number(T.interrupted)||0),began=(Number(j.streamRequests)||0)+(Number(T.started)||0),uniq=D.uniqueTracks!=null?D.uniqueTracks:j.uniqueSongsStreamed;
safe("summary",()=>{tween($("#songs"),[j.indexedSongs],a=>num(Math.round(a[0])));tween($("#librarySize"),[j.indexedBytes],a=>fmt(a[0]));tween($("#played"),[uniq],a=>num(Math.round(a[0])));tween($("#sourceCount"),[j.channels?.length],a=>num(Math.round(a[0])));tween($("#sent"),[j.bytesServed],a=>fmt(a[0]));});
safe("delivery",()=>renderDelivery(j,dl));
tween($("#streams"),[done,began],a=>num(Math.round(a[0]))+" / "+num(Math.round(a[1])));const sc=j.scan||{},p=Math.max(0,Math.min(100,Number(sc.percent)||0));$("#scanPercent").textContent=sc.active||p===100?p+"%":"—";$("#scanBar").style.width=p+"%";$("#scanMessage").textContent=sc.message||"No scan active";$("#scanDetail").textContent=(sc.channel?sc.channel+" · ":"")+(sc.checked?num(sc.checked)+" posts checked":"")+(sc.pass?" · pass "+sc.pass:"");{const st=sc.active?"Running":p===100?"Completed":"Idle",pc=sc.active||p===100?p+"%":"—",msg=sc.message||"No scan active",det=$("#scanDetail").textContent;[["scanState",st],["scanState2",st],["scanPercent2",pc],["scanMessage2",msg],["scanDetail2",det]].forEach(([id,v])=>{const el=$("#"+id);if(el)el.textContent=v});const b2=$("#scanBar2");if(b2)b2.style.width=p+"%"}const ok=!!j.ready&&j.telegramConnected!==false;$("#healthdot").className="dot "+(ok?"ok":"bad");$("#health").textContent=ok?"Telegram connected":"Telegram starting / reconnecting";$("#storageAudio").textContent=fmt(j.indexedBytes);const storageRecords=$("#storageRecords");if(storageRecords)storageRecords.textContent=num(j.indexedSongs);$("#diagTelegram").textContent=ok?"Connected":"Disconnected";$("#diagReady").textContent=j.ready?"Yes":"No";$("#diagSnapshot").textContent=j.snapshotSaved?"Saved":"Not confirmed";ovHealth("telegram",ok?"ok":"warn",ok?"Telegram connected":"Telegram starting",ok?"":"Telegram is starting or reconnecting; search and playback may be limited.");ovHealth("index",!j.ready?"warn":sc.active?"run":"ok",!j.ready?"Index not ready":sc.active?"Indexing "+p+"%":"Index ready",!j.ready?"The music index is still loading.":"");safe("activity",()=>{const ev=mergedEvents(j);events(ev,$("#recent"))});safe("diagnostics",()=>renderDeplexoDiag(j.delivery||{}));safe("budget",budgetUpdate);if(document.querySelector(".view.active")?.id==="activity")loadCentralActivity()}
async function refresh(){if(loading)return;loading=true;const force=forceTel;forceTel=false;if(!stats)$("#health").textContent="Refreshing…";
try{let j;try{j=await api(force?"stats?refresh=1":"stats")}catch(error){failStreak++;if(stats){$("#healthdot").className="dot warn";$("#health").textContent="Update delayed · showing data from "+new Date(lastStatsOk).toLocaleTimeString()+" · retrying"}else{$("#healthdot").className="dot bad";$("#health").textContent="Waiting for the server · retrying";$("#scanMessage").textContent=error.message}return}
failStreak=0;lastStatsAt=lastStatsOk=Date.now();if(Array.isArray(j.channels))channels=j.channels;
sectionErrors=[];safe("overview",()=>renderStats(j));safe("sources",renderChannels);
if(sectionErrors.length){$("#healthdot").className="dot warn";$("#health").textContent="Dashboard render error in "+[...new Set(sectionErrors)].join(", ")+" · other sections are unaffected"}}
finally{loading=false}}
$("#refresh").onclick=()=>{forceTel=true;refresh()};$("#sourceRefresh").onclick=refresh;$("#sourceSearch").oninput=renderChannels;$("#sourceSort").onchange=renderChannels;$("#activityRefresh").onclick=()=>{refresh();loadCentralActivity()};$("#centralActivityRefresh").onclick=loadCentralActivity;$("#centralActivityFilter").onchange=loadCentralActivity;
$("#add").onsubmit=async e=>{e.preventDefault();const btn=$("#submit");btn.disabled=true;$("#addStatus").textContent="Resolving source and saving configuration…";try{const r=await api("channels",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({channel:$("#channel").value.trim(),initialMode:$('input[name="initialMode"]:checked')?.value||"all"})});$("#addStatus").textContent=r.added?"Source added. Initial scan starting; future uploads are indexed without popularity filters.":"Already configured.";$("#channel").value="";await refresh()}catch(err){$("#addStatus").textContent=err.message}finally{btn.disabled=false}};
$("#scanNow").onclick=async()=>{const b=$("#scanNow");b.disabled=true;b.textContent="Queueing…";try{const r=await api("scan",{method:"POST"});b.textContent=r.queued?"Scan queued":"Scan started";await refresh()}catch(e){$("#scanMessage").textContent=e.message;b.textContent="Scan unavailable"}setTimeout(()=>{b.disabled=false;b.textContent="▶ Scan for new songs"},2200)};
$("#budget").value=localStorage.getItem("teleflac-bandwidth-budget-gb")||"100";$("#saveBudget").onclick=()=>{localStorage.setItem("teleflac-bandwidth-budget-gb",$("#budget").value);budgetUpdate()};$("#budget").oninput=budgetUpdate;
$("#export").onclick=()=>{if(!stats)return;const blob=new Blob([JSON.stringify({generatedAt:new Date().toISOString(),stats,channels,notice:"Process-local counters reset on restart. No Telegram credentials or manager secret included."},null,2)],{type:"application/json"}),url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="teleflac-report-"+new Date().toISOString().slice(0,10)+".json";a.click();URL.revokeObjectURL(url)};
function ovPill(node,tone,text){if(!node)return;node.className="ovpill tone-"+tone;node.textContent=text}
const OVH={};
function ovHealth(key,tone,label,detail){OVH[key]={tone,label,detail};const box=$("#ovHealthItems");if(!box)return;const order=["telegram","index","backup","temp"];box.textContent="";let worst="ok";
order.forEach(k=>{const h=OVH[k];if(!h)return;const row=document.createElement("div");row.className="ovhrow";const t=document.createElement("span");ovPill(t,h.tone,h.label);row.appendChild(t);if(h.detail){const d=document.createElement("span");d.className="ovhdetail";d.textContent=h.detail;row.appendChild(d)}box.appendChild(row);if(h.tone==="bad")worst="bad";else if(h.tone==="warn"&&worst!=="bad")worst="warn"});
ovPill($("#ovHealthPill"),worst,worst==="ok"?"All systems normal":"Attention needed");
$("#ovHealthSummary").textContent=worst==="ok"?"Everything TeleFLAC can see is running normally.":"One or more items below need your attention."}
function pollDelay(){const id=document.querySelector(".view.active")?.id,base=id==="overview"||id==="deployments"||id==="activity"?10000:20000;return Math.min(60000,base*Math.pow(2,Math.min(failStreak,3)))}
function schedulePoll(){clearTimeout(pollTimer);pollTimer=setTimeout(async()=>{if(!document.hidden)await refresh();schedulePoll()},pollDelay())}
refresh();schedulePoll();syncDeployTimer();document.addEventListener("visibilitychange",()=>{if(!document.hidden&&Date.now()-lastStatsAt>10000)refresh();syncDeployTimer();schedulePoll()});
(function(){var pop=document.createElement("div");pop.id="infoPop";pop.setAttribute("role","tooltip");pop.hidden=true;document.body.appendChild(pop);var cur=null;
function close(){if(cur){cur.setAttribute("aria-expanded","false");cur=null}pop.hidden=true}
function open(b){cur=b;b.setAttribute("aria-expanded","true");if(b.dataset.infoHtml)pop.innerHTML=b.dataset.infoHtml;else pop.textContent=b.dataset.info;pop.hidden=false;pop.style.left="0px";pop.style.top="0px";var r=b.getBoundingClientRect(),w=pop.offsetWidth,h=pop.offsetHeight,m=10;var x=Math.min(Math.max(m,r.left+r.width/2-w/2),window.innerWidth-w-m);var y=r.bottom+8;if(y+h>window.innerHeight-m&&r.top-h-8>m)y=r.top-h-8;pop.style.left=x+"px";pop.style.top=y+"px"}
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("button.info");if(b){e.preventDefault();e.stopPropagation();if(cur===b)close();else{close();open(b)}return}if(cur&&!pop.contains(e.target))close()},true);
document.addEventListener("keydown",function(e){if(e.key==="Escape")close()});
window.addEventListener("resize",close);window.addEventListener("scroll",close,true);
})();
</script></body></html>`;

// Adds the Indexing capacity card and the Temporary addons tab to the manager page. Each anchor must exist exactly
// once, so a future edit to the page that removes one fails loudly (and in the tests) instead of silently dropping the UI.
const MANAGE_HTML = (() => {
  const swap = (html, anchor, make) => {
    if (html.split(anchor).length !== 2) throw new Error(`manager page anchor not found exactly once: ${anchor.slice(0, 40)}`);
    return html.replace(anchor, () => make(anchor));
  };
  let html = MANAGE_BASE;
  html = swap(html, "</style></head><body><main class=\"wrap\">", (a) => TEMP_UI.css + a);
  html = swap(html, '<button class="tab" data-tab="deployments">Deployments</button>', (a) => a + TEMP_UI.tabButton + BACKUP_UI.tabButton);
  html = swap(html, "BACKUP_OVERVIEW_SLOT", () => BACKUP_UI.overviewHtml);
  html = swap(html, "TEMP_OVERVIEW_SLOT", () => TEMP_UI.overviewHtml);
  html = swap(html, '<div class="note">Removing a source deletes its indexed songs and checkpoint. Copies from other channels remain.</div>', (a) => '<details class="card advanced section" id="capDetails" open><summary><strong>Advanced · Indexing Capacity</strong></summary>' + TEMP_UI.capacityHtml + '</details>' + a);
  html = swap(html, "CACHE_OVERVIEW_SLOT", () => CACHE_UI.overviewHtml);
  html = swap(html, '<section id="settings" class="view">', (a) => TEMP_UI.sectionHtml + BACKUP_UI.sectionHtml + a);
  html = swap(html, "</script></body></html>", (a) => TEMP_UI.js + BACKUP_UI.js + a);
  // The Cache manager tab sits after Temporary addons; its script runs after the temporary-addons and backup scripts.
  html = swap(html, "</style></head><body><main class=\"wrap\">", (a) => CACHE_UI.css + a);
  html = swap(html, TEMP_UI.tabButton, (a) => a + CACHE_UI.tabButton);
  html = swap(html, '<section id="settings" class="view">', (a) => CACHE_UI.sectionHtml + a);
  html = swap(html, "</script></body></html>", (a) => CACHE_UI.js + a);
  // Layout pass last: tab order and grouping, tab bar under the header, compact hero, last in the cascade.
  html = swap(html, "</style></head><body><main class=\"wrap\">", (a) => LAYOUT_UI.css + a);
  html = swap(html, "</script></body></html>", (a) => LAYOUT_UI.js + a);
  return arrangeManager(html);
})();

 
