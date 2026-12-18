import test from "node:test";
import assert from "node:assert/strict";
import { identityOf, formatOf, qualityOf, captionFor, parseCaption, sameDuration } from "../src/backup/identity.js";
import { inWindow, msUntilOpen, msUntilClose, localDate, validateSchedule } from "../src/backup/schedule.js";
import { estimateTransferEta, stage, throughput } from "../src/backup/progress.js";
import { BackupLog, describe } from "../src/backup/logger.js";
import { classify, FloodWait, BackupError } from "../src/backup/errors.js";
import { mainRec, T0, OUTSIDE } from "./helpers/backup-fakes.mjs";

const NPT = { timezone: "Asia/Kathmandu", windowStart: "00:00", windowEnd: "06:00" };

test("identity: one song in FLAC and MP3 is two variants; title/artist alone never decides", () => {
  const flac = identityOf(mainRec(1, { title: "Same", fmt: "flac", size: 30_000_000 }));
  const mp3 = identityOf(mainRec(1, { title: "Same", fmt: "mp3", size: 9_000_000 }));
  assert.notEqual(flac.variantKey, mp3.variantKey);
  assert.notEqual(flac.matchKey, mp3.matchKey);
  assert.equal(flac.quality, "lossless");
  assert.match(mp3.quality, /kbps/);
  // same title and artist, same format, different size => different variant (a different encode)
  assert.notEqual(identityOf(mainRec(2, { title: "X", size: 1000 })).variantKey, identityOf(mainRec(3, { title: "X", size: 1001 })).variantKey);
});

test("identity: incomplete metadata still gives a usable key; no size means no identity", () => {
  const noMeta = identityOf({ title: "", artist: "", duration: 0, fileName: "Track 01.flac", mime: "", size: 12345 });
  assert.ok(noMeta.variantKey.startsWith("v1:"));
  assert.equal(noMeta.format, "flac");
  assert.equal(identityOf({ title: "A", fileName: "a.flac", size: 0 }), null);
  assert.equal(formatOf({ fileName: "noext", mime: "audio/mpeg" }), "mp3");
  assert.equal(formatOf({ fileName: "noext", mime: "application/x" }), "other");
  assert.equal(qualityOf({ size: 0, duration: 0 }, "mp3"), "unknown");
});

test("identity: the same file seen in the archive (re-sent, renamed caption) matches by format, size and duration", () => {
  const a = identityOf(mainRec(5));
  const b = identityOf({ ...mainRec(5), fileName: "renamed.flac" });
  assert.equal(a.matchKey, b.matchKey);
  assert.ok(sameDuration(200, 201));
  assert.ok(!sameDuration(200, 230));
  assert.ok(sameDuration(0, 230), "unknown duration does not block a match");
});

test("caption tags round-trip and reject lookalikes", () => {
  const k = identityOf(mainRec(9)).variantKey;
  assert.equal(parseCaption(captionFor(k)), k);
  assert.equal(parseCaption("hello"), null);
  assert.equal(parseCaption("tfbk1 v1:nothex"), null);
});

test("schedule: Nepal window 00:00-06:00 is evaluated in UTC+05:45, not a fixed UTC hour", () => {
  assert.ok(inWindow(T0, NPT), "19:00Z is 00:45 in Kathmandu");
  assert.ok(!inWindow(OUTSIDE, NPT), "10:00Z is 15:45 in Kathmandu");
  assert.equal(localDate(T0, "Asia/Kathmandu"), "2026-12-19");
  assert.ok(inWindow(Date.UTC(2026, 11, 19, 0, 14, 0), NPT), "00:14Z is 05:59 in Kathmandu: last minute of the window");
  assert.ok(!inWindow(Date.UTC(2026, 11, 19, 0, 15, 0), NPT), "00:15Z is 06:00 in Kathmandu: the window has closed");
});

test("schedule: windows crossing midnight, always-open, and time-to-open", () => {
  const night = { timezone: "UTC", windowStart: "22:00", windowEnd: "04:00" };
  assert.ok(inWindow(Date.UTC(2026, 0, 1, 23, 0), night));
  assert.ok(inWindow(Date.UTC(2026, 0, 1, 3, 59), night));
  assert.ok(!inWindow(Date.UTC(2026, 0, 1, 4, 0), night));
  assert.equal(msUntilOpen(Date.UTC(2026, 0, 1, 21, 0), night), 3600_000);
  assert.equal(msUntilClose(Date.UTC(2026, 0, 1, 3, 0), night), 3600_000);
  assert.ok(inWindow(Date.UTC(2026, 0, 1, 12, 0), { timezone: "UTC", windowStart: "00:00", windowEnd: "00:00" }));
  assert.equal(validateSchedule({ timezone: "Mars/Base", windowStart: "00:00", windowEnd: "06:00" }), "Unknown timezone");
  assert.equal(validateSchedule({ ...NPT, windowStart: "25:00" }), "Times must look like 00:00");
});

