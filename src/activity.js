// Central activity log for the whole TeleFLAC system (Render controller, Telegram, Deplexo delivery, dashboard).
//
// Every existing log call (telegram.js logEvent, app.js log, backup log, cache events, delivery stats) is forwarded here once.
// This module turns the raw event into one structured, readable record:
//   { id, rev, ts, lastTs, service, category, event, severity, status, title, message, action, recovery,
//     processId, durationMs, count, details }
// Rules:
//  * Bounded: one array capped by count and age. Routine events are dropped first; warnings and errors are kept longer.
//  * Repeats are grouped into one record with a counter instead of hundreds of lines.
//  * Secrets never get in: known secrets are masked by value, secret-looking keys and token-looking strings by pattern.
//  * Logging can never throw into the caller.
//  * "recovered" is only ever set when a matching recovery event really happened.
import fs from "node:fs";
import path from "node:path";

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
export const LIMITS = { max: 1500, routineMs: 48 * HOUR, importantMs: 14 * DAY, groupMs: 60_000, detailChars: 400, persistEveryMs: 30_000, maxProcesses: 150 };

// ---------------------------------------------------------------------------------------------- redaction
const SECRET_KEY = /session|api_?hash|api_?id|secret|token|password|passwd|authorization|cookie|bearer|key$/i;
const LONG_B64 = /\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g;
const PATH_TOKEN = /\/(temporary|a|media|stream)\/[A-Za-z0-9_.~-]{12,}/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const secrets = new Set();
/** Mask a known secret value (addon secret, delivery key...) wherever it appears. Short values are ignored. */
export function addSecret(value) { const v = String(value || "").trim(); if (v.length >= 8) secrets.add(v); }
export function scrub(value) {
  let s = typeof value === "string" ? value : String(value ?? "");
  for (const x of secrets) if (s.includes(x)) s = s.split(x).join("[hidden]");
  return s.replace(BEARER, "Bearer [hidden]").replace(PATH_TOKEN, "/$1/[hidden]").replace(LONG_B64, "[hidden]").slice(0, LIMITS.detailChars);
}
function cleanDetails(details) {
  const out = {};
  for (const [k, v] of Object.entries(details || {})) {
    if (v === undefined || v === null || typeof v === "function") continue;
    if (SECRET_KEY.test(k)) { out[k] = "[hidden]"; continue; }
    if (k === "stack" || k === "stackTrace") continue; // stack traces never enter the log
    if (v instanceof Error) { out[k] = scrub(v.message || v.name); continue; }
    if (Array.isArray(v)) { out[k] = v.length > 5 ? `${v.length} items` : scrub(JSON.stringify(v)); continue; }
    out[k] = typeof v === "object" ? scrub(JSON.stringify(v)) : typeof v === "string" ? scrub(v) : v;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- plain language
const num = (n) => Number(n || 0).toLocaleString("en-US");
const bytes = (n) => { n = Number(n) || 0; const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; } return `${n.toFixed(i ? 1 : 0)} ${u[i]}`; };
const secs = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`);

/**
 * Translate a raw error text into a readable sentence plus what the system will do about it.
 * recovery: "auto" (the code really retries or reconnects), "attention" (needs the owner), "critical" (a service is down), "none".
 */
export function explainError(raw) {
  const t = String(raw || "");
  let m;
  if ((m = /FLOOD_?WAIT[_ ]?(\d+)|wait of (\d+) seconds/i.exec(t))) {
    const s = Number(m[1] || m[2]);
    return { text: `Telegram has temporarily limited requests${s ? ` for about ${s} second${s === 1 ? "" : "s"}` : ""}. The current task will resume automatically.`, recovery: "auto", category: "telegram" };
  }
  if (/AUTH_KEY|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|SESSION_PASSWORD_NEEDED|session.*(invalid|conflict|unavailable)/i.test(t))
    return { text: "The Telegram session is no longer valid.", recovery: "critical", action: "Create a new Telegram session and update it in your service settings.", category: "telegram" };
  if (/CHANNEL_PRIVATE|CHAT_ADMIN_REQUIRED|CHANNEL_INVALID|USERNAME_NOT_OCCUPIED|PEER_ID_INVALID|CHAT_WRITE_FORBIDDEN|INVITE_HASH/i.test(t))
    return { text: "Telegram will not let this account use that channel.", recovery: "attention", action: "Check that the Telegram account can still open the channel (and post in it, for backup channels).", category: "telegram" };
  if (/MESSAGE_ID_INVALID|MESSAGE_EMPTY/i.test(t)) return { text: "The Telegram message is gone or no longer has audio.", recovery: "none", category: "telegram" };
  if (/FILE_REFERENCE/i.test(t)) return { text: "The Telegram file link expired. A fresh one is requested automatically.", recovery: "auto", category: "telegram" };
  if (/SQLITE_BUSY|database is locked/i.test(t)) return { text: "The library database is busy. The operation will retry if possible.", recovery: "auto" };
  if (/SQLITE_FULL|ENOSPC|no space left/i.test(t)) return { text: "The disk is full, so data could not be saved.", recovery: "attention", action: "Free up disk space or lower what is stored.", category: "system" };
  if (/SQLITE_|database disk image|malformed/i.test(t)) return { text: "The library database reported a problem.", recovery: "attention", action: "If it keeps happening, restore from a snapshot (Backup & recovery).", category: "system" };
  if (/out of memory|heap|memory pressure|ENOMEM/i.test(t)) return { text: "Available memory is getting low. The cache manager is reducing stored items.", recovery: "auto", category: "cache" };
  if (/Not connected|CONNECTION_NOT_INITED|disconnected|connection closed|reconnect/i.test(t)) return { text: "The Telegram connection was lost. TeleFLAC is reconnecting.", recovery: "auto", category: "telegram" };
  if (/ECONNRESET|socket hang up|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|fetch failed|network/i.test(t)) return { text: "A network connection was interrupted. The system will try again.", recovery: "auto" };
  if (/timed out|timeout|TimeoutError|AbortError|ETIMEDOUT|did not respond/i.test(t)) return { text: "The other service did not respond in time.", recovery: "auto" };
  if (/HTTP 401|HTTP 403|unauthori[sz]ed|forbidden|invalid (key|token)/i.test(t)) return { text: "A service refused access, so a key or token is probably wrong.", recovery: "attention", action: "Check the matching key or token in your Render and Deplexo settings." };
  if (/HTTP 429|rate.?limit|too many requests/i.test(t)) return { text: "A service asked TeleFLAC to slow down. It will try again shortly.", recovery: "auto" };
  if (/HTTP 5\d\d|bad gateway|service unavailable/i.test(t)) return { text: "A service reported a temporary error.", recovery: "auto" };
  if (!t) return { text: "An unexpected problem occurred.", recovery: "none" };
  return { text: t.length > 160 ? t.slice(0, 157) + "…" : t, recovery: "none" };
}

// Each rule: svc (service), cat (category), sev, title, msg(details) and optional
//   quiet (not recorded), group (merge repeats by event name), proc ({id,name,role}), key (recovery key), resolves (recovery key it confirms).
const R = (svc, cat, sev, title, msg, extra = {}) => ({ svc, cat, sev, title, msg, ...extra });
const P = (id, name, role) => ({ id, name, role });
const quiet = { quiet: true };
export const RULES = {
  // --- split delivery service
  delivery_connection_failed: R("delivery", "delivery", "error", "Deplexo delivery is unreachable", (d) => d.error ? `The delivery service did not respond: ${d.error}.` : "The audio delivery service could not be reached.", { key: "delivery-connection", auto: true }),
  delivery_connection_restored: R("delivery", "delivery", "success", "Deplexo delivery restored", () => "The audio delivery service is responding again.", { resolves: "delivery-connection" }),
  // --- startup
  startup_connecting: R("telegram", "system", "info", "Connecting to Telegram", () => "TeleFLAC is signing in to Telegram.", { proc: P("startup", "Starting TeleFLAC", "start") }),
  startup_verifying_session: R("telegram", "system", "info", "Checking the Telegram session", () => "Making sure the saved Telegram login still works.", { proc: P("startup", "Starting TeleFLAC", "step") }),
  startup_loading_channels: R("telegram", "system", "info", "Loading your channels", () => "Opening the configured Telegram sources.", { proc: P("startup", "Starting TeleFLAC", "step") }),
  startup_checking_cache: R("render", "system", "info", "Checking the saved library", () => "Looking for a saved copy of the song index.", { proc: P("startup", "Starting TeleFLAC", "step") }),
  startup_ready: R("render", "system", "success", "TeleFLAC is ready", (d) => `Connected to Telegram with ${num(d.channels)} channel(s) and ${num(d.songs)} songs in the library.`, { proc: P("startup", "Starting TeleFLAC", "end"), resolves: "telegram-session" }),
  startup_no_channels: R("render", "system", "warn", "No channels configured", () => "No Telegram sources are set up yet.", { action: "Add a source in Sources & indexing." }),
  // --- telegram connection
  connection_warning: R("telegram", "telegram", "warn", "Telegram connection problem", (d) => (d.attempt ? `Connection check failed (attempt ${d.attempt}).` : "The Telegram connection was lost."), { key: "telegram-connection", auto: true }),
  connection_reconnected: R("telegram", "telegram", "success", "Telegram reconnected", (d) => `The connection is back (${d.method || "automatic reconnect"}).`, { resolves: "telegram-connection" }),
  connection_reconnect_failed: R("telegram", "telegram", "error", "Telegram reconnect failed", () => "A reconnection attempt did not work. TeleFLAC will keep trying.", { key: "telegram-connection", auto: true }),
  channel_ready: R("telegram", "telegram", "success", "Channel connected", (d) => `${d.title || d.channel || "A channel"} is connected.`),
  channel_resolve_started: R("telegram", "telegram", "info", "Looking up a channel", (d) => `Opening ${d.channel || "the channel"}.`, quiet),
  channel_resolve_failed: R("telegram", "telegram", "error", "Could not connect to a channel", (d) => `${d.channel || "A channel"} could not be opened.`, { action: "Check the channel ID or username and that the Telegram account can open it." }),
  channel_dialog_warmup_failed: R("telegram", "telegram", "warn", "Telegram chat list not loaded", () => "The chat list could not be loaded up front. Channels will still be looked up when needed.", { auto: true }),
  channel_added: R("telegram", "indexing", "success", "Source added", (d) => `${d.title || d.ref || "A source"} was added. Its first scan starts automatically.`),
  channel_already_configured: R("render", "indexing", "info", "Source already added", (d) => `${d.title || d.channel || "That source"} is already in your library.`),
  channel_removed: R("render", "indexing", "info", "Source removed", (d) => `${d.channel || "A source"} was removed${d.removedSongs !== undefined ? ` along with ${num(d.removedSongs)} indexed songs` : ""}.`),
  channel_add_failed: R("render", "indexing", "error", "Could not add the source", (d) => `${d.ref || d.channel || "The source"} was not added.`),
  channel_management_started: R("dashboard", "dashboard", "info", "Source change requested", () => "A source is being added or removed.", quiet),
  channel_management_result: R("render", "indexing", "info", "Source change finished", () => "The source list was updated."),
  channel_checkpoint_saved: R("render", "indexing", "info", "Scan position saved", () => "", quiet),
  channel_checkpoint_remote_saved: R("render", "indexing", "info", "Scan position backed up", () => "", quiet),
  channel_checkpoint_remote_save_failed: R("telegram", "indexing", "warn", "Scan position not backed up", () => "The scan position could not be copied to Telegram. Scanning continues.", { auto: true }),
  channel_scan_progress_estimate_unavailable: R("render", "indexing", "info", "Scan size unknown", () => "A progress estimate is not available for this channel, so no percentage is shown.", quiet),
  channel_scan_skipped_removed: R("render", "indexing", "info", "Scan skipped", () => "The source was removed while the scan was waiting."),
  channel_popularity_baseline_ready: R("render", "indexing", "info", "Popularity filter ready", () => "The channel average used by the one-time popularity filter has been measured."),
  channel_config_restore_started: R("render", "system", "info", "Restoring channel settings", () => "Reading the saved channel list from Telegram Saved Messages.", { proc: P("channel-config-restore", "Restoring channel settings", "start") }),
  channel_config_imported: R("render", "system", "success", "Channel settings restored", (d) => `${num(d.saved)} saved channel(s) loaded.`, { proc: P("channel-config-restore", "Restoring channel settings", "end") }),
  channel_config_import_skipped: R("render", "system", "info", "No saved channel settings", () => "Nothing was saved yet, so the configured channels are used.", { proc: P("channel-config-restore", "Restoring channel settings", "end") }),
  channel_config_import_failed: R("render", "system", "warn", "Saved channel settings not loaded", () => "They could not be read. The configured channels are used instead.", { proc: P("channel-config-restore", "Restoring channel settings", "end"), auto: true }),
  channel_config_save_started: R("render", "system", "info", "Saving channel settings", () => "", { quiet: true, proc: P("channel-config-save", "Saving channel settings", "start") }),
  channel_config_exported: R("render", "system", "success", "Channel settings saved", (d) => `${num(d.channels)} channel(s) saved to Telegram Saved Messages.`, { proc: P("channel-config-save", "Saving channel settings", "end") }),
  channel_config_save_failed: R("render", "system", "error", "Channel settings not saved", () => "They could not be saved to Telegram Saved Messages.", { proc: P("channel-config-save", "Saving channel settings", "end"), action: "Try again. If it keeps failing, check the Telegram connection." }),
  // --- indexing
  index_started: R("render", "indexing", "info", "Indexing started", (d) => `Scanning ${num(d.channels)} channel(s). ${num(d.songs)} songs are indexed so far.`, { proc: P("indexing", "Library indexing", "start") }),
  channel_index_started: R("telegram", "indexing", "info", "Scanning a channel", (d) => `${d.title || "A channel"}: ${d.mode || "looking for audio"}.`, { proc: P("indexing", "Library indexing", "step") }),
  channel_index_completed: R("telegram", "indexing", "success", "Channel scan finished", (d) => `${d.title || "A channel"}: checked ${num(d.checked)} posts and added ${num(d.added)} new song(s).`, { proc: P("indexing", "Library indexing", "step") }),
  index_completed: R("render", "indexing", "success", "Indexing finished", (d) => `Checked ${num(d.checked)} posts, added ${num(d.added)} new song(s). The library now has ${num(d.songs)} songs.`, { proc: P("indexing", "Library indexing", "end"), resolves: "indexing" }),
  index_failed: R("render", "indexing", "error", "Indexing failed", (d) => `The scan stopped. ${num(d.songs)} songs are still in the library.`, { proc: P("indexing", "Library indexing", "end"), key: "indexing", action: "Run Scan for new songs again once the cause is fixed." }),
  index_queued: R("render", "indexing", "info", "Next scan queued", () => "Another scan is still running, so the next one will start right after it."),
  indexing_blocked: R("render", "indexing", "warn", "Scan not started", (d) => d.reason || "Available memory is too low to start a scan safely.", { action: "Wait for memory to recover, or remove some sources." }),
  manual_scan_failed: R("render", "indexing", "error", "Scan could not start", () => "The scan request failed."),
  duplicates_removed: R("render", "indexing", "info", "Duplicate songs skipped", (d) => `${num(d.count)} duplicate copies were left out. ${num(d.songs)} songs remain.`),
  index_entries_deleted: R("render", "indexing", "info", "Index entries removed", (d) => `${num(d.removed)} entries were deleted from the index. The Telegram files were not touched.`),
  songs_reindexed: R("render", "indexing", "success", "Songs re-indexed", (d) => `${num(d.indexed)} song(s) refreshed${d.missing ? `, ${num(d.missing)} could not be found in Telegram` : ""}.`),
  song_reindex_failed: R("telegram", "indexing", "warn", "A song could not be re-indexed", (d) => `${d.title || "A song"} could not be refreshed.`),
  refresh_scheduled: R("render", "indexing", "info", "Automatic scans scheduled", (d) => `New songs are checked for every ${num(d.minutes)} minutes.`, quiet),
  // --- library files
  index_cache_load_started: R("render", "system", "info", "Loading the saved library", () => "Reading the local song index.", { proc: P("index-load", "Loading the saved library", "start") }),
  index_cache_loaded: R("render", "system", "success", "Library loaded", (d) => `${num(d.songs)} songs loaded from the saved index.`, { proc: P("index-load", "Loading the saved library", "end") }),
  index_cache_load_failed: R("render", "system", "warn", "Saved library not loaded", () => "The local index could not be read. It will be rebuilt from a snapshot or a new scan.", { proc: P("index-load", "Loading the saved library", "end"), auto: true }),
  index_cache_save_started: R("render", "system", "info", "Saving the library", () => "", { quiet: true, proc: P("index-save", "Saving the library", "start") }),
  index_cache_saved: R("render", "system", "success", "Library saved", (d) => `${num(d.songs)} songs saved (${bytes(d.bytes)}).`, { proc: P("index-save", "Saving the library", "end"), resolves: "index-save" }),
  index_cache_save_failed: R("render", "system", "error", "Library could not be saved", () => "The local index could not be written to disk.", { proc: P("index-save", "Saving the library", "end"), key: "index-save", action: "Check the disk space available to the service." }),
  // --- snapshots (Saved Messages)
  snapshot_export_started: R("render", "backup", "info", "Saving an index snapshot", (d) => `Packing ${num(d.songs)} songs for Telegram Saved Messages.`, { proc: P("snapshot-upload", "Saving an index snapshot", "start") }),
  snapshot_export_ready: R("render", "backup", "info", "Snapshot packed", (d) => `Compressed to ${bytes(d.compressedBytes)}.`, { proc: P("snapshot-upload", "Saving an index snapshot", "step") }),
  snapshot_uploaded: R("telegram", "backup", "success", "Snapshot saved to Telegram", (d) => `${num(d.songs)} songs saved (${bytes(d.compressedBytes)}).`, { proc: P("snapshot-upload", "Saving an index snapshot", "end"), resolves: "snapshot-upload" }),
  snapshot_upload_failed: R("telegram", "backup", "error", "Snapshot upload failed", () => "The index snapshot could not be uploaded. The next attempt happens automatically.", { proc: P("snapshot-upload", "Saving an index snapshot", "end"), key: "snapshot-upload", auto: true }),
  snapshot_destination_configured: R("telegram", "backup", "info", "Snapshot destination ready", (d) => `Snapshots go to ${d.channel || "the configured channel"}.`),
  snapshot_destination_restore_failed: R("telegram", "backup", "warn", "Snapshot destination not restored", () => "The saved snapshot channel could not be re-opened.", { auto: true }),
  snapshot_import_started: R("telegram", "backup", "info", "Restoring the library from a snapshot", () => "Looking for the newest snapshot in Telegram.", { proc: P("snapshot-import", "Restoring from a snapshot", "start") }),
  snapshot_extract_started: R("render", "backup", "info", "Unpacking the snapshot", (d) => `Reading ${bytes(d.bytes)} of saved index data.`, { proc: P("snapshot-import", "Restoring from a snapshot", "step") }),
  snapshot_import_completed: R("render", "backup", "success", "Library restored from a snapshot", (d) => `${bytes(d.bytes)} of index data loaded.`, { proc: P("snapshot-import", "Restoring from a snapshot", "end") }),
  snapshot_import_skipped: R("render", "backup", "info", "No snapshot to restore", (d) => d.reason || "No snapshot was found, so a scan may be needed.", { proc: P("snapshot-import", "Restoring from a snapshot", "end") }),
  snapshot_import_failed: R("render", "backup", "error", "Snapshot restore failed", () => "The saved snapshot could not be loaded.", { proc: P("snapshot-import", "Restoring from a snapshot", "end"), action: "Run a new scan to rebuild the library." }),
  snapshot_lookup_failed: R("telegram", "backup", "warn", "Snapshot search failed", (d) => `Looking for snapshots (${d.stage || "search"}) did not work.`, { auto: true }),
  old_snapshots_cleanup_started: R("telegram", "backup", "info", "Cleaning up old snapshots", (d) => `${num(d.count)} older snapshot(s) are being removed.`, { proc: P("snapshot-cleanup", "Cleaning up old snapshots", "start") }),
  old_snapshots_deleted: R("telegram", "backup", "success", "Old snapshots removed", (d) => `${num(d.count)} removed. The newest snapshot is kept.`, { proc: P("snapshot-cleanup", "Cleaning up old snapshots", "end") }),
  old_snapshot_cleanup_failed: R("telegram", "backup", "warn", "An old snapshot could not be removed", () => "It will be tried again next time.", { auto: true }),
  // --- search
  search_local_started: R("render", "streaming", "info", "Search", () => "", quiet),
  search_started: R("render", "streaming", "info", "Search", () => "", quiet),
  search_local_found: R("render", "streaming", "success", "Search found songs", (d) => `Found ${num(d.count)} song(s) for "${d.query}" in the library.`),
  search_found: R("render", "streaming", "success", "Search found songs", (d) => `Found ${num(d.count)} song(s) for "${d.query}"${d.tookMs !== undefined ? ` in ${secs(d.tookMs)}` : ""}.`),
  search_not_found: R("render", "streaming", "info", "Search found nothing", (d) => `No songs matched "${d.query}"${d.tookMs !== undefined ? ` (${secs(d.tookMs)})` : ""}.`),
  search_error: R("render", "streaming", "error", "Search failed", (d) => `Searching for "${d.query || ""}" did not finish.`),
  telegram_search_started: R("telegram", "streaming", "info", "Live Telegram search", () => "", quiet),
  telegram_search_found: R("telegram", "streaming", "success", "Live Telegram search found songs", (d) => `Not in the library, but Telegram returned ${num(d.count)} song(s) for "${d.query}".`),
  telegram_search_not_found: R("telegram", "streaming", "info", "Live Telegram search found nothing", (d) => `Telegram had no songs for "${d.query}" either.`),
  telegram_search_failed: R("telegram", "streaming", "warn", "A channel could not be searched", (d) => `${d.channel ? `Searching ${d.channel}` : "The live Telegram search"} did not work. Other channels are still used.`, { auto: true }),
  cache_search_fallback: R("render", "cache", "warn", "Cache search skipped", () => "The cache could not answer, so the full index was used instead.", { auto: true }),
  cache_search_measured: R("render", "cache", "info", "Cache search measured", (d) => `${d.mode || "?"} · ${d.tier || "?"} tier · "${d.query || "search"}" · ${secs(Number(d.durationMs) || 0)} · RSS ${bytes(d.rssAfterBytes)} (before ${bytes(d.rssBeforeBytes)}) · heap ${bytes(d.heapAfterBytes)} · Hot/Warm cache ${bytes(d.cacheBytes)}.`),
  cache_lookup_measured: R("render", "cache", "info", "Stream lookup measured", (d) => `${d.mode || "?"} · ${d.tier || "?"} tier · ${[d.title, d.artist].filter(Boolean).join(" — ") || "song lookup"} · ${secs(Number(d.durationMs) || 0)} · RSS ${bytes(d.rssAfterBytes)} (before ${bytes(d.rssBeforeBytes)}) · heap ${bytes(d.heapAfterBytes)} · Hot/Warm cache ${bytes(d.cacheBytes)}.`),
  stream_link_preparation_measured: R("render", "streaming", "info", "Stream link prepared", (d) => `${[d.title, d.artist].filter(Boolean).join(" — ") || "Song"} · ${secs(Number(d.durationMs) || 0)} · RSS ${bytes(d.rssAfterBytes)} (before ${bytes(d.rssBeforeBytes)}) · heap ${bytes(d.heapAfterBytes)}.`),
  cache_warm_failed: R("render", "cache", "warn", "Cache warm-up failed", () => "Popular songs could not be pre-loaded. Searches still work, only slightly slower at first.", { auto: true }),
  // --- streaming
  stream_info_requested: R("render", "streaming", "info", "Stream requested", (d) => d.title ? `${d.title}${d.artist ? " — " + d.artist : ""}.` : "A stream link was created.", { quiet: true }),
  stream_info_not_found: R("render", "streaming", "warn", "Song not found for streaming", () => "The requested song is not in the library any more."),
  playback_started: R("render", "streaming", "info", "Stream started", (d) => `${d.title || "A song"}${d.artist ? " — " + d.artist : ""} is playing.`),
  playback_first_audio: R("render", "streaming", "info", "First audio sent", () => "", quiet),
  playback_head_checked: R("render", "streaming", "info", "Stream checked", () => "", quiet),
  playback_resumed: R("render", "streaming", "warn", "Stream hiccup, resumed", (d) => `${d.title || "A song"} paused for a moment and was resumed automatically (attempt ${d.attempt || 1}).`, { auto: true, group: true }),
  playback_completed: R("render", "streaming", "success", "Stream completed", (d) => `${d.title || "A song"}${d.artist ? " — " + d.artist : ""} finished${d.bytesSent !== undefined ? ` (${bytes(d.bytesSent)})` : ""}.`),
  playback_interrupted: R("render", "streaming", "warn", "Stream stopped early", (d) => `${d.title || "A song"} stopped before the end${d.bytesSent !== undefined ? ` (${bytes(d.bytesSent)} of ${bytes(d.expectedBytes)} sent)` : ""}. This usually means the player moved on.`),
  playback_error: R("render", "streaming", "error", "Stream failed", (d) => `${d.title || "A song"} could not be delivered.`),
  playback_not_found: R("render", "streaming", "warn", "Song not found for streaming", () => "The requested song is not in the library any more."),
  playback_rejected: R("render", "streaming", "warn", "Stream refused", (d) => d.reason || "The request was not allowed (for example an expired or invalid link)."),
  stream_message_failed: R("telegram", "streaming", "error", "Could not open the song in Telegram", (d) => `${d.title || "A song"}'s Telegram message could not be read.`),
  stream_message_loaded: R("telegram", "streaming", "info", "Song opened", () => "", quiet),
  telegram_file_chunk_retry: R("telegram", "streaming", "warn", "Telegram download retrying", (d) => `${d.title || "A song"}: part of the file failed to download and is being retried (attempt ${d.attempt || 1}).`, { auto: true, group: true }),
  telegram_file_chunk_failed: R("telegram", "streaming", "error", "Telegram download failed", (d) => `${d.title || "A song"}: part of the file could not be downloaded.`),
  telegram_file_dc_changed: R("telegram", "streaming", "info", "Telegram server changed", () => "Telegram moved the file to another data center. The download continues.", { group: true }),
  track_lookup_failed: R("render", "streaming", "error", "Could not look up a song", () => "A song record could not be loaded."),
  service_not_ready: R("render", "system", "warn", "Request arrived too early", () => "A request came in while Telegram was still starting. It was asked to retry.", { group: true, auto: true }),
  request_failed: R("render", "system", "error", "A request failed", (d) => `${d.method || ""} ${d.path || "A request"} did not complete.`.trim()),
  manager_stats_failed: R("render", "dashboard", "error", "Dashboard data could not load", () => "The statistics for the dashboard could not be calculated.", { auto: true }),
  temp_admin_failed: R("render", "temporary", "error", "Temporary addon action failed", () => "A temporary addon request failed."),
  unhandled_rejection: R("render", "system", "error", "Unexpected background error", () => "A background task failed without being handled. The service kept running."),
  // --- temporary addons (logged by the admin routes; never contains a token)
  temp_addon_created: R("render", "temporary", "success", "Temporary addon created", (d) => `${d.name || "A guest addon"} was created${d.expiresAt ? `, expires ${new Date(d.expiresAt).toLocaleString("en-GB")}` : ""}.`),
  temp_addon_terminated: R("render", "temporary", "warn", "Temporary addon terminated", (d) => `${d.name || "A guest addon"} was ended early. Its link no longer works.`),
  temp_addon_token_replaced: R("render", "temporary", "info", "Temporary addon link replaced", (d) => `${d.name || "A guest addon"} has a new private link. The old one stopped working.`),
  temp_addon_removed: R("render", "temporary", "info", "Temporary addon removed", () => "A guest addon was deleted from the list."),
  temp_addons_load_failed: R("render", "temporary", "error", "Temporary addons could not load", () => "Saved temporary addon data could not be read, so they stay unavailable instead of starting from zero.", { action: "Check the Telegram connection and restart the service if it persists." }),
  temp_addons_save_failed: R("render", "temporary", "error", "Temporary addons not saved", () => "Usage could not be saved. The next save will try again.", { auto: true }),
  // --- Deplexo (written by the delivery pull in app.js)
  deplexo_unreachable: R("deplexo", "streaming", "error", "Cannot reach Deplexo", (d) => `Render cannot reach the audio delivery service${d.reason ? ` (${d.reason})` : ""}.`, { key: "deplexo-link", auto: true }),
  deplexo_connected: R("deplexo", "streaming", "success", "Deplexo connected", () => "Audio delivery is reachable again.", { resolves: "deplexo-link" }),
  deplexo_telegram_down: R("deplexo", "telegram", "error", "Deplexo cannot reach Telegram", () => "The delivery service is running but is not connected to Telegram, so it cannot deliver audio.", { key: "deplexo-telegram", action: "Check the Deplexo logs and its Telegram session." }),
  deplexo_telegram_up: R("deplexo", "telegram", "success", "Deplexo reconnected to Telegram", () => "The delivery service is connected to Telegram.", { resolves: "deplexo-telegram" }),
  deplexo_restarted: R("deplexo", "system", "info", "Deplexo restarted", () => "The delivery service restarted. Its live counters started again from zero."),
  deplexo_stream_completed: R("deplexo", "streaming", "success", "Deplexo delivered a song", (d) => `${d.title || "A song"}${d.artist ? " — " + d.artist : ""}: ${bytes(d.bytesSent)} sent${d.ms ? ` in ${secs(d.ms)}` : ""}.`),
  deplexo_stream_interrupted: R("deplexo", "streaming", "warn", "Deplexo delivery stopped early", (d) => `${d.title || "A song"} stopped after ${bytes(d.bytesSent)} of ${bytes(d.expectedBytes)}. This usually means the player moved on.`),
  deplexo_stream_failed: R("deplexo", "streaming", "error", "Deplexo delivery failed", (d) => `${d.title || "A song"} could not be delivered${d.bytesSent ? ` (${bytes(d.bytesSent)} sent)` : ""}.`),
  deplexo_busy_rejections: R("deplexo", "streaming", "warn", "Deplexo is at its stream limit", (d) => `${num(d.count)} request(s) were turned away because too many streams were running.`, { group: true }),
  // --- dashboard
  dashboard_error: R("dashboard", "dashboard", "error", "Dashboard problem", (d) => d.what || "The dashboard hit an error."),
  dashboard_request_failed: R("dashboard", "dashboard", "warn", "A dashboard request failed", (d) => `${d.what || "A request"} did not complete.`, { group: true }),
  dashboard_action: R("dashboard", "dashboard", "success", "Action completed", (d) => `${d.what || "An action"} finished.`),
  dashboard_action_failed: R("dashboard", "dashboard", "error", "Action failed", (d) => `${d.what || "An action"} did not finish.`),
  dashboard_slow_request: R("dashboard", "dashboard", "warn", "A dashboard request was slow", (d) => `${d.what || "A request"} took ${secs(d.ms)}.`, { group: true }),
  api_slow_request: R("render", "dashboard", "warn", "A dashboard request was slow", (d) => `${d.what || "A request"} took ${secs(d.ms)} to answer.`, { group: true }),
  api_server_error: R("render", "dashboard", "error", "A dashboard request failed", (d) => `${d.what || "A request"} returned an error (${d.status}).`, { group: true }),
  activity_cleared: R("render", "dashboard", "info", "Activity log cleared", (d) => `${num(d.removed)} older event(s) were removed. Library and settings were not touched.`),
};

