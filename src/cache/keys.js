// Normalization and ranking shared by the index store and the cache manager. Pure functions only.
import { normalize, tokens } from "../util.js";

export { normalize, tokens };

// Separators between credited artists: "A, B", "A & B", "A / B", "A x B", "A feat. B", "A ft B", "A vs B", "A with B".
const CREDIT_SPLIT = /\s*(?:[,;&/]|\s+x\s+|\s+(?:feat\.?|ft\.?|featuring|vs\.?|with|and)\s+)\s*/i;
const MIN_KEY = 2;

/**
 * Index keys for an artist field. The full normalized string is always kept, so "Simon and Garfunkel" is found as
 * written, and every credited contributor is added, so a search for "Garfunkel" or a featured artist also finds the
 * song. Records with no artist return [] and stay discoverable through the title / file name text index.
 */
export function artistKeys(artist) {
  const full = normalize(artist);
  if (!full) return [];
  const out = new Set([full]);
  for (const part of String(artist).split(CREDIT_SPLIT)) {
    const key = normalize(part);
    if (key.length >= MIN_KEY) out.add(key);
  }
  return [...out];
}

/** Sort key for an artist: the first credited name, lowercase. */
export const artistSortKey = (artist) => String(artist || "").toLowerCase();
export const titleKey = (title) => normalize(title);

/** Upper bound for a prefix range scan on an indexed text column: `key >= prefix AND key < prefixEnd(prefix)`. */
export const prefixEnd = (prefix) => prefix + "\uffff";

/**
 * The addon's relevance rule, unchanged from the original in-memory search so that results are identical:
 * a record needs every query word, or at least 60 % of them; strict matches rank first; an exact title or a title
 * that contains every word ranks higher. Ties keep index (insertion) order, which is what `rid` stands for.
 * Returns null when the record is not a match.
 */
export function scoreRecord(rec, qt, qNorm) {
  const hay = rec.hay || "";
  let hit = 0;
  for (const t of qt) if (hay.includes(t)) hit++;
  const strict = hit === qt.length;
  if (!strict && hit < Math.ceil(qt.length * 0.6)) return null;
  const titleN = normalize(rec.title);
  return (strict ? 100 : 0) + hit * 10 + (titleN === qNorm ? 50 : 0) + (qt.every((t) => titleN.includes(t)) ? 20 : 0);
}

/**
 * Rank candidates ({ rid, rec }) and return the best `limit`, optionally only those after a cursor.
 * A cursor is the (score, rid) of the last row of the previous page, so paging never re-reads earlier pages and
 * is stable while the candidate set is unchanged.
 */
export function rankCandidates(candidates, q, { limit = 25, cursor = null } = {}) {
  const qt = tokens(q);
  if (!qt.length) return { rows: [], nextCursor: null, matched: 0 };
  const qNorm = normalize(q);
  const scored = [];
  for (const c of candidates) {
    const score = scoreRecord(c.rec, qt, qNorm);
    if (score !== null) scored.push({ score, rid: c.rid, rec: c.rec });
  }
  scored.sort((a, b) => b.score - a.score || a.rid - b.rid);
  let start = 0;
  if (cursor) {
    // First row ranked strictly after the cursor row; none left means the cursor was on the last page.
    const at = scored.findIndex((s) => s.score < cursor.score || (s.score === cursor.score && s.rid > cursor.rid));
    start = at === -1 ? scored.length : at;
  }
  const page = scored.slice(start, start + limit);
  const last = page[page.length - 1];
  const more = start + limit < scored.length;
  return { rows: page.map((s) => s.rec), ids: page.map((s) => s.rec.id), scores: page.map((s) => s.score), nextCursor: more && last ? { score: last.score, rid: last.rid } : null, matched: scored.length };
}

export const encodeCursor = (c) => (c ? Buffer.from(JSON.stringify(c)).toString("base64url") : null);
export function decodeCursor(text) {
  if (!text) return null;
  try {
    const c = JSON.parse(Buffer.from(String(text), "base64url").toString("utf8"));
    return c && typeof c === "object" ? c : null;
  } catch { return null; }
}
