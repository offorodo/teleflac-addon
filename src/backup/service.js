// BackupService: owns the backup database, runs at most one background task at a time (scan, comparison, audit,
// snapshot or transfer loop), and exposes status and controls. One Telegram client, shared through the transport.
import fs from "node:fs";
import { BackupDb } from "./db.js";
import { BackupLog } from "./logger.js";
import { BackupWorker } from "./worker.js";
import { classify } from "./errors.js";
import { runArchiveScan, scanState } from "./scanner.js";
import { runComparison, compareState } from "./comparer.js";
import { runAudit, auditState } from "./audit.js";
import { createSnapshot, restoreFromSnapshots } from "./snapshots.js";
import { stage, estimateTransferEta } from "./progress.js";
import { inWindow, localDate, msUntilOpen, validateSchedule } from "./schedule.js";

export const DEFAULT_CONFIG = {
  archiveChannel: "", archiveChannelId: "", archiveChannelTitle: "",
  snapshotChannel: "", snapshotChannelId: "", snapshotChannelTitle: "",
  timezone: "Asia/Kathmandu", windowStart: "00:00", windowEnd: "06:00",
  paused: false, requeueMissing: true,
  batchSize: 200, minBatch: 25, maxBatch: 500, memoryLimitMB: 512, memoryHighPct: 70, memoryCriticalPct: 85,
  snapshotRetention: 7, auditHours: 24, compareMinutes: 5, transferGapMs: 1500,
};
const CONFIG_STATE_TAG = "teleflac-backup-config-v1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function memoryLevelFromRss(cfg, rss = process.memoryUsage().rss) {
  const pct = (rss / (cfg.memoryLimitMB * 1048576)) * 100;
  return pct >= cfg.memoryCriticalPct ? "critical" : pct >= cfg.memoryHighPct ? "high" : "ok";
}

export class BackupService {
  /**
   * deps: { dbFile, dir, transport, store (main index), mainReady(), isBusy(), memoryLevel(), now(), persistConfig(cfg), loadConfig(),
   *         log, tickMs }
   */
  constructor(deps) {
    const given = Object.fromEntries(Object.entries(deps).filter(([, v]) => v !== undefined)); // an undefined option must not erase a default
    Object.assign(this, { now: () => Date.now(), isBusy: () => false, mainReady: () => true, persistConfig: async () => {}, loadConfig: async () => null, tickMs: 20_000 }, given);
    this.db = deps.db || new BackupDb(deps.dbFile);
    this.log = deps.log || new BackupLog({ sink: (e) => this.db.addEvent(e) });
    this.cfg = { ...DEFAULT_CONFIG, ...(this.db.kvGet("config", {}) || {}) };
    this.task = null; this.taskName = null; this.timer = null; this.wants = this.db.kvGet("wants", {}) || {};
    this._batch = this.cfg.batchSize;
    this.worker = new BackupWorker({ db: this.db, transport: this.transport, log: this.log, config: () => this.cfg, now: () => this.now(), isBusy: () => this.isBusy(),
      memoryLevel: () => this.memory() });
  }

  memory() { return this.memoryLevelFn ? this.memoryLevelFn() : (this.memoryLevel ? this.memoryLevel() : memoryLevelFromRss(this.cfg)); }

  /** Bounded, memory-aware batch size: shrinks quickly under pressure, grows slowly when memory is comfortable. */
  batchSize() {
    const c = this.cfg, level = this.memory();
    if (level === "critical") this._batch = c.minBatch;
    else if (level === "high") this._batch = Math.max(c.minBatch, Math.floor(this._batch / 2));
    else this._batch = Math.min(c.batchSize, c.maxBatch, Math.max(this._batch, c.minBatch) + Math.ceil(this._batch * 0.25));
    return this._batch;
  }
  shouldStop() { return Boolean(this.cfg.paused) || this.memory() === "critical" || this.stopping === true; }

