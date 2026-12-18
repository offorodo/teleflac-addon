// Initial archive scan. Newest to oldest in small batches; every batch is written to the database and checkpointed,
// so a restart resumes where it stopped. The scan only counts as complete after it has been verified.
import { identityOf, parseCaption } from "./identity.js";
import { describe } from "./logger.js";
import { classify } from "./errors.js";

const tick = () => new Promise((r) => setImmediate(r));
export const SCAN_KEY = "scan";
const FRESH = { status: "idle", channelId: null, topId: 0, offsetId: 0, seen: 0, indexed: 0, newRecords: 0, duplicates: 0, unidentifiable: 0,
  gen: 0, totalEstimate: null, startedAt: null, updatedAt: null, completedAt: null, verified: false, error: null, markedMissing: 0 };

export const scanState = (db) => ({ ...FRESH, ...(db.kvGet(SCAN_KEY, {}) || {}) });

/** ctx: { db, transport, log, channelId, batchSize(), shouldStop(), resume } */
export async function runArchiveScan(ctx) {
  const { db, transport, log, channelId } = ctx;
  const now = ctx.now || (() => Date.now()); // the service clock, so state timestamps and scheduling agree
  let st = scanState(db);
  const resumable = ctx.resume !== false && ["running", "paused", "failed"].includes(st.status) && st.channelId === String(channelId) && st.offsetId > 0;
  if (!resumable) {
    st = { ...FRESH, status: "running", channelId: String(channelId), startedAt: now(), gen: db.nextScanGen() };
    st.topId = await transport.topMessageId(channelId);
    st.totalEstimate = (await transport.countAudio?.(channelId)) ?? null;
    log.info("archive_scan_started", { channel: channelId, totalEstimate: st.totalEstimate ?? "unknown", topMessage: st.topId });
  } else {
    st.status = "running"; st.error = null;
    log.info("archive_scan_resumed", { channel: channelId, fromMessage: st.offsetId, seen: st.seen });
  }
  const save = (patch = {}) => { st = { ...st, ...patch, updatedAt: now() }; db.kvSet(SCAN_KEY, st); };
  save();

  try {
    for (;;) {
      if (ctx.shouldStop?.()) { save({ status: "paused" }); log.info("archive_scan_paused", { seen: st.seen }); return scanState(db); }
      const batch = await transport.fetchBatch(channelId, { offsetId: st.offsetId, limit: ctx.batchSize() });
      let newRecords = 0, duplicates = 0, unidentifiable = 0, indexed = 0;
      db.tx(() => {
        for (const m of batch.messages) {
          const id = identityOf(m.record);
          if (!id) { unidentifiable++; log.warn("archive_record_unidentifiable", { message: m.messageId, record: describe(m.record), reason: "no file size" }); continue; }
          const res = db.upsertArchive({
            channel_id: channelId, message_id: m.messageId, variant_key: id.variantKey, match_key: id.matchKey, format: id.format, size: id.size,
            duration: id.duration, title: m.record.title, artist: m.record.artist, file_name: m.record.fileName, mime: m.record.mime, doc_id: m.docId,
            quality: id.quality, verification: "verified", backed_up_at: null,
          });
          indexed++;
          if (res.inserted) newRecords++;
          if (res.duplicate) { duplicates++; log.warn("archive_duplicate_variant", { message: m.messageId, record: describe({ ...m.record, format: id.format }) }); }
          void parseCaption; // identity tags are informational here: the variant key is recomputed from the file itself
        }
      });
      save({ offsetId: batch.done ? st.offsetId : batch.nextOffsetId, seen: st.seen + batch.scanned, indexed: st.indexed + indexed,
        newRecords: st.newRecords + newRecords, duplicates: st.duplicates + duplicates, unidentifiable: st.unidentifiable + unidentifiable });
      if (batch.done) break;
      await tick();
    }

    // ---- verification: nothing is "complete" until these pass ----
    const distinct = db.get("SELECT count(*) n FROM archive_records WHERE channel_id=? AND status='present' AND scan_gen >= ?", String(channelId), st.gen).n;
    if (Number(distinct) < st.indexed) throw new Error(`verification failed: ${st.indexed} messages indexed but only ${distinct} rows are stored`);
    // Sample only rows this scan actually saw: rows from older scans that were deleted since are handled just below.
    const sample = db.all("SELECT id, message_id FROM archive_records WHERE channel_id=? AND status='present' AND scan_gen >= ? ORDER BY random() LIMIT 20", String(channelId), st.gen);
    if (sample.length) {
      const found = await transport.getMessages(channelId, sample.map((r) => r.message_id));
      const gone = sample.filter((r) => !found.get(r.message_id));
      if (gone.length) throw new Error(`verification failed: ${gone.length} sampled records could not be read back from the archive`);
    }
    // Rows from an earlier scan that this full pass did not see were deleted from the archive.
    const missing = db.run("UPDATE archive_records SET status='missing', verification='failed', last_reconciled_at=? WHERE channel_id=? AND status='present' AND scan_gen < ?",
      now(), String(channelId), st.gen);
    const markedMissing = Number(missing.changes);
    for (const r of db.all("SELECT variant_key FROM archive_records WHERE channel_id=? AND status='missing'", String(channelId))) db.markJobMissing(r.variant_key, channelId);
    if (markedMissing) log.warn("archive_records_missing", { count: markedMissing, reason: "no longer in the archive channel" });
    save({ status: "complete", verified: true, completedAt: now(), markedMissing });
    db.kvPatch("compare", { status: "needed" });
    log.info("archive_scan_completed", { channel: channelId, seen: st.seen, indexed: st.indexed, newRecords: st.newRecords, duplicates: st.duplicates, missing: markedMissing });
  } catch (e) {
    const flood = classify(e).kind === "flood"; // a FloodWait pauses the scan; it resumes from its checkpoint when Telegram allows
    save({ status: flood ? "paused" : "failed", error: e.message });
    log[flood ? "warn" : "error"](flood ? "archive_scan_floodwait" : "archive_scan_failed", { channel: channelId, error: e.message });
    throw e;
  }
  return scanState(db);
}
