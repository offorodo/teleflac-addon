// The transfer worker: one job at a time, every step written to the database before and after the Telegram call,
// so a crash at any point leaves a state that can be reconciled against the archive instead of re-uploaded.
import { classify } from "./errors.js";
import { captionFor, parseCaption, sameDuration, identityOf } from "./identity.js";
import { describe } from "./logger.js";
import { inWindow, msUntilOpen } from "./schedule.js";

export const FLOOD_KEY = "flood";
export const SAMPLES_KEY = "samples";
const MAX_SAMPLES = 100;
const LEASE_MS = 10 * 60_000;

export class BackupWorker {
  /** deps: { db, transport, log, config(): cfg, now(), isBusy(), memoryLevel(), maxAttempts } */
  constructor(deps) {
    Object.assign(this, { now: () => Date.now(), isBusy: () => false, memoryLevel: () => "ok", maxAttempts: 5 }, Object.fromEntries(Object.entries(deps).filter(([, v]) => v !== undefined)));
    this.current = null; // { jobId, title, startedAt } for the dashboard
  }

  floodUntil() { return Number(this.db.kvGet(FLOOD_KEY, {})?.until || 0); }
  samples() { return this.db.kvGet(SAMPLES_KEY, []) || []; }
  _sample(s) { const a = [...this.samples(), s].slice(-MAX_SAMPLES); this.db.kvSet(SAMPLES_KEY, a); }
  blocked() { return this.db.kvGet("blocked", null); }
  clearBlocked() { this.db.kvSet("blocked", null); }

  /** Why nothing can run right now, or null if a job may start. */
  gate() {
    const cfg = this.config(), now = this.now();
    if (!cfg.archiveChannelId) return { state: "not_configured" };
    if (cfg.paused) return { state: "paused" };
    const scan = this.db.kvGet("scan", {});
    if (scan?.status !== "complete") return { state: "awaiting_scan" };
    const b = this.blocked();
    if (b) return { state: "blocked", reason: b.reason };
    const until = this.floodUntil();
    if (until > now) return { state: "floodwait", until, waitMs: until - now };
    if (!inWindow(now, cfg)) return { state: "waiting_window", opensInMs: msUntilOpen(now, cfg) };
    if (this.memoryLevel() === "critical") return { state: "memory_pause" };
    if (this.isBusy()) return { state: "yielding_to_playback" };
    return null;
  }

  /** Run at most one job. Returns { state, ... } describing what happened or why nothing ran. */
  async step() {
    const gate = this.gate();
    if (gate) return gate;
    const job = this.db.nextJob(this.now());
    if (!job) return { state: "idle" };
    return { state: "worked", ...(await this.process(job)) };
  }

  _item(job) { return { matchKey: job.match_key, duration: job.duration }; }

  async process(job) {
    const cfg = this.config(), dest = cfg.archiveChannelId, started = this.now();
    const label = describe(job);
    const attempts = job.attempts + 1;
    this.current = { jobId: job.job_id, title: job.title, artist: job.artist, startedAt: started, stage: "checking" };
    this.db.updateJob(job.job_id, { status: "processing", attempts, lease_until: started + LEASE_MS });
    let checkpoint = job.checkpoint ? JSON.parse(job.checkpoint) : {};
    try {
      // 1. Already in the archive (added by a scan, another run, or a crash we never recorded)? Then never upload again.
      if (this.db.matchedIndexes([this._item(job)]).size) {
        return this._complete(job, null, "already in the backup index", started);
      }
      const recoverable = job.status === "needs_reconciliation" || checkpoint.preSendMaxId !== undefined;
      if (recoverable) {
        this.log.info("recovery_checking_archive", { record: label, reason: job.status === "needs_reconciliation" ? "interrupted transfer" : "earlier attempt" });
        const found = await this._locateExisting(job, checkpoint, dest);
        if (found) return this._complete(job, found, "found in the archive during recovery; no second upload", started);
      }

      // 2. Source still there, and copyable?
      const src = await this.transport.getSource({ peer: job.source_peer, msgId: job.source_msg_id });
      if (!src?.exists) return this._fail(job, "permanent:source_missing", "the source message no longer exists", started, true);
      if (src.protected) return this._fail(job, "permanent:protected_content", "the source channel restricts copying", started, true);

      // 3. Remember where the archive ends BEFORE sending, so a crash during or after the send can be reconciled.
      checkpoint = { ...checkpoint, preSendMaxId: await this.transport.topMessageId(dest), startedAt: started, sourceDocId: src.docId ?? null };
      this.db.updateJob(job.job_id, { checkpoint });
      this.current.stage = "transferring";
      this.log.info("transfer_started", { record: label });
      const sent = await this.transport.copyAudio({ peer: job.source_peer, msgId: job.source_msg_id }, dest, captionFor(job.variant_key));

      // 4. Record that Telegram accepted it, then verify it independently.
      checkpoint.sentMessageId = sent.messageId;
      this.db.updateJob(job.job_id, { status: "verifying", checkpoint });
      this.current.stage = "verifying";
      const verified = await this._verify(job, sent.messageId, dest, src.docId);
      if (!verified) {
        await this.transport.deleteMessages(dest, [sent.messageId]).catch(() => {});
        delete checkpoint.sentMessageId;
        this.db.updateJob(job.job_id, { checkpoint });
        throw new Error("verification failed: the archived copy did not match the source");
      }
      return this._complete(job, verified, "transferred and verified", started, src.docId);
    } catch (e) {
      return this._handleError(job, e, started, attempts);
    } finally { this.current = null; }
  }