  async init() {
    const recovered = this.db.recoverInterrupted();
    if (recovered) this.log.warn("queue_recovered", { jobs: recovered, message: "Interrupted transfers will be checked against the archive before anything is sent again" });
    const fresh = !this.db.kvGet("config", null) && !this.db.archiveCounts().total;
    if (fresh) {
      const saved = await this.loadConfig().catch(() => null); // survives a wiped disk: kept in Saved Messages
      if (saved) { this.cfg = { ...DEFAULT_CONFIG, ...saved }; this.db.kvSet("config", this.cfg); this.log.info("config_restored", { message: "Backup settings recovered from Saved Messages" }); }
      if (this.cfg.snapshotChannelId && this.cfg.archiveChannelId) {
        this.log.warn("database_empty", { message: "Backup database is empty (new or wiped disk); trying the newest valid snapshot" });
        try { const r = await restoreFromSnapshots({ db: this.db, transport: this.transport, log: this.log, channelId: this.cfg.snapshotChannelId, dir: this.dir }); if (r.restored) this._want("scan", true); }
        catch (e) { this.log.error("snapshot_restore_failed", { error: e.message }); }
      }
    }
  }
  start() { this.timer = setInterval(() => this.tick().catch((e) => this.log.error("tick_failed", { error: e.message })), this.tickMs); this.timer.unref?.(); }
  async stop() { this.stopping = true; clearInterval(this.timer); await this.task?.catch(() => {}); this.stopping = false; }
  _want(k, v) { this.wants[k] = v; this.db.kvSet("wants", this.wants); }

  _run(name, fn) {
    this.taskName = name;
    this.task = Promise.resolve().then(fn).catch((e) => {
      const c = classify(e);
      if (c.kind === "flood") { // exact server-provided wait, shared by every Telegram-touching task and honoured after a restart
        const until = this.now() + c.seconds * 1000;
        this.db.kvSet("flood", { until, seconds: c.seconds, since: this.now() });
        this.log.warn("floodwait", { task: name, seconds: c.seconds, resumeAt: new Date(until).toISOString(), message: "Paused; progress is saved" });
      }
      return { error: e.message };
    }).finally(() => { this.task = null; this.taskName = null; });
    return this.task;
  }

  /** One scheduling decision. Returns what ran (or why not). Tests call this directly; production calls it on a timer. */
  async tick() {
    if (this.task) return { state: "busy", task: this.taskName };
    const cfg = this.cfg, now = this.now();
    if (!cfg.archiveChannelId) return { state: "not_configured" };
    if (cfg.paused) return { state: "paused" };
    if (this.memory() === "critical") return { state: "memory_pause" };
    const floodUntil = this.worker.floodUntil();
    if (floodUntil > now) return { state: "floodwait", until: floodUntil };
    const scan = scanState(this.db);
    // A scan that was running or paused when the process stopped resumes by itself; a failed one waits for the operator.
    const resumable = ["running", "paused"].includes(scan.status) && scan.channelId === String(cfg.archiveChannelId);
    if (this.wants.scan || resumable) {
      this._want("scan", false);
      await this._run("archive_scan", () => runArchiveScan({ now: () => this.now(), db: this.db, transport: this.transport, log: this.log, channelId: cfg.archiveChannelId,
        batchSize: () => this.batchSize(), shouldStop: () => this.shouldStop() }));
      return { state: "ran", task: "archive_scan" };
    }
    if (scan.status !== "complete") return { state: "awaiting_scan" };

    const cmp = compareState(this.db);
    const compareDue = this.wants.compare || cmp.status === "needed" || cmp.status === "paused" || cmp.status === "idle" || cmp.status === "failed"
      || (this.mainReady() && (now - (cmp.updatedAt || 0) > cfg.compareMinutes * 60_000 || cmp.epoch !== (this.store.records.epoch || "memory")));
    if (this.mainReady() && compareDue) {
      const force = Boolean(this.wants.compare);
      this._want("compare", false);
      await this._run("comparison", () => runComparison({ now: () => this.now(), db: this.db, store: this.store, log: this.log, destChannel: cfg.archiveChannelId,
        excludePeers: new Set([cfg.archiveChannelId, cfg.snapshotChannelId].filter(Boolean).map(String)), batchSize: () => this.batchSize(),
        shouldStop: () => this.shouldStop(), requeueMissing: cfg.requeueMissing, force }));
      return { state: "ran", task: "comparison" };
    }

    const open = inWindow(now, cfg);
    const audit = auditState(this.db);
    if (open && (audit.status === "running" || audit.status === "paused" || !audit.completedAt || now - audit.completedAt > cfg.auditHours * 3600_000)) {
      const r = await this._run("audit", () => runAudit({ now: () => this.now(), db: this.db, transport: this.transport, log: this.log, channelId: cfg.archiveChannelId, batchSize: () => this.batchSize(), shouldStop: () => this.shouldStop() }));
      if (auditState(this.db).missingFound > 0 && auditState(this.db).status === "complete") this._want("compare", true); // re-check them against the main index
      return { state: "ran", task: "audit", result: r };
    }
    if (open && cfg.snapshotChannelId && this._snapshotDue(now)) {
      if (this.transport.source?.indexing) return { state: "waiting", task: "main_index_scan" };
      await this._run("snapshot", async () => {
        const source = this.transport.source;
        if (source?.ready && source.records?.size) { source.saveCache(); await source.uploadSnapshot(); }
        return createSnapshot({ db: this.db, transport: this.transport, log: this.log, channelId: cfg.snapshotChannelId, dir: this.dir, retain: cfg.snapshotRetention, now: () => this.now() });
      });
      return { state: "ran", task: "snapshot" };
    }
    if (this.worker.gate()) return this.worker.gate();
    const out = await this._run("transfer", async () => {
      for (let i = 0; i < 100000 && !this.shouldStop(); i++) {
        const r = await this.worker.step();
        if (r.state !== "worked") return r;
        if (this.cfg.transferGapMs) await sleep(this.cfg.transferGapMs); // keep backup traffic gentle
      }
    });
    return out && out.state ? { ...out, task: "transfer" } : { state: "ran", task: "transfer" };
  }