// Backup service events (its own logger already writes readable fields; only the title and tone are added).
const BACKUP = {
  archive_scan_started: ["Archive scan started", "info", P("archive-scan", "Archive scan", "start")],
  archive_scan_paused: ["Archive scan paused", "warn", P("archive-scan", "Archive scan", "step")],
  archive_scan_resumed: ["Archive scan resumed", "info", P("archive-scan", "Archive scan", "step")],
  archive_scan_completed: ["Archive scan finished", "success", P("archive-scan", "Archive scan", "end")],
  comparison_started: ["Checking what needs backing up", "info", P("backup-compare", "Backup comparison", "start")],
  comparison_completed: ["Backup comparison finished", "success", P("backup-compare", "Backup comparison", "end")],
  comparison_failed: ["Backup comparison failed", "error", P("backup-compare", "Backup comparison", "end")],
  audit_started: ["Backup audit started", "info", P("backup-audit", "Backup audit", "start")],
  audit_completed: ["Backup audit finished", "success", P("backup-audit", "Backup audit", "end")],
  snapshot_creating: ["Creating backup snapshots", "info", P("backup-snapshot", "Backup snapshots", "start")],
  snapshot_verified: ["Backup snapshot verified", "success", P("backup-snapshot", "Backup snapshots", "end")],
  snapshot_failed: ["Backup snapshot failed", "error", P("backup-snapshot", "Backup snapshots", "end")],
  snapshot_restore_trying: ["Restoring from a backup snapshot", "info", P("backup-restore", "Backup restore", "start")],
  snapshot_restored: ["Backup restored from a snapshot", "success", P("backup-restore", "Backup restore", "end")],
  snapshot_restore_failed: ["Backup restore failed", "error", P("backup-restore", "Backup restore", "end")],
  snapshot_restore_invalid: ["A snapshot could not be used", "warn", null],
  backup_verified: ["Song backed up and verified", "success", null],
  backup_queued: ["Songs queued for backup", "info", null],
  backup_failed: ["A backup failed", "error", null],
  backup_blocked: ["Backup is blocked", "error", null],
  backup_retry_scheduled: ["A backup will be retried", "warn", null],
  backup_requeued: ["A song was re-queued for backup", "info", null],
  transfer_started: ["Backup transfer started", "info", null],
  floodwait: ["Backup paused by Telegram", "warn", null],
  audit_floodwait: ["Backup audit paused by Telegram", "warn", null],
  archive_message_missing: ["A backed-up song is missing", "warn", null],
  archive_records_missing: ["Backed-up songs are missing", "warn", null],
  archive_channel_configured: ["Archive channel set", "info", null],
  snapshot_channel_configured: ["Snapshot channel set", "info", null],
  failed_jobs_retried: ["Failed backups retried", "info", null],
  queue_recovered: ["Backup queue recovered", "info", null],
  tick_failed: ["A backup step failed", "error", null],
  config_persist_failed: ["Backup settings not saved", "warn", null],
  backup_index_reset: ["Backup index reset", "warn", null],
};
const CACHE = {
  promotion: ["Song moved to a faster cache", "info"], demotion: ["Song moved to a slower cache", "info"], eviction: ["Cache trimmed", "info"],
  memory_pressure: ["Memory level changed", "info"], cache_warmed: ["Cache warmed up", "success"], search_failed: ["Cache search failed", "warn"],
  cache_invalidated: ["Cache refreshed", "info"], cache_cleared: ["Cache cleared", "info"], settings_changed: ["Cache settings changed", "info"],
  stats_loaded: ["Usage statistics loaded", "info"], stats_saved: ["Usage statistics saved", "info"],
};

