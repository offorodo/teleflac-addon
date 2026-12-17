// Indexing capacity estimator.
//
// Nothing here is a hardcoded per-song cost. The cost is measured: the process records (indexed songs, memory in
// use) pairs as the library grows and fits a straight line through them, so the slope is the observed bytes of RAM
// per additional song, including whatever the process really keeps for it (SQLite pages, maps, caches, GC slack).
//
//   limit       memory.max of the container (cgroup), falling back to the Render API's reported limit, then env.
//   in use      the cgroup "working set": memory.current minus inactive file cache, which the kernel reclaims
//               on demand and which is what out-of-memory kills are judged against.
//   safety      a configurable percentage of the limit that indexing may never use.
//   transient   peak RSS seen so far minus current RSS: the headroom indexing/snapshot work has actually needed.
import { readFile } from "node:fs/promises";

async function readNumber(path) {
  try { const t = (await readFile(path, "utf8")).trim(); return t === "max" ? null : Number(t); } catch { return null; }
}

export async function readContainerMemory() {
  const [current, max, stat] = await Promise.all([
    readNumber("/sys/fs/cgroup/memory.current"),
    readNumber("/sys/fs/cgroup/memory.max"),
    readFile("/sys/fs/cgroup/memory.stat", "utf8").catch(() => ""),
  ]);
  const inactiveFile = Number(/^inactive_file (\d+)/m.exec(stat)?.[1] ?? 0);
  const rss = process.memoryUsage().rss;
  const peakRss = (process.resourceUsage?.().maxRSS || 0) * 1024;
  return {
    workingSetBytes: current != null ? Math.max(0, current - inactiveFile) : rss,
    limitBytes: max && max > 0 && max < 2 ** 60 ? max : null,
    scope: current != null ? "container" : "process",
    rssBytes: rss,
    peakRssBytes: Math.max(peakRss, rss),
  };
}

/** Least-squares slope of memory against songs. Returns null unless the samples are usable. */
export function fitBytesPerSong(samples, { minSpan = 200 } = {}) {
  if (samples.length < 2) return null;
  const xs = samples.map((s) => s.songs);
  const span = Math.max(...xs) - Math.min(...xs);
  if (span < minSpan) return null;
  const n = samples.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = samples.reduce((a, s) => a + s.mem, 0) / n;
  let sxx = 0, sxy = 0;
  for (const s of samples) { sxx += (s.songs - mx) ** 2; sxy += (s.songs - mx) * (s.mem - my); }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  return slope > 0 ? { bytesPerSong: slope, samples: n, span } : null;
}

export class CapacityEstimator {
  /**
   * @param readMemory  async () => memory reading (injectable for tests)
   * @param songCount   () => number of indexed songs
   */
  constructor({ readMemory = readContainerMemory, songCount, envLimitBytes = null, safetyPercent = 15, maxSamples = 48, minSampleGapMs = 30_000, now = Date.now } = {}) {
    this.readMemory = readMemory;
    this.songCount = songCount;
    this.envLimitBytes = envLimitBytes;
    this.safetyPercent = safetyPercent;
    this.maxSamples = maxSamples;
    this.minSampleGapMs = minSampleGapMs;
    this.now = now;
    this.samples = []; // { at, songs, mem }; bounded ring
    this.baseline = null; // first reading of this process, usually taken before the index is loaded
  }

  setSafetyPercent(p) {
    const v = Number(p);
    if (!Number.isFinite(v) || v < 5 || v > 50) throw new Error("Safety margin must be between 5% and 50%");
    this.safetyPercent = v;
  }

  /** Record a reading. Cheap (two small file reads); skips if the previous sample is recent and nothing changed. */
  async sample({ force = false } = {}) {
    const mem = await this.readMemory();
    const songs = Number(this.songCount()) || 0;
    const at = this.now();
    if (!this.baseline) this.baseline = { songs, mem: mem.workingSetBytes };
    const last = this.samples[this.samples.length - 1];
    if (force || !last || (at - last.at >= this.minSampleGapMs && last.songs !== songs)) {
      this.samples.push({ at, songs, mem: mem.workingSetBytes });
      if (this.samples.length > this.maxSamples) this.samples.shift();
    }
    return mem;
  }

  async estimate(opts = {}) {
    const mem = await this.sample(opts);
    const songs = Number(this.songCount()) || 0;
    const limit = mem.limitBytes ?? opts.providerLimitBytes ?? this.envLimitBytes ?? null;
    const limitSource = mem.limitBytes ? "container memory limit" : opts.providerLimitBytes ? "Render API" : this.envLimitBytes ? "RENDER_MEMORY_LIMIT_MB" : null;
    const safetyBytes = limit ? Math.round(limit * (this.safetyPercent / 100)) : null;
    const transient = Math.max(0, mem.peakRssBytes - mem.rssBytes);
    const out = {
      limitBytes: limit, limitSource, usedBytes: mem.workingSetBytes, usedScope: mem.scope,
      safetyPercent: this.safetyPercent, safetyBytes, transientReserveBytes: transient,
      indexedSongs: songs, sampledAt: new Date(this.now()).toISOString(),
    };
    if (!limit) {
      return { ...out, available: false, label: "unavailable", note: "The memory limit could not be detected. Set RENDER_MEMORY_LIMIT_MB or RENDER_API_KEY so the limit is known." };
    }
    const remaining = Math.max(0, limit - safetyBytes - mem.workingSetBytes - transient);
    out.remainingBytes = remaining;
    out.overBudget = limit - safetyBytes - mem.workingSetBytes - transient <= 0;

    let cost = fitBytesPerSong(this.samples);
    let basis = "fit";
    if (!cost && this.baseline && songs > this.baseline.songs && mem.workingSetBytes > this.baseline.mem) {
      cost = { bytesPerSong: (mem.workingSetBytes - this.baseline.mem) / (songs - this.baseline.songs), samples: 2, span: songs - this.baseline.songs };
      basis = "since-start";
    }
    if (!cost) {
      return { ...out, available: false, label: "insufficient data",
        note: "The library has not grown enough since this process started to measure the RAM cost of a song. The figure appears after the first indexing pass or after more songs are added. Memory figures above are real." };
    }
    const bytesPerSong = cost.bytesPerSong;
    const additional = Math.floor(remaining / bytesPerSong);
    return {
      ...out, available: true,
      label: cost.samples >= 6 && basis === "fit" ? "estimate (measured trend)" : "rough estimate",
      bytesPerSong: Math.round(bytesPerSong), samples: cost.samples, basis,
      additionalSongs: additional, maxLibrarySongs: songs + additional,
      note: "Estimate: RAM cost per song is the measured growth of this service's memory as the library grew " +
        `(${basis === "fit" ? "straight-line fit of " + cost.samples + " readings" : "growth since this process started"}). ` +
        "It includes everything the service keeps per song, and the figure sharpens as more songs are indexed. " +
        `The safety margin (${this.safetyPercent}% of the limit) and the peak extra memory already seen during indexing are held back.`,
    };
  }

  /** Decide whether a new indexing run may start. Never blocks when the limit is unknown (nothing to compare). */
  async guard(opts = {}) {
    const e = await this.estimate(opts);
    if (!e.limitBytes) return { allowed: true, estimate: e, reason: null };
    if (e.overBudget) {
      return { allowed: false, estimate: e, reason: "Memory in use is already past the configured safety margin, so a new indexing run could exhaust RAM and crash the service." };
    }
    return { allowed: true, estimate: e, reason: null };
  }
}
