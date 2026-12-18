// Public entry of the cache manager module.
import { MB } from "./stats.js";
export { CacheManager } from "./manager.js";
export { MemoryMonitor, nextPressureState, processMemory } from "./memory-monitor.js";
export { DEFAULTS, TUNABLE, UsageStat, decay, costOf } from "./stats.js";
export { artistKeys, normalize, tokens } from "./keys.js";
export { EventLog, EVENT_LABELS } from "./events.js";

const OFF = /^(0|off|false|no|disabled)$/i;
const num = (v) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * Environment switches. CACHE_MANAGER=off is the rollback lever: search and lookups then go straight to the index,
 * exactly as bounded queries, with no tiers, no statistics and no extra timers.
 *   CACHE_MANAGER=off            disable the tiers (the index itself is unaffected)
 *   CACHE_MAX_MB=<n>             hard ceiling for Hot + Warm metadata (default 48)
 *   CACHE_HALF_LIFE_HOURS=<n>    popularity half-life (default 72)
 *   CACHE_STATS_SAVED_MESSAGES=off   keep usage statistics only in DATA_DIR, never in Saved Messages
 *   CACHE_LOG=quiet|events|verbose
 */
export function cacheConfigFromEnv(env = process.env) {
  const c = {};
  if (OFF.test(env.CACHE_MANAGER || "")) c.enabled = false;
  const mb = num(env.CACHE_MAX_MB); if (mb > 0) c.maxCacheBytes = Math.round(mb * MB);
  const hl = num(env.CACHE_HALF_LIFE_HOURS); if (hl > 0) c.halfLifeHours = hl;
  if (OFF.test(env.CACHE_STATS_SAVED_MESSAGES || "")) c.savedMessages = false;
  if (["quiet", "events", "verbose"].includes(env.CACHE_LOG)) c.logLevel = env.CACHE_LOG;
  return c;
}
