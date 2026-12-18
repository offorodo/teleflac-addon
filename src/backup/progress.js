// Progress and ETA. Pure functions over counts, so the dashboard, the API and the tests share one calculation.
// The transfer ETA is not "remaining / speed": it replays the remaining work through the real constraints
// (FloodWait still pending, retries that cost time, verification inside each job, and only the permitted windows).
import { msUntilOpen, msUntilClose } from "./schedule.js";

const pct = (done, total) => (total > 0 ? Math.max(0, Math.min(100, Math.floor((done / total) * 1000) / 10)) : 0);
export function stage(done, total, extra = {}) {
  const d = Math.max(0, Number(done) || 0), t = Math.max(d, Number(total) || 0);
  return { done: d, total: t, remaining: t - d, percent: t === 0 ? 0 : pct(d, t), ...extra };
}

/** Summarise recent job attempts: { secs, bytes, ok }[] -> rate and spread. */
export function throughput(samples) {
  const n = samples.length;
  if (!n) return { n: 0, meanSecs: 0, cv: 0, failRate: 0, bytesPerSec: 0, jobsPerHour: 0 };
  const secs = samples.map((s) => s.secs);
  const mean = secs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(secs.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  const ok = samples.filter((s) => s.ok);
  const okSecs = ok.reduce((a, s) => a + s.secs, 0);
  return {
    n, meanSecs: mean, cv: mean > 0 ? sd / mean : 0, failRate: (n - ok.length) / n,
    bytesPerSec: okSecs > 0 ? ok.reduce((a, s) => a + (s.bytes || 0), 0) / okSecs : 0,
    jobsPerHour: mean > 0 ? 3600 / mean : 0,
  };
}

/**
 * remaining: jobs still to finish. samples: recent attempts. floodUntil: epoch ms Telegram told us to wait until.
 * Returns { etaMs, completeAt, confidence, reasons[], recalculatedAt, ...rate }.
 */
export function estimateTransferEta({ remaining, samples, now, floodUntil = 0, schedule, paused = false, minSamples = 3 }) {
  const out = { recalculatedAt: now, etaMs: null, completeAt: null, confidence: "none", reasons: [] };
  const t = throughput(samples || []);
  Object.assign(out, { transferRateBytesPerSec: Math.round(t.bytesPerSec), jobsPerHour: Math.round(t.jobsPerHour * 10) / 10, sampleCount: t.n });
  out.floodWaitMs = Math.max(0, floodUntil - now);
  out.nextWindowInMs = schedule ? msUntilOpen(now, schedule) : 0;
  if (remaining <= 0) return { ...out, etaMs: 0, completeAt: now, confidence: "high", reasons: ["Nothing left to transfer"] };
  if (t.n < minSamples) return { ...out, reasons: [`Need ${minSamples} completed attempts to measure speed (have ${t.n})`] };

  if (!(t.meanSecs > 0)) return { ...out, reasons: ["No measurable transfer time yet"] };

  // A failed attempt still costs its time, so cost per *successful* job is inflated by the failure rate.
  const perJob = t.meanSecs / Math.max(0.2, 1 - t.failRate);
  let workMs = remaining * perJob * 1000;
  let at = Math.max(now, floodUntil || 0);
  let guard = 0;
  while (workMs > 0 && guard++ < 5000) {
    if (schedule) {
      const wait = msUntilOpen(at, schedule);
      if (wait === null) return { ...out, reasons: ["The backup window never opens"] };
      at += wait;
      const left = msUntilClose(at, schedule);
      if (workMs <= left) { at += workMs; workMs = 0; break; }
      workMs -= left; at += left;
    } else { at += workMs; workMs = 0; }
  }
  if (workMs > 0) return { ...out, reasons: ["Estimate is longer than the planning horizon"] };

  let confidence = t.n < 10 ? "low" : t.cv > 0.75 ? "low" : t.cv > 0.4 ? "medium" : "high";
  if (t.n < 10) out.reasons.push("Few samples so far");
  if (t.cv > 0.4) out.reasons.push("Transfer times vary a lot");
  if (t.failRate > 0.1) { out.reasons.push(`${Math.round(t.failRate * 100)}% of recent attempts failed`); if (confidence === "high") confidence = "medium"; }
  if (floodUntil > now) { out.reasons.push("A Telegram FloodWait is in effect"); if (confidence === "high") confidence = "medium"; }
  if (paused) { out.reasons.push("Backups are paused; the estimate assumes they resume now"); confidence = "low"; }
  const remainingWindows = schedule && out.nextWindowInMs > 0 ? "Waiting for the next backup window" : null;
  if (remainingWindows) out.reasons.push(remainingWindows);
  return { ...out, etaMs: at - now, completeAt: at, confidence };
}

export function formatDuration(ms) {
  if (ms == null) return "unknown";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  if (h < 48) return `${h} h ${r} min`;
  return `${Math.round(h / 24)} days`;
}