/** Build the readable parts of an event. source: telegram | app | backup | cache | delivery | client. */
export function describe(source, event, d = {}, isError = false) {
  const errorText = d.error || d.reason || "";
  let r;
  if (source === "backup") {
    const [title, sev, proc] = BACKUP[event] || [event.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()), d.level === "error" ? "error" : d.level === "warn" ? "warn" : "info", null];
    const flood = /flood/i.test(event) || /FLOOD_?WAIT/i.test(String(errorText));
    const bits = [d.message, d.error].filter(Boolean).map(String);
    r = {
      svc: flood ? "telegram" : "render", cat: "backup", sev: d.level === "error" ? "error" : d.level === "warn" && sev === "info" ? "warn" : sev, title,
      msg: () => (flood ? "Telegram asked backup to wait. It resumes by itself when the wait ends. " : "") + bits.join(" · "),
      proc, auto: /retry|floodwait|paused|requeued|recovered/.test(event), key: /floodwait/.test(event) ? "backup-flood" : /backup_failed|snapshot_failed/.test(event) ? "backup-" + event : undefined,
      resolves: event === "backup_verified" ? "backup-backup_failed" : event === "snapshot_verified" ? "backup-snapshot_failed" : undefined,
    };
  } else if (source === "cache") {
    const [title, cacheSev] = CACHE[event] || [event.replace(/_/g, " "), "info"];
    const sev = d.error && (cacheSev === "info" || cacheSev === "success") ? "warn" : cacheSev; // an event that carries an error is at least a warning
    const st = d.state;
    const pressure = event === "memory_pressure";
    r = {
      svc: "render", cat: "cache", sev: pressure ? (st === "normal" ? "success" : st === "elevated" ? "warn" : "error") : sev, title: pressure ? (st === "normal" ? "Memory back to normal" : "Memory is getting low") : title,
      msg: () => pressure
        ? (st === "normal" ? "Available memory has recovered." : "Available memory is getting low. The cache manager is reducing stored items.")
        : event === "promotion" || event === "demotion" ? `${d.title || "A song"} moved from ${d.from || "?"} to ${d.to || "?"} cache.`
        : event === "eviction" ? `${d.title || "A song"} was dropped from memory${d.reason ? ` (${d.reason})` : ""}. It is still in the library.`
        : event === "cache_invalidated" ? `${num(d.count)} cached answers were dropped${d.reason ? ` (${d.reason})` : ""}.`
        : [d.reason, d.error, d.count !== undefined ? `${num(d.count)} records` : ""].filter(Boolean).join(" · "),
      key: pressure && st !== "normal" ? "memory" : undefined, resolves: pressure && st === "normal" ? "memory" : undefined, auto: pressure && st !== "normal",
      group: ["promotion", "demotion", "eviction"].includes(event),
    };
  } else {
    r = RULES[event];
    if (!r) {
      const title = event.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
      r = R(source === "telegram" ? "telegram" : "render", /scan|index/.test(event) ? "indexing" : /backup|snapshot/.test(event) ? "backup" : /search|stream|playback/.test(event) ? "streaming" : /temp/.test(event) ? "temporary" : "system", isError ? "error" : "info", title, () => "");
    }
  }
  if (r.quiet) return null;
  // A reported error is never shown as fine. Backup and cache events have no per-event judgement, so for them it is always an error.
  const severity = isError && (source === "backup" || source === "cache" || r.sev === "info" || r.sev === "success") ? "error" : r.sev;
  let message = "";
  try { message = String(r.msg(d) || "").trim(); } catch { message = ""; }
  const ex = errorText ? explainError(errorText) : null;
  let service = r.svc, category = r.cat, recovery = "none", action = r.action || null;
  if (ex) {
    if (ex.category === "telegram" && (severity === "warn" || severity === "error") && service === "render") service = "telegram";
    if (ex.category === "telegram" && category === "system") category = "telegram";
    message = message ? `${message} ${ex.text}` : ex.text;
    recovery = ex.recovery;
    action = action && ex.recovery !== "critical" ? action : ex.action || action;
  } else if (!message && d.message) message = String(d.message);
  if ((severity === "warn" || severity === "error") && recovery === "none" && r.auto) recovery = "auto";
  if (severity === "error" && recovery === "none" && r.action) recovery = "attention";
  if (severity === "success" || severity === "info") recovery = "none";
  return {
    service, category, severity, title: r.title, message, action, recovery, proc: r.proc || null, key: r.key, resolves: r.resolves,
    group: r.group === true, durationMs: Number(d.durationMs ?? d.tookMs ?? d.ms) || undefined,
  };
}

