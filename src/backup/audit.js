// Periodic archive audit: confirm every recorded backup message still exists. Messages someone deleted by hand are
// marked missing, and (optionally) their variants go back in the queue if the source is still there.
import { describe } from "./logger.js";
import { classify } from "./errors.js";
const tick = () => new Promise((r) => setImmediate(r));
export const AUDIT_KEY = "audit";
const FRESH = { status: "idle", cursor: 0, checked: 0, total: 0, missingFound: 0, startedAt: null, updatedAt: null, completedAt: null, error: null };
export const auditState = (db) => ({ ...FRESH, ...(db.kvGet(AUDIT_KEY, {}) || {}) });

/** ctx: { db, transport, log, channelId, batchSize(), shouldStop() } */
export async function runAudit(ctx) {
  const { db, transport, log, channelId } = ctx;
  const now = ctx.now || (() => Date.now()); // the service clock, so state timestamps and scheduling agree
  let st = auditState(db);
  if (st.status !== "running" && st.status !== "paused") st = { ...FRESH, startedAt: now(), total: db.archiveCounts().present, cursor: 0 };
  st.status = "running"; st.error = null;
  const save = (p = {}) => { st = { ...st, ...p, updatedAt: now() }; db.kvSet(AUDIT_KEY, st); };
  save();
  log.info("audit_started", { records: st.total });
  try {
    for (;;) {
      if (ctx.shouldStop?.()) { save({ status: "paused" }); return auditState(db); }
      const raw = db.pageArchive(st.cursor, Math.min(100, ctx.batchSize()), "present"); // Telegram reads at most 100 ids at once
      if (!raw.length) break;
      const rows = raw.filter((r) => String(r.channel_id) === String(channelId));
      const found = rows.length ? await transport.getMessages(channelId, rows.map((r) => r.message_id)) : new Map();
      let missing = 0; const okIds = [];
      db.tx(() => {
        for (const r of rows) {
          const m = found.get(r.message_id);
          if (m && Number(m.record?.size) === Number(r.size)) { okIds.push(r.id); continue; }
          db.markArchiveMissing(r.id); db.markJobMissing(r.variant_key, channelId); missing++;
          log.warn("archive_message_missing", { record: describe(r), message: r.message_id, message_hint: "deleted or replaced in the archive channel" });
        }
        db.touchArchive(okIds);
      });
      save({ cursor: raw[raw.length - 1].id, checked: st.checked + rows.length, missingFound: st.missingFound + missing });
      await tick();
    }
    save({ status: "complete", completedAt: now() });
    log.info("audit_completed", { checked: st.checked, missing: st.missingFound });
  } catch (e) { const flood = classify(e).kind === "flood"; save({ status: flood ? "paused" : "failed", error: e.message }); log[flood ? "warn" : "error"](flood ? "audit_floodwait" : "audit_failed", { error: e.message }); throw e; }
  return auditState(db);
}
