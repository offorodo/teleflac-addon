// Stable audio identity. Title and artist alone never identify a file: format and exact byte size are part of it,
// so FLAC / Opus / MP3 copies of one song are separate variants, and incomplete metadata still gives a usable key.
import crypto from "node:crypto";

export const DURATION_SLACK = 2; // seconds: a re-sent file keeps its duration, but metadata is not always exact
export const CAPTION_TAG = "tfbk1";
const LOSSLESS = new Set(["flac", "wav", "aiff", "aif", "alac"]);
const MIME_FORMAT = { "audio/flac": "flac", "audio/x-flac": "flac", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/ogg": "ogg",
  "audio/opus": "opus", "audio/x-wav": "wav", "audio/wav": "wav", "audio/wave": "wav", "audio/mp4": "m4a", "audio/x-m4a": "m4a",
  "audio/aac": "aac", "audio/x-aiff": "aiff", "audio/aiff": "aiff", "audio/x-ms-wma": "wma" };

const text = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
const stem = (name) => String(name || "").replace(/\.[a-z0-9]{1,5}$/i, "");

export function formatOf(rec) {
  const ext = /\.([a-z0-9]{1,5})$/i.exec(String(rec?.fileName || rec?.file_name || ""))?.[1]?.toLowerCase();
  if (ext && ["flac", "mp3", "m4a", "aac", "wav", "aiff", "aif", "ogg", "opus", "wma", "alac"].includes(ext)) return ext;
  return MIME_FORMAT[String(rec?.mime || "").toLowerCase()] || "other";
}

export function qualityOf(rec, format = formatOf(rec)) {
  if (LOSSLESS.has(format)) return "lossless";
  const dur = Number(rec?.duration) || 0, size = Number(rec?.size) || 0;
  return dur > 0 && size > 0 ? `~${Math.round((size * 8) / dur / 1000)} kbps` : "unknown";
}

/** Metadata used for matching. Returns null when the record cannot be identified safely (no size). */
export function identityOf(rec) {
  const size = Number(rec?.size) || 0;
  if (size <= 0) return null;
  const format = formatOf(rec);
  const duration = Math.round(Number(rec?.duration) || 0);
  const title = text(rec.title) || text(stem(rec.fileName || rec.file_name));
  const artist = text(rec.artist);
  const variantKey = "v1:" + crypto.createHash("sha256").update([format, size, duration, title, artist].join("|")).digest("hex").slice(0, 32);
  return { variantKey, matchKey: `${format}:${size}`, format, size, duration, quality: qualityOf(rec, format) };
}

/** Two durations agree when either is unknown or they are within the slack. */
export const sameDuration = (a, b) => !a || !b || Math.abs(a - b) <= DURATION_SLACK;

export const captionFor = (variantKey) => `${CAPTION_TAG} ${variantKey}`;
export function parseCaption(caption) {
  const m = new RegExp(`^${CAPTION_TAG} (v1:[a-f0-9]{32})\\b`).exec(String(caption || "").trim());
  return m ? m[1] : null;
}