const IMPORTANT = (e) => e.severity === "warn" || e.severity === "error";

export class ActivityLog {
  constructor({ now = Date.now, file = null, max = LIMITS.max } = {}) {
    this.now = now; this.file = file; this.max = max;
    this.events = []; this.byId = new Map(); this.nextId = 1; this.rev = 0;
    this.processes = new Map(); this.active = new Map(); this.open = new Map(); // recovery key -> event id of the open problem
    this.lastPersist = 0; this.dirty = false; this.loaded = false;
    this.lastGroup = new Map(); // fingerprint -> event
    this.lastPrune = 0;
    this.totals = { recorded: 0, grouped: 0, dropped: 0 };
  }

  /** Forward a raw event. Never throws. */
  add(source, event, details = {}, isError = false) {
    try {
      const d = describe(source, String(event), details || {}, isError);
      if (!d) return null;
      return this.#store(source, String(event), details || {}, d);
    } catch { return null; }
  }

  /** An event that already has all its readable parts (used for the dashboard and Deplexo). */
  addRaw(partial) {
    try { return this.#store("raw", partial.event || "event", partial.details || {}, partial); } catch { return null; }
  }

  #store(source, event, details, d) {
    const ts = Number(details.at) > 0 ? Number(details.at) : this.now();
    const clean = cleanDetails(details);
    const message = scrub(d.message || "");
    const fingerprint = `${d.service}|${d.severity}|${d.group ? event : event + "|" + message}`; // never merge events of different severity
    const prev = this.lastGroup.get(fingerprint);
    if (prev && ts - prev.lastTs < LIMITS.groupMs && this.byId.get(prev.id) === prev && !d.key) {
      prev.count++; prev.lastTs = ts; prev.rev = ++this.rev; prev.details = clean; if (d.group) prev.message = message;
      const p = prev.processId && this.processes.get(prev.processId);
      if (p && p.status === "running") { p.lastTs = ts; p.rev = this.rev; }
      this.totals.grouped++; this.dirty = true;
      return prev;
    }
    const e = {
      id: this.nextId++, rev: ++this.rev, ts, lastTs: ts, service: d.service, category: d.category, event, severity: d.severity,
      status: d.severity === "error" ? "failed" : d.severity === "warn" ? "warn" : "info", title: d.title, message, action: d.action || null,
      recovery: d.recovery || "none", processId: null, durationMs: d.durationMs, count: 1, details: clean,
    };
    if (d.key) e.key = d.key;
    if (d.group) e.group = true;
    if (d.severity === "success") e.status = "done";
    this.#process(e, d);
    if (d.key && IMPORTANT(e)) { const old = this.open.get(d.key); if (!old) this.open.set(d.key, e.id); }
    if (d.resolves && this.#resolve(d.resolves, e)) e.recovery = "recovered";
    this.events.push(e); this.byId.set(e.id, e); this.lastGroup.set(fingerprint, e);
    this.totals.recorded++; this.dirty = true;
    this.#prune();
    return e;
  }

  #resolve(key, by) {
    const id = this.open.get(key);
    if (!id) return false;
    this.open.delete(key);
    const old = this.byId.get(id);
    if (old) { old.recovery = "recovered"; old.recoveredAt = by.ts; old.recoveredBy = by.id; old.rev = ++this.rev; }
    return true;
  }