  _snapshotDue(now) {
    const last = this.db.get("SELECT max(created_at) t FROM snapshots WHERE status='verified' AND channel_id=?", String(this.cfg.snapshotChannelId || ""))?.t;
    return !last || localDate(last, this.cfg.timezone) < localDate(now, this.cfg.timezone);
  }

  // ---------------- controls ----------------
  /** Validate and apply settings. Channel references are checked against Telegram (read access and permission to post). */
  async configure(input, { confirm = false } = {}) {
    const snapshotChanged = input.snapshotChannel !== undefined && String(input.snapshotChannel).trim() !== this.cfg.snapshotChannel;
    const next = { ...this.cfg };
    for (const k of ["timezone", "windowStart", "windowEnd"]) if (input[k] !== undefined) next[k] = String(input[k]).trim();
    for (const k of ["requeueMissing"]) if (input[k] !== undefined) next[k] = Boolean(input[k]);
    for (const [k, lo, hi] of [["batchSize", 10, 2000], ["snapshotRetention", 3, 60], ["auditHours", 1, 720], ["memoryLimitMB", 128, 65536]]) {
      if (input[k] !== undefined) { const n = Number(input[k]); if (!Number.isInteger(n) || n < lo || n > hi) throw httpError(400, `${k} must be a whole number from ${lo} to ${hi}`); next[k] = n; }
    }
    const bad = validateSchedule(next); if (bad) throw httpError(400, bad);
    if (input.archiveChannel !== undefined && String(input.archiveChannel).trim() !== this.cfg.archiveChannel) {
      const ref = String(input.archiveChannel).trim();
      if (this.cfg.archiveChannelId && !confirm) throw httpError(409, "Changing the archive channel restarts the archive scan. Confirm to continue.", "confirm_required");
      const ch = await this.transport.checkChannel(ref);
      if (!ch.canRead) throw httpError(400, "This account cannot read that channel.");
      if (!ch.canPost) throw httpError(400, "This account cannot post in that channel, so it cannot be used as an archive.");
      if (this.cfg.snapshotChannelId && String(ch.id) === String(this.cfg.snapshotChannelId)) throw httpError(400, "The archive and snapshot channels must be different.");
      Object.assign(next, { archiveChannel: ref, archiveChannelId: String(ch.id), archiveChannelTitle: ch.title || "" });
      this.db.kvSet("scan", null); this.db.kvPatch("compare", { status: "needed" });
      this.log.info("archive_channel_configured", { channel: ch.title || ch.id });
    }
    if (input.snapshotChannel !== undefined && String(input.snapshotChannel).trim() !== this.cfg.snapshotChannel) {
      const ref = String(input.snapshotChannel).trim();
      if (ref) {
        const ch = await this.transport.checkChannel(ref);
        if (!ch.canRead || !ch.canPost) throw httpError(400, "This account needs to read and post in the snapshot channel.");
        if (String(ch.id) === String(next.archiveChannelId)) throw httpError(400, "The archive and snapshot channels must be different.");
        Object.assign(next, { snapshotChannel: ref, snapshotChannelId: String(ch.id), snapshotChannelTitle: ch.title || "" });
        this.log.info("snapshot_channel_configured", { channel: ch.title || ch.id });
      } else Object.assign(next, { snapshotChannel: "", snapshotChannelId: "", snapshotChannelTitle: "" });
    }
    if (next.snapshotChannel) await this.transport.source?.setSnapshotChannel?.(next.snapshotChannel);
    this.cfg = next; this.db.kvSet("config", next); this.worker.clearBlocked();
    await Promise.resolve(this.persistConfig(next)).catch((e) => this.log.warn("config_persist_failed", { error: e.message }));
    // On first configuration or a destination change, export both existing indexes immediately.
    // Main-index export serializes current records; it never invokes indexAll() or scans Telegram.
    if (snapshotChanged && next.snapshotChannelId) {
      const source = this.transport.source;
      if (source?.indexing) {
        this.log.warn("main_index_snapshot_deferred", { message: "Current index scan is active; its normal checkpoint will export to the newly configured destination." });
      } else if (source?.records?.size) {
        source.saveCache();
        await source.uploadSnapshot();
        this.log.info("main_index_snapshot_exported", { records: source.records.size, channel: next.snapshotChannelTitle || next.snapshotChannelId });
      }
      await createSnapshot({ db: this.db, transport: this.transport, log: this.log, channelId: next.snapshotChannelId, dir: this.dir, retain: next.snapshotRetention, now: () => this.now() });
    }
    return this.publicConfig();
  }
  publicConfig() { const { archiveChannel, archiveChannelId, archiveChannelTitle, snapshotChannel, snapshotChannelId, snapshotChannelTitle, timezone, windowStart, windowEnd, paused, requeueMissing, batchSize, snapshotRetention, auditHours, memoryLimitMB } = this.cfg; return { archiveChannel, archiveChannelId, archiveChannelTitle, snapshotChannel, snapshotChannelId, snapshotChannelTitle, timezone, windowStart, windowEnd, paused, requeueMissing, batchSize, snapshotRetention, auditHours, memoryLimitMB }; }
  _need() { if (!this.cfg.archiveChannelId) throw httpError(400, "Configure the archive channel first."); }
  startScan({ restart = false } = {}) { this._need(); if (restart) this.db.kvSet("scan", null); this._want("scan", true); return { started: true }; }
  startComparison() { this._need(); if (scanState(this.db).status !== "complete") throw httpError(409, "Finish the archive scan first."); this._want("compare", true); return { started: true }; }
  async setPaused(paused) { this.cfg = { ...this.cfg, paused: Boolean(paused) }; this.db.kvSet("config", this.cfg); this.log.info(paused ? "backups_paused" : "backups_resumed", {}); if (!paused) this.worker.clearBlocked(); return { paused: this.cfg.paused }; }
  retryFailed() { const n = this.db.retryFailed(); this.log.info("failed_jobs_retried", { count: n }); return { retried: n }; }
  async snapshotNow() {
    if (!this.cfg.snapshotChannelId) throw httpError(400, "Configure the snapshot channel first.");
    if (this.task) throw httpError(409, `Busy: ${this.taskName}`);
    if (this.transport.source?.indexing) throw httpError(409, "The main index is currently scanning. Try again when indexing finishes.");
    return this._run("snapshot", async () => {
      const source = this.transport.source;
      let mainIndex = null;
      if (source?.ready && source.records?.size) {
        source.saveCache();
        await source.uploadSnapshot(); // exports current records only; does not call indexAll()
        mainIndex = { exported: true, records: source.records.size };
      } else mainIndex = { exported: false, reason: "main index is not ready or empty" };
      const backupIndex = await createSnapshot({ db: this.db, transport: this.transport, log: this.log, channelId: this.cfg.snapshotChannelId, dir: this.dir, retain: this.cfg.snapshotRetention, now: () => this.now() });
      return { ok: true, mainIndex, backupIndex };
    });
  }
  async restore({ confirm } = {}) {
    if (confirm !== "RESTORE") throw httpError(409, 'Restoring replaces the backup index with a snapshot. Send confirm: "RESTORE".', "confirm_required");
    if (!this.cfg.snapshotChannelId) throw httpError(400, "Configure the snapshot channel first.");
    if (this.task) throw httpError(409, `Busy: ${this.taskName}`);
    const r = await this._run("restore", () => restoreFromSnapshots({ db: this.db, transport: this.transport, log: this.log, channelId: this.cfg.snapshotChannelId, dir: this.dir }));
    if (r?.restored) this._want("scan", true);
    return r;
  }
  resetArchiveIndex({ confirm } = {}) {
    if (confirm !== "RESET") throw httpError(409, 'This clears the backup index and queue (not Telegram, not the main index). Send confirm: "RESET".', "confirm_required");
    if (this.task) throw httpError(409, `Busy: ${this.taskName}`);
    this.db.tx(() => { this.db.clearArchive(); this.db.run("DELETE FROM queue"); });
    for (const k of ["scan", "compare", "audit", "samples", "flood", "blocked"]) this.db.kvSet(k, null);
    this.log.warn("backup_index_reset", { message: "Backup index and queue cleared. The main index and Telegram messages are untouched." });
    return { reset: true };
  }

