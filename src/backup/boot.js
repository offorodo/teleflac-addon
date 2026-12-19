// Starts the backup feature next to the existing addon. It reuses the addon's one Telegram client, adds no second
// session, and is isolated: any failure here is logged and the addon keeps serving. BACKUP_DISABLED=1 turns it off.
import path from "node:path";
import { BackupService, CONFIG_STATE_TAG } from "./service.js";
import { TelegramBackupTransport } from "./transport.js";

/** Counts local streams so backup work yields to playback. Wraps source.stream without changing what it yields. */
export function monitorPlayback(source) {
  const m = { active: 0, lastEnd: 0 };
  const original = source.stream.bind(source);
  source.stream = async function* (...args) {
    m.active++;
    try { yield* original(...args); } finally { m.active--; m.lastEnd = Date.now(); }
  };
  m.isBusy = () => m.active > 0 || Date.now() - m.lastEnd < 10_000;
  return m;
}

export async function startBackup({ source, app, ready = Promise.resolve() }) {
  if (/^(1|true|yes)$/i.test(process.env.BACKUP_DISABLED || "")) { console.log("[Backup] Disabled by BACKUP_DISABLED"); return null; }
  const dir = source.cfg.dataDir;
  const playback = monitorPlayback(source);
  const service = new BackupService({
    dbFile: path.join(dir, "backup-v1.db"), dir, store: source, transport: new TelegramBackupTransport(source),
    mainReady: () => source.ready, isBusy: playback.isBusy,
    // Settings also live in Saved Messages, so they survive a wiped disk (Render Free).
    persistConfig: (cfg) => source.saveStateDoc(CONFIG_STATE_TAG, JSON.stringify(cfg)),
    loadConfig: async () => { const t = await source.loadStateDoc(CONFIG_STATE_TAG); return t ? JSON.parse(t) : null; },
  });
  service.initializing = true;
  service.initializationError = null;
  app.locals.backup = service; // Status is readable while Telegram connects and Saved Messages recovery runs.
  try {
    await ready;
    await service.init();
    service.start();
    service.initializing = false;
    console.log(`[Backup] Ready · ${service.cfg.archiveChannelId ? "archive channel configured" : "open the Backup & recovery tab to set an archive channel"}`);
    return service;
  } catch (error) {
    service.initializing = false;
    service.initializationError = error?.message || String(error);
    throw error;
  }
}