  async _verify(job, messageId, dest, srcDocId) {
    const got = (await this.transport.getMessages(dest, [messageId])).get(messageId);
    if (!got) return null;
    if (Number(got.record?.size) !== Number(job.size)) return null;
    if (srcDocId && got.docId && String(srcDocId) !== String(got.docId)) return null;
    return got;
  }

  /** The archive may already hold this file: look by identity tag, by messages posted since the checkpoint, and by the recorded message id. */
  async _locateExisting(job, checkpoint, dest) {
    const fits = (m) => parseCaption(m.caption) === job.variant_key
      || (identityOf(m.record)?.matchKey === job.match_key && sameDuration(Math.round(Number(m.record?.duration) || 0), job.duration));
    if (checkpoint.sentMessageId) {
      const m = (await this.transport.getMessages(dest, [checkpoint.sentMessageId])).get(checkpoint.sentMessageId);
      if (m && fits(m)) return m;
    }
    for (const m of await this.transport.findByTag(dest, captionFor(job.variant_key))) if (parseCaption(m.caption) === job.variant_key) return m;
    if (checkpoint.preSendMaxId !== undefined) {
      for (const m of await this.transport.findAfter(dest, checkpoint.preSendMaxId, 200)) if (fits(m)) return m;
    }
    return null;
  }

  _complete(job, msg, how, started, srcDocId) {
    const cfg = this.config(), now = this.now();
    let archiveId = null;
    this.db.tx(() => {
      if (msg) {
        const idn = identityOf(msg.record) || { variantKey: job.variant_key, matchKey: job.match_key, format: job.format, size: job.size, duration: job.duration, quality: job.quality };
        archiveId = this.db.upsertArchive({
          channel_id: cfg.archiveChannelId, message_id: msg.messageId, variant_key: job.variant_key, match_key: idn.matchKey, format: idn.format, size: idn.size,
          duration: idn.duration, title: msg.record?.title ?? job.title, artist: msg.record?.artist ?? job.artist, file_name: msg.record?.fileName ?? job.file_name,
          mime: msg.record?.mime, doc_id: msg.docId ?? srcDocId, quality: idn.quality, source_peer: job.source_peer, source_msg_id: job.source_msg_id,
          source_id: job.source_id, verification: "verified", backed_up_at: now,
        }).id;
      }
      this.db.updateJob(job.job_id, { status: "completed", verification: "verified", completed_at: now, last_error: null, next_retry_at: null, lease_until: null, archive_record_id: archiveId });
      this.db.kvSet("last_backup_at", now); // cheap pointer so the dashboard never scans the queue for "last successful backup"
    });
    this._sample({ secs: (this.now() - started) / 1000, bytes: job.size, ok: true, at: now });
    this.log.info("backup_verified", { record: describe(job), how });
    return { outcome: "completed", jobId: job.job_id, how };
  }

  _fail(job, code, why, started, permanent = false) {
    this.db.updateJob(job.job_id, { status: "failed", last_error: code + ": " + why, lease_until: null });
    this._sample({ secs: (this.now() - started) / 1000, bytes: 0, ok: false, at: this.now() });
    this.log.error("backup_failed", { record: describe(job), reason: why, permanent });
    return { outcome: "failed", jobId: job.job_id, error: code };
  }

  _handleError(job, e, started, attempts) {
    const c = classify(e), now = this.now();
    if (c.kind === "flood") {
      const until = now + c.seconds * 1000; // exactly what Telegram asked for
      this.db.kvSet(FLOOD_KEY, { until, seconds: c.seconds, since: now });
      this.db.updateJob(job.job_id, { status: "waiting_floodwait", next_retry_at: until, attempts: attempts - 1, lease_until: null, last_error: `FloodWait ${c.seconds}s` });
      this.log.warn("floodwait", { record: describe(job), seconds: c.seconds, resumeAt: new Date(until).toISOString(), message: "Backup paused; queue and checkpoint kept" });
      return { outcome: "floodwait", jobId: job.job_id, seconds: c.seconds, until };
    }
    if (c.kind === "permanent") return this._fail(job, `permanent:${c.code}`, e.message, started, true);
    if (c.kind === "channel") {
      this.db.kvSet("blocked", { reason: `${c.code}: ${e.message}`, at: now });
      this.db.updateJob(job.job_id, { status: "pending", attempts: attempts - 1, lease_until: null, last_error: `${c.code}` });
      this.log.error("backup_blocked", { code: c.code, message: "Check the archive channel and the account's permission to post there" });
      return { outcome: "blocked", jobId: job.job_id, code: c.code };
    }
    this._sample({ secs: (now - started) / 1000, bytes: 0, ok: false, at: now });
    if (attempts >= this.maxAttempts) return this._fail(job, "failed", e.message, started);
    const delay = Math.min(3600, 30 * 2 ** (attempts - 1)) * 1000;
    // The send may have gone through before the error: reconcile against the archive on the next attempt.
    const hasCheckpoint = Boolean(this.db.job(job.job_id)?.checkpoint);
    this.db.updateJob(job.job_id, { status: hasCheckpoint ? "needs_reconciliation" : "pending", next_retry_at: now + delay, lease_until: null, last_error: e.message });
    this.log.warn("backup_retry_scheduled", { record: describe(job), attempt: attempts, retryInSeconds: delay / 1000, error: e.message });
    return { outcome: "retry", jobId: job.job_id, retryAt: now + delay };
  }
}
