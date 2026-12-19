# Prompt: fast search and streaming from a cold cache (TeleFLAC)

Work on the existing repo `offorodo/teleflac-addon`. Do not rewrite it or create a new app. Preserve databases, Telegram sessions, credentials, env vars, original FLAC/Opus bytes (no transcoding) and the existing Telegram integration. Measure before and after, keep tests green, commit to `main`, then ask before deploying.

## How the system works (read these first)
- Search: `src/telegram.js` `searchPage()` -> `src/cache/manager.js` (Hot -> Warm -> Cold). Cold = `SqliteColdIndex.search()` in `src/cache/cold-index.js`, backed by `src/record-store.js` (FTS5 trigram index `records_fts`, exact-title and artist indexes, bounded candidate cap, keyset paging). If the local index finds nothing, `TelegramSource.search()` asks Telegram live (cached 5 min).
- Stream: `GET /media/:id` in `src/app.js` -> `streamResumable()` -> `TelegramSource.stream(id, start, end)`.
  - `message(rec)` loads the Telegram message (needed for the file location; cached 10 min, one lookup per track at a time).
  - `getSender(dcId)` opens the data-centre connection once, then it is reused.
  - `chunk()/fetchChunk()` download 256 KiB `upload.GetFile` chunks. Identical requests share one download; a 30 s / 48-chunk cache serves overlapping ranges.
  - Read-ahead keeps about 12 s of audio (2-8 chunks) in flight, only as playback advances.

## What "cold" really costs (measured)
- Cold SQLite search on 103,000 records: single word ~1 ms, two words ~3 ms, artist ~5 ms, exact title ~10 ms (p95 ~12 ms), no match ~0.2 ms. Search is NOT the bottleneck; do not add machinery to it without new evidence.
- Cold stream start = message lookup (1 Telegram round trip) + first chunk (1 round trip) + one-time sender setup per data centre. This is the cost to attack.

## Done
1. Read-ahead pipeline, shared chunk downloads, expired-file-reference recovery, mid-stream resume (max 2 attempts).
2. Paged search misses no longer repeat the local search before the live fallback.
3. `get()` stores the message it just loaded so playback does not fetch it again.
4. `message()` is single-flight (no duplicate lookups for one track).
5. `prewarm(rows)` after each search (not in Deplexo delivery mode): loads the message and opens the connection for the top 3 results, at most one batch per 1.5 s, skipping cached ones, ignoring failures.
Simulated results (150 ms Telegram latency): tap after search 361 ms -> 210 ms; tapping during prewarm shares the in-flight lookup (no duplicate); a completely cold tap is unchanged at ~362 ms (two round trips are unavoidable).

## Next, in order of value (each needs a before/after number)
1. Time real cold search on the production index size (`/search` p50/p95 from logs) before touching it.
2. Persist `{dcId, location-independent info}` per recently played track so a restart does not need the message lookup for the first chunk of known tracks (file references expire, so keep the existing refresh-on-expiry path).
3. Warm the sender for the user's usual data centre at startup.
4. Tune `READ_AHEAD_SECONDS` using real interruption counts, not guesses.
5. Delivery mode (Deplexo): apply the same message reuse and prewarm in the delivery service; the addon's prewarm is skipped there on purpose.

## Rules
- Bounded memory and bounded Telegram calls (watch FloodWait). No unbounded caches or loops.
- Never download whole songs unless they are being played.
- Report: search p50/p95, time to first audio (cold and warm), pauses per minute, bytes fetched vs played, concurrent-stream success, with the method used (real vs simulated).