test("ETA: needs measured samples, and is not remaining / speed alone", () => {
  const s = (secs, ok = true) => ({ secs, bytes: 30e6, ok });
  const none = estimateTransferEta({ remaining: 100, samples: [s(10)], now: T0, schedule: NPT });
  assert.equal(none.etaMs, null);
  assert.equal(none.confidence, "none");

  // 6h window, 10s/file => 2,160 files per window. 5,000 files need three windows.
  const samples = Array.from({ length: 20 }, () => s(10));
  const eta = estimateTransferEta({ remaining: 5000, samples, now: T0, schedule: NPT });
  assert.equal(eta.confidence, "high");
  assert.ok(eta.etaMs > 2 * 24 * 3600_000, "spans multiple daily windows, so far longer than 5000*10s=14h");
  const naive = 5000 * 10_000;
  assert.ok(eta.etaMs > naive * 2);
  assert.equal(eta.completeAt, T0 + eta.etaMs);
  assert.equal(eta.recalculatedAt, T0);
});

test("ETA: outside the window the first work waits for the next open; FloodWait delays the start; failures raise the cost", () => {
  const samples = Array.from({ length: 12 }, () => ({ secs: 10, bytes: 1e6, ok: true }));
  const closed = estimateTransferEta({ remaining: 10, samples, now: OUTSIDE, schedule: NPT });
  const open = estimateTransferEta({ remaining: 10, samples, now: T0, schedule: NPT });
  assert.ok(closed.etaMs > open.etaMs + 8 * 3600_000);
  assert.ok(closed.reasons.some((r) => /next backup window/.test(r)));

  const flood = estimateTransferEta({ remaining: 10, samples, now: T0, schedule: NPT, floodUntil: T0 + 3600_000 });
  assert.equal(flood.etaMs, open.etaMs + 3600_000);
  assert.equal(flood.floodWaitMs, 3600_000);
  assert.equal(flood.confidence, "medium");

  const flaky = samples.map((x, i) => ({ ...x, ok: i % 2 === 0 }));
  const slow = estimateTransferEta({ remaining: 10, samples: flaky, now: T0, schedule: NPT });
  assert.ok(slow.etaMs > open.etaMs * 1.5);
  assert.notEqual(slow.confidence, "high");
});

test("ETA: variable timings lower confidence; nothing remaining is complete now", () => {
  const wild = [1, 40, 2, 60, 3, 55, 1, 70, 2, 45, 3, 50].map((secs) => ({ secs, bytes: 1, ok: true }));
  assert.equal(estimateTransferEta({ remaining: 10, samples: wild, now: T0, schedule: NPT }).confidence, "low");
  const done = estimateTransferEta({ remaining: 0, samples: [], now: T0, schedule: NPT });
  assert.equal(done.etaMs, 0);
  assert.equal(done.confidence, "high");
  assert.equal(throughput([]).n, 0);
});

test("progress stages never exceed 100% or go negative, and handle zero totals", () => {
  assert.deepEqual(stage(0, 0), { done: 0, total: 0, remaining: 0, percent: 0 });
  assert.equal(stage(150, 100).percent, 100);
  assert.equal(stage(1, 3).percent, 33.3);
  assert.equal(stage(-5, 10).done, 0);
});

test("logs identify the record but never leak secrets", () => {
  const log = new BackupLog({ print: false });
  const session = "1" + "A".repeat(220);
  log.info("x", { api_hash: "abcdef", TG_SESSION: session, note: `value ${session}`, record: describe({ title: "T", artist: "A", format: "flac", size: 2097152 }) });
  const e = log.recent(1)[0];
  assert.equal(e.api_hash, "[redacted]");
  assert.equal(e.TG_SESSION, "[redacted]");
  assert.ok(!JSON.stringify(e).includes("AAAAAAAAAA"));
  assert.equal(e.record, "T — A (flac, 2.0 MB)");
});

test("error classification: FloodWait seconds are taken exactly; channel and permanent errors are distinguished", () => {
  assert.deepEqual(classify(new FloodWait(1234)), { kind: "flood", seconds: 1234 });
  assert.deepEqual(classify(Object.assign(new Error("A wait of 777 seconds is required (FLOOD_WAIT)"), { seconds: 777, errorMessage: "FLOOD" })), { kind: "flood", seconds: 777 });
  assert.deepEqual(classify(new Error("FLOOD_WAIT_90")), { kind: "flood", seconds: 90 });
  assert.equal(classify(new Error("CHAT_WRITE_FORBIDDEN")).kind, "channel");
  assert.equal(classify(new Error("MESSAGE_ID_INVALID")).kind, "permanent");
  assert.equal(classify(new BackupError("protected_content", "x", "permanent")).kind, "permanent");
  assert.equal(classify(new Error("socket hang up")).kind, "transient");
});
