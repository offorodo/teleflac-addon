// Persistence of usage statistics. This is the only thing the cache manager writes outside RAM, and it never touches
// the song index. The document is small (bounded to the most-used records), written at most once a minute and only when
// something changed. A copy goes to Saved Messages at a lower rate because Render Free's disk does not survive a restart.
import fs from "node:fs";
import path from "node:path";
import { UsageStat } from "./stats.js";

export const STATS_TAG = "teleflac-cachestats-v1"; // Saved Messages document tag, same pattern as the channel and temp-addon state
export const STATS_FILE = "cache-stats-v1.json";
const VERSION = 1;

/** Serialize the most useful `top` usage records plus top artists and the dashboard-set tunables. */
export function serializeStats({ ledger, artists, tunables, now, halfLifeMs, top }) {
  const ranked = [...ledger.values()].map((s) => ({ s, u: s.utility(now, halfLifeMs) })).filter((x) => x.u > 0.01 || x.s.ok > 0).sort((a, b) => b.u - a.u).slice(0, top);
  return JSON.stringify({
    v: VERSION, savedAt: new Date(now).toISOString(), tunables,
    entries: ranked.map((x) => x.s.toJSON()),
    artists: [...artists.entries()].map(([key, a]) => ({ key, name: a.name, c: Math.round(a.count * 1000) / 1000, at: a.at })).sort((a, b) => b.c - a.c).slice(0, 300),
  });
}

/** Parse a stats document. Anything malformed throws, and the caller then starts with empty statistics. */
export function parseStats(text) {
  const j = JSON.parse(text);
  if (!j || j.v !== VERSION || !Array.isArray(j.entries)) throw new Error("unrecognised cache statistics format");
  return {
    tunables: j.tunables && typeof j.tunables === "object" ? j.tunables : {},
    entries: j.entries.filter((e) => e && e.id !== undefined).map((e) => UsageStat.fromJSON(e)),
    artists: Array.isArray(j.artists) ? j.artists.filter((a) => a && typeof a.key === "string").map((a) => ({ key: a.key, name: String(a.name || a.key), count: Number(a.c) || 0, at: Number(a.at) || 0 })) : [],
    savedAt: j.savedAt || null,
  };
}

/** Write via a temporary file and rename, so a crash mid-write cannot leave a half-written statistics file. */
export function writeStatsFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
export function readStatsFile(file) {
  try { return fs.readFileSync(file, "utf8"); } catch { return null; }
}