  // ---------------- status ----------------
  status() {
    const now = this.now(), cfg = this.cfg, db = this.db;
    const scan = scanState(db), cmp = compareState(db), audit = auditState(db), q = db.queueCounts(), a = db.archiveCounts();
    const flood = db.kvGet("flood", {}) || {}, floodActive = Number(flood.until) > now;
    const open = cfg.archiveChannelId ? inWindow(now, cfg) : false;
    const active = q.pending + q.processing + q.verifying + q.waiting_floodwait + q.waiting_window + q.needs_reconciliation;
    const scanTotal = scan.totalEstimate || (scan.status === "complete" ? scan.seen : 0);
    const progress = {
      archiveIndexing: stage(scan.status === "complete" ? scan.seen : scan.seen, scan.status === "complete" ? scan.seen : scanTotal, { status: scan.status, verified: scan.verified }),
      comparison: stage(cmp.checked, cmp.total, { status: cmp.status }),
      transfer: stage(q.completed, q.completed + active, { status: this.taskName === "transfer" ? "running" : active ? "waiting" : "idle" }),
      finalReconciliation: stage(audit.checked, audit.total || a.present, { status: audit.status }),
    };
    const samples = this.worker.samples();
    const eta = estimateTransferEta({ remaining: active, samples, now, floodUntil: flood.until || 0, schedule: cfg.archiveChannelId ? cfg : null, paused: cfg.paused });
    const snaps = db.snapshots(30), verified = snaps.filter((s) => s.status === "verified");
    const gate = this.worker.gate();
    // Last successful backup: a stored pointer written on each completed job. For databases that predate it, look once
    // (newest completed job) and store the answer, so later status calls never touch the queue table for this.
    let lastBackupAt = db.kvGet("last_backup_at", null);
    if (lastBackupAt == null && q.completed > 0) {
      const r = db.get("SELECT MAX(completed_at) t FROM queue WHERE status='completed'");
      lastBackupAt = r?.t ? Number(r.t) : null;
      if (lastBackupAt) db.kvSet("last_backup_at", lastBackupAt);
    }
    return {
      lastBackupAt,
      now, configured: Boolean(cfg.archiveChannelId), config: this.publicConfig(), task: this.taskName, gate,
      initializing: Boolean(this.initializing), initializationError: this.initializationError || null,
      archive: { totalVariants: a.present, verified: a.verified, missing: a.missing, duplicates: a.duplicates, lastScanAt: scan.completedAt, scanStatus: scan.status, scanPercent: progress.archiveIndexing.percent, scanError: scan.error, unidentifiable: scan.unidentifiable },
      reconciliation: { checked: cmp.checked, matched: cmp.matched, missingIdentified: cmp.missingFound, remaining: Math.max(0, cmp.total - cmp.checked), percent: progress.comparison.percent, status: cmp.status, queuedTotal: cmp.queued, requeued: cmp.requeued, skipped: cmp.skipped },
      activity: {
        queued: active, transferred: q.completed, verified: q.completed, failed: q.failed, missingFromArchive: q.missing,
        waitingFloodWait: q.waiting_floodwait + (floodActive ? q.pending : 0), waitingWindow: q.waiting_window + (!open && cfg.archiveChannelId ? q.pending : 0),
        needsReconciliation: q.needs_reconciliation, current: this.worker.current, counts: q,
      },
      progress,
      eta: { ...eta, floodUntil: floodActive ? flood.until : null, nextWindowAt: open ? null : now + (msUntilOpen(now, cfg) ?? 0), windowOpen: open },
      snapshots: {
        latest: snaps[0] || null, lastSuccessAt: verified[0]?.verified_at || null, lastVerifiedMessage: verified[0]?.message_id || null,
        recordCount: verified[0]?.archive_count ?? null, retained: verified.length, verification: snaps[0]?.status || "none", history: snaps.slice(0, 10).map((x) => ({ created_at: x.created_at, status: x.status, verified_at: x.verified_at, archive_count: x.archive_count, error: x.error || null })), recovery: db.kvGet("recovery", { status: "idle" }),
      },
      memory: { level: this.memory(), batchSize: this._batch },
      failed: db.failedJobs(20), errors: this.log.recent(15, "error").concat(this.log.recent(15, "warn")).sort((x, y) => y.at - x.at).slice(0, 20),
    };
  }
  activity(limit = 100, level = null) { return this.log.recent(limit, level); }
}

export function httpError(status, message, code) { return Object.assign(new Error(message), { status, code }); }
export { CONFIG_STATE_TAG };
