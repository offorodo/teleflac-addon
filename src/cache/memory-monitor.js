// Memory pressure for the cache manager. The 512 MB of a Render Free service is the whole container (Node heap,
// native memory, SQLite, the Telegram client, buffers), not a JavaScript heap size, so pressure is judged against the
// container's working set, read the same way the indexing-capacity estimator reads it.
import v8 from "node:v8";
import { readContainerMemory } from "../capacity.js";

const RANK = { unmonitored: 0, normal: 0, elevated: 1, pressure: 2, critical: 3 };
const LOWER = { critical: "pressure", pressure: "elevated", elevated: "normal" };

/**
 * Pure transition function with hysteresis. A state is entered as soon as its threshold is crossed, but only left
 * once usage falls below that state's (lower) exit threshold, so a reading that hovers around a threshold does not
 * flip the cache between growing and evicting.
 */
export function nextPressureState(prev, fraction, t) {
  if (!Number.isFinite(fraction)) return "unmonitored";
  if (prev === "unmonitored") prev = "normal";
  const up = fraction >= t.critical ? "critical" : fraction >= t.pressure ? "pressure" : fraction >= t.soft ? "elevated" : "normal";
  if (RANK[up] >= RANK[prev]) return up;
  const exit = { critical: t.criticalExit, pressure: t.pressureExit, elevated: t.softExit };
  let state = prev;
  while (state !== "normal" && RANK[up] < RANK[state] && fraction < exit[state]) state = LOWER[state];
  return state;
}

/** Process-level numbers as Node reports them. All of these are measurements. */
export function processMemory() {
  const m = process.memoryUsage();
  return {
    rssBytes: m.rss, heapUsedBytes: m.heapUsed, heapTotalBytes: m.heapTotal, externalBytes: m.external,
    arrayBuffersBytes: m.arrayBuffers, heapLimitBytes: v8.getHeapStatistics().heap_size_limit,
  };
}

export class MemoryMonitor {
  /**
   * @param readContainer  async () => { workingSetBytes, limitBytes, scope } (injectable for tests)
   * @param limitFallback  () => bytes or null, used when the container limit cannot be read (e.g. RENDER_MEMORY_LIMIT_MB)
   * @param safetyPercent  () => percent of the limit that is never used; shared with the indexing guard
   * @param thresholds     () => the memory section of the cache settings
   */
  constructor({ readContainer = readContainerMemory, limitFallback = () => null, safetyPercent = () => 15, thresholds, now = Date.now } = {}) {
    this.readContainer = readContainer;
    this.limitFallback = limitFallback;
    this.safetyPercent = safetyPercent;
    this.thresholds = thresholds;
    this.now = now;
    this.state = "unmonitored";
    this.since = now();
    this.transitions = 0;
    this.last = null;
    this.listeners = [];
  }
  onChange(fn) { this.listeners.push(fn); }

  async sample() {
    let container = null;
    try { container = await this.readContainer(); } catch { /* fall back to process numbers */ }
    const proc = processMemory();
    const limit = container?.limitBytes || this.limitFallback() || null;
    const used = container?.workingSetBytes ?? proc.rssBytes;
    const usable = limit ? Math.round(limit * (1 - this.safetyPercent() / 100)) : null;
    const fraction = usable ? used / usable : null;
    const prev = this.state;
    const next = nextPressureState(prev, fraction, this.thresholds());
    const snapshot = {
      at: this.now(), ...proc,
      workingSetBytes: used, workingSetScope: container?.scope || "process", limitBytes: limit,
      limitSource: container?.limitBytes ? "container" : limit ? "configured" : null,
      usableBytes: usable, fraction, headroomBytes: usable ? Math.max(0, usable - used) : null, state: next,
    };
    this.last = snapshot;
    if (next !== prev) {
      this.state = next; this.since = this.now(); this.transitions++;
      for (const fn of this.listeners) { try { fn(prev, next, snapshot); } catch { /* observers must not break sampling */ } }
    }
    return snapshot;
  }
}
