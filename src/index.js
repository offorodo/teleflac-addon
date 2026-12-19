import crypto from "node:crypto";
import { createApp } from "./app.js";
import { TelegramSource } from "./telegram.js";
import { MIN_KEY_LENGTH } from "./token.js";
import { startBackup } from "./backup/boot.js";
import { activity, recordActivity } from "./activity.js";

// Optional split deployment: with both set, BitChord fetches audio from DELIVERY_URL instead of from here.
const deliveryUrl = (process.env.DELIVERY_URL || "").trim().replace(/\/+$/, "");
const tokenKey = (process.env.STREAM_TOKEN_KEY || "").trim();
let delivery = null;
if (deliveryUrl || tokenKey) {
  const fail = (msg) => { console.error(`[CONFIG ERROR] ${msg}`); process.exit(1); };
  if (!deliveryUrl || !tokenKey) fail("Set DELIVERY_URL and STREAM_TOKEN_KEY together (or neither, to serve audio from this service)");
  if (!/^https?:\/\/[^/\s]+/.test(deliveryUrl)) fail("DELIVERY_URL must look like https://your-app.de.deplexo.com");
  if (tokenKey.length < MIN_KEY_LENGTH) fail(`STREAM_TOKEN_KEY must be at least ${MIN_KEY_LENGTH} characters`);
  const ttl = Number(process.env.STREAM_TOKEN_TTL || 10800);
  if (!Number.isInteger(ttl) || ttl < 60) fail("STREAM_TOKEN_TTL must be a whole number of seconds, 60 or more");
  delivery = { url: deliveryUrl, key: tokenKey, ttl };
}

// Each setting accepts its own name or an alias, so it also runs on a service that already has
// TELEGRAM_* / URL_SECRET variables set.
const ALIASES = {
  ADDON_SECRET: ["URL_SECRET"],
  TG_API_ID: ["TELEGRAM_API_ID"],
  TG_API_HASH: ["TELEGRAM_API_HASH"],
  TG_SESSION: ["TELEGRAM_SESSION_STRING"],
  TG_CHANNELS: ["TELEGRAM_CHANNEL", "TELEGRAM_CHANNELS"],
};
const need = (k) => {
  const v = [k, ...(ALIASES[k] || [])].map((n) => process.env[n]).find(Boolean);
  if (!v) { console.error(`[CONFIG ERROR] Missing setting: ${k}${ALIASES[k] ? ` (or ${ALIASES[k].join(" / ")})` : ""}`); process.exit(1); }
  return v;
};

// OPEN_ACCESS=1 serves plain links (/manifest.json, /search, /stream/:id) with no secret in the URL.
// Anyone who has the link can then search and stream the channel through your Telegram account.
const openAccess = /^(1|true|yes)$/i.test(process.env.OPEN_ACCESS || "");
const secret = openAccess ? "" : need("ADDON_SECRET");
if (!openAccess && secret.length < 16) { console.error("[CONFIG ERROR] ADDON_SECRET must be at least 16 characters"); process.exit(1); }
// Signs the /media links. Stable across restarts: derived from the addon secret, or from the session
// string in open mode (so stream links from before a sleep still play).
const mediaSecret = process.env.MEDIA_SECRET ||
  crypto.createHmac("sha256", secret || need("TG_SESSION")).update("bitchord-telegram-media").digest("hex");

recordActivity("render", "startup_connecting", {});
const source = new TelegramSource({
  apiId: Number(need("TG_API_ID")),
  apiHash: need("TG_API_HASH"),
  session: need("TG_SESSION"),
  channels: need("TG_CHANNELS").split(",").map((s) => s.trim()).filter(Boolean),
  indexLimit: Number(process.env.TG_INDEX_LIMIT || 0), // 0 = whole channel
  dataDir: process.env.DATA_DIR || "", // optional persistent disk path, e.g. /data
  refreshMinutes: Number(process.env.TG_REFRESH_MINUTES || 30),
});

const publicUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "";
console.log("[Startup] Initializing TeleFLAC HTTP service…");
const deplexoToken = (process.env.DEPLEXO_TOKEN || "").trim();
const deplexoAppId = (process.env.DEPLEXO_APP_ID || "").trim();
const deplexoApi = deplexoToken && deplexoAppId ? { token: deplexoToken, appId: deplexoAppId } : null;
if (Boolean(deplexoToken) !== Boolean(deplexoAppId)) {
  console.warn("[CONFIG] Set both DEPLEXO_TOKEN and DEPLEXO_APP_ID to enable account-level usage metrics.");
}
const app = createApp(source, { secret, mediaSecret, publicUrl, delivery, deplexoApi });
console.log(`[Startup] Audio delivery: ${delivery ? delivery.url : "this service"}`);
app.locals.capacity.sample({ force: true }).catch(() => {}); // baseline memory reading, taken before the index is loaded
// Redeploys send SIGTERM: write pending temporary addon usage to Saved Messages before exiting.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.once(sig, async () => {
    try { await Promise.race([Promise.allSettled([app.locals.flushTempAddons(), app.locals.flushCache?.()]), new Promise((r) => setTimeout(r, 8000))]); } catch {}
    activity.persist(true); clearInterval(activityFlush);
    process.exit(0);
  });
}
const port = Number(process.env.PORT || 8787);

// Listen first so Render's health check passes while Telegram connects.
app.listen(port, () => {
  console.log(`[HTTP Ready] Listening on port ${port}${openAccess ? " · open access" : ""}`);
  app.locals.warmTelemetry?.().catch((e) => console.error("[Telemetry] startup sync failed", e.message));
});
const sourceStartup = source.start();
startBackup({ source, app, ready: sourceStartup }).catch((e) => console.error("[Backup] could not start; the addon is unaffected:", e.message));
sourceStartup.then(() => {
  recordActivity("render", "startup_ready", { channels: source.listChannels?.().length || 0, songs: source.size || 0 });
  console.log("[Addon Ready] Telegram music source initialized");
  app.locals.initTempAddons();
  const host = publicUrl || "https://<your-service>.onrender.com";
  console.log(`[Addon] BitChord manifest: ${host}${openAccess ? "" : "/<ADDON_SECRET>"}/manifest.json`);
}).catch((e) => { recordActivity("render", "startup_failed", { error: e.message }, true); activity.persist(true); console.error("[Startup Failed]", e.message); process.exit(1); });
const activityFlush = setInterval(() => activity.persist(), 30_000);
activityFlush.unref();