  #process(e, d) {
    if (!d.proc) return;
    const { id, name, role } = d.proc;
    let p = this.processes.get(this.active.get(id));
    if (!p || p.status !== "running") {
      if (p && role !== "start") { if (role === "step") return; p = null; } // a late step after the end belongs to no process
      p = { runId: `${id}#${e.id}`, id, name, service: e.service, category: e.category, startedAt: e.ts, steps: [], status: "running" };
      this.processes.set(p.runId, p); this.active.set(id, p.runId);
    }
    e.processId = p.runId;
    p.steps.push({ ts: e.ts, title: e.title, message: e.message, severity: e.severity });
    if (p.steps.length > 40) p.steps.splice(1, p.steps.length - 40);
    p.currentStep = e.title; p.lastTs = e.ts; p.rev = this.rev;
    if (role === "end") {
      p.status = e.severity === "error" ? "failed" : e.severity === "warn" ? "warn" : "done"; p.endedAt = e.ts;
      p.durationMs = e.ts - p.startedAt; e.durationMs = e.durationMs || p.durationMs; p.error = e.severity === "error" ? e.message : undefined;
    }
    if (this.processes.size > LIMITS.maxProcesses) for (const [k, v] of this.processes) { if (v.status !== "running") { this.processes.delete(k); break; } }
  }

  #prune() {
    const t = this.now();
    // Age pruning runs on the first add after each minute (cheap: the log is capped); the count cap is enforced on every add.
    if (this.events.length <= this.max && t - this.lastPrune < MIN) return;
    this.lastPrune = t;
    const keep = [];
    for (const e of this.events) {
      const age = t - e.lastTs;
      if (age > (IMPORTANT(e) ? LIMITS.importantMs : LIMITS.routineMs)) { this.#drop(e); continue; }
      keep.push(e);
    }
    this.events = keep;
    while (this.events.length > this.max) {
      let i = this.events.findIndex((e) => !IMPORTANT(e));
      if (i < 0) i = 0;
      this.#drop(this.events[i]); this.events.splice(i, 1);
    }
  }
  #drop(e) { this.byId.delete(e.id); this.totals.dropped++; for (const [k, v] of this.open) if (v === e.id) this.open.delete(k); }

  /** Events changed after revision `since`, oldest first, optionally filtered. */
  query({ since = 0, limit = 400, filter = null } = {}) {
    const out = [];
    for (const e of this.events) if (e.rev > since && (!filter || filter(e))) out.push(e);
    return out.length > limit ? out.slice(-limit) : out;
  }
  get revision() { return this.rev; }

  processList() {
    return [...this.processes.values()].sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0)).map((p) => ({ ...p, steps: p.steps.slice(-40) }));
  }
  counts(sinceMs = DAY) {
    const t = this.now(); let errors = 0, warnings = 0, lastSuccess = null, needsAttention = 0;
    for (const e of this.events) {
      if (t - e.lastTs > sinceMs) continue;
      if (e.severity === "error") errors += e.count; else if (e.severity === "warn") warnings += e.count;
      if (e.severity === "success" && (!lastSuccess || e.lastTs > lastSuccess.ts)) lastSuccess = { ts: e.lastTs, title: e.title, service: e.service };
      if (IMPORTANT(e) && e.recovery !== "recovered" && (e.recovery === "attention" || e.recovery === "critical") ) needsAttention++;
    }
    return { errors, warnings, lastSuccess, needsAttention, open: [...this.open.keys()] };
  }

  /** Remove routine and old events. Only this in-memory log (and its saved copy) is touched; nothing else. */
  clear({ olderThanMs = 0, keepImportant = false } = {}) {
    const t = this.now(); let removed = 0;
    this.events = this.events.filter((e) => {
      const old = t - e.lastTs >= olderThanMs;
      if (old && !(keepImportant && IMPORTANT(e))) { this.#drop(e); removed++; return false; }
      return true;
    });
    if (!olderThanMs && !keepImportant) { this.processes.clear(); this.active.clear(); this.open.clear(); this.lastGroup.clear(); }
    this.rev++; this.dirty = true; this.persist(true);
    return removed;
  }

  // ---- optional persistence (only when the service has a data folder). Warnings/errors and processes survive a restart.
  load() {
    if (!this.file || this.loaded) return; this.loaded = true;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
      for (const e of (j.events || []).slice(-this.max)) {
        if (!e || !e.id || this.byId.has(e.id)) continue;
        e.message = scrub(e.message || ""); e.rev = ++this.rev; this.events.push(e); this.byId.set(e.id, e); this.nextId = Math.max(this.nextId, e.id + 1);
        if (e.key && IMPORTANT(e) && e.recovery !== "recovered") this.open.set(e.key, e.id); // still-open problem: a later recovery event can resolve it
        this.lastGroup.set(`${e.service}|${e.severity}|${e.group ? e.event : e.event + "|" + e.message}`, e);
      }
      for (const p of j.processes || []) { if (!p.runId) continue; if (p.status === "running") { p.status = "warn"; p.endedAt = p.lastTs; p.error = "Interrupted by a restart"; } this.processes.set(p.runId, p); }
    } catch { /* first run, or an unreadable file: start clean */ }
  }
  persist(force = false) {
    if (!this.file || !this.dirty) return;
    const t = this.now();
    if (!force && t - this.lastPersist < LIMITS.persistEveryMs) return;
    this.lastPersist = t; this.dirty = false;
    try {
      const events = this.events.filter(IMPORTANT).slice(-400);
      const tmp = this.file + ".tmp";
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, events, processes: this.processList().slice(0, 40) }));
      fs.renameSync(tmp, this.file);
    } catch { /* logging must never break the service */ }
  }
}

/** The process-wide log shared by every module. */
export const activity = new ActivityLog();
export const recordActivity = (source, event, details, isError) => activity.add(source, event, details, isError);
