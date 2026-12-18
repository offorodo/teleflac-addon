// Main index vs backup index. The main index is paged by keyset (rowid), the backup index is probed with one indexed
// query per page: neither index is ever held in memory. Only variants absent from the archive are queued.
import { identityOf } from "./identity.js";
import { describe } from "./logger.js";

const tick = () => new Promise((r) => setImmediate(r));
export const COMPARE_KEY = "compare";
const FRESH = { status: "idle", epoch: null, cursor: 0, checked: 0, matched: 0, missingFound: 0, queued: 0, requeued: 0, alreadyQueued: 0, skipped: 0,
  total: 0, startedAt: null, updatedAt: null, completedAt: null, error: null };
export const compareState = (db) => ({ ...FRESH, ...(db.kvGet(COMPARE_KEY, {}) || {}) });

/** One page of main-index records after `cursor`: [{ cursor, value }]. Works for the SQLite store and the in-memory fallback. */
export function pageMain(store, cursor, limit) {
  const recs = store.records;
  if (typeof recs.pageAfter === "function") return recs.pageAfter(cursor, limit);
  const out = []; let i = 0;
  for (const v of recs.values()) { i++; if (i <= cursor) continue; out.push({ cursor: i, value: v }); if (out.length >= limit) break; }
  return out;
}
export const mainEpoch = (store) => store.records.epoch || "memory";

/** ctx: { db, store, log, destChannel, excludePeers:Set, batchSize(), shouldStop(), requeueMissing, force } */
export async function runComparison(ctx) {
  const { db, store, log, destChannel } = ctx;
  const now = ctx.now || (() => Date.now()); // the service clock, so state timestamps and scheduling agree
  let st = compareState(db);
  const epoch = mainEpoch(store);
  if (ctx.force || st.epoch !== epoch || st.status === "needed") {
    st = { ...FRESH, epoch, status: "running", startedAt: now() };
    log.info("comparison_started", { mainRecords: store.records.size, mode: "full pass" });
  } else {
    st = { ...st, status: "running", error: null };
  }
  const save = (patch = {}) => { st = { ...st, ...patch, updatedAt: now() }; db.kvSet(COMPARE_KEY, st); };
  save({ total: Math.max(st.total, store.records.size) });
  try {
    for (;;) {
      if (ctx.shouldStop?.()) { save({ status: "paused" }); return compareState(db); }
      const page = pageMain(store, st.cursor, ctx.batchSize());
      if (!page.length) break;
      const items = [];
      let skipped = 0;
      for (const { value: rec } of page) {
        if (ctx.excludePeers?.has(String(rec.peerId))) { skipped++; continue; }
        const id = identityOf(rec);
        if (!id) { skipped++; log.warn("comparison_record_skipped", { record: describe(rec), reason: "no file size; cannot be matched safely" }); continue; }
        items.push({ rec, id, matchKey: id.matchKey, duration: id.duration });
      }
      const hit = db.matchedIndexes(items);
      const statuses = db.jobStatuses(items.map((i) => i.id.variantKey), destChannel);
      let queued = 0, requeued = 0, already = 0, missing = 0;
      db.tx(() => {
        items.forEach((it, idx) => {
          if (hit.has(idx)) return;
          missing++;
          const job = statuses.get(it.id.variantKey);
          if (job) {
            if ((job.status === "completed" || job.status === "missing") && ctx.requeueMissing) { db.requeueJob(job.job_id); requeued++; log.info("backup_requeued", { record: describe({ ...it.rec, format: it.id.format }), reason: "archive copy is gone" }); }
            else already++;
            return;
          }
          const added = db.enqueue({ variant_key: it.id.variantKey, dest_channel: destChannel, match_key: it.id.matchKey, format: it.id.format, size: it.id.size,
            duration: it.id.duration, title: it.rec.title, artist: it.rec.artist, file_name: it.rec.fileName, quality: it.id.quality,
            source_id: it.rec.id, source_peer: it.rec.peerId, source_msg_id: it.rec.msgId });
          if (added) { queued++; log.info("backup_queued", { record: describe({ ...it.rec, format: it.id.format }) }); } else already++;
        });
      });
      save({ cursor: page[page.length - 1].cursor, checked: st.checked + page.length, matched: st.matched + (items.length - missing), missingFound: st.missingFound + missing,
        queued: st.queued + queued, requeued: st.requeued + requeued, alreadyQueued: st.alreadyQueued + already, skipped: st.skipped + skipped, total: Math.max(st.total, store.records.size) });
      await tick();
    }
    save({ status: "complete", completedAt: now(), total: Math.max(st.checked, store.records.size) });
    log.info("comparison_completed", { checked: st.checked, matched: st.matched, missing: st.missingFound, queued: st.queued, requeued: st.requeued });
  } catch (e) {
    save({ status: "failed", error: e.message });
    log.error("comparison_failed", { error: e.message });
    throw e;
  }
  return compareState(db);
}
