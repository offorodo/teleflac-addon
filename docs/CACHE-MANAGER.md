# Three-tier index cache manager

An addon-side module (`src/cache/`) that keeps TeleFLAC's memory use bounded for catalogues of 500,000+ files.
BitChord, Deplexo, Telegram sessions and the stream protocol are untouched.

## Tiers

| Tier | What it is | Where it lives |
|------|-----------|----------------|
| Cold | The complete catalogue. **Source of truth.** | SQLite working DB (`records`, `artist_links`, FTS5 trigram index) |
| Warm | Recently searched or occasionally streamed records | bounded in-memory entries |
| Hot | Records with proven, recent, repeated successful streams | bounded in-memory entries |

Tiers are labels on a bounded set of entries, driven by decayed usage scores and the *measured* memory headroom. There are no fixed percentages.
Search order is Hot, then Warm, then Cold. A tier answers only with a full page or an exact-title match, otherwise the persistent index is queried.
Cold search uses indexed artist ranges (aliases and featured artists via `artist_links`), exact-title lookup and FTS5, capped per phase and paged by keyset cursor (no OFFSET).

## Promotion and demotion

- Weights: search 1, stream request 2, successful stream 10, partial stream 3. A failed stream halves the proven-playback score. Half-life 72 h.
- Warm requires a relevant cold match or a stream preparation. Hot requires a decayed successful-stream score >= 18 **and** overall utility >= 22. Searches alone can never reach Hot.
- Hot is given up below 50 % of those thresholds (hysteresis).
- Eviction removes the lowest utility-per-byte entries first (Warm, then Hot). Records with an active stream are pinned.
- Eviction only drops the in-memory copy. It never deletes an index row.

## Memory

The monitor reads the container working set against `limit x (1 - safety %)` and has states normal / elevated / pressure / critical with separate exit thresholds.
Elevated stops growth, pressure and critical shrink the cache, and the growth ceiling then rises by 25 % of the budget per tick after recovery.
Budget = 25 % of the memory still free below the safety line, clamped to 1-48 MB. Background indexing pauses briefly under pressure/critical (`backpressure()`).

## Streaming success

- Local audio mode: exact, via `beginStream`/`end` around `/media`.
- Split mode (`DELIVERY_URL`): `/media` only redirects, so success is learned from Deplexo's existing `/delivery/stats` `recent[]`, matched to links the addon issued (title + artist). No Deplexo or BitChord change. This is best-effort and under-counts.

## Persistence

Usage statistics only (never the index): `DATA_DIR/cache-stats-v1.json` (at most once a minute, only when changed) and a Saved Messages copy (tag `teleflac-cachestats-v1`, >= 10 events and >= 30 min). On restart only the top `warmMax` (500) popular records and top artists are loaded.

## Migration, recovery and rollback

- **No index migration.** The working SQLite DB was already rebuilt on every start from `index-v1.json` / the Saved Messages snapshot, which are unchanged. New derived columns, indexes and the FTS table are created in that rebuilt DB.
- Corrupt or unknown-version stats files are ignored and the cache starts empty.
- **Rollback:** set `CACHE_MANAGER=off` (search and playback go straight to the index), or redeploy the previous commit. Nothing durable needs reverting; `cache-stats-v1.json` can be deleted freely.

## Configuration

| Variable | Meaning |
|----------|---------|
| `CACHE_MANAGER=off` | disable the tiers (cannot be re-enabled from the dashboard) |
| `CACHE_MAX_MB` | hard ceiling for Hot + Warm metadata (default 48) |
| `CACHE_HALF_LIFE_HOURS` | popularity half-life (default 72) |
| `CACHE_STATS_SAVED_MESSAGES=off` | keep statistics only in `DATA_DIR` |
| `CACHE_LOG=quiet\|events\|verbose` | console verbosity |

Thresholds can also be changed from the dashboard (Cache manager tab). The dashboard's controls clear only temporary memory and usage statistics; none can reach the index.

## Deployment

1. Merge the branch and deploy as usual; no new dependencies, Node 22+ with `node:sqlite` as before.
2. Set `RENDER_MEMORY_LIMIT_MB=512` if the container limit cannot be read.
3. Open the manager, **Cache manager** tab, and confirm the total equals your indexed count.

## Benchmark

`node --expose-gc scripts/bench-cache.mjs 500000` builds a synthetic catalogue in the real store and drives the real manager with a Zipf workload. Results depend on the host; re-run on the target class of machine.

## Known limitations

- Split-mode success detection is best-effort (Deplexo `recent[]`, title + artist match).
- A short seek range does not count as a listen.
- A tier answers only with a full page or exact title; Warm record scans are skipped above 4000 entries.
- The candidate cap (300) can slightly change ranking for very broad queries.
- The dashboard text filter does a full scan and the duplicate report is a heavy SQL group; both block the event loop for a while at 500k (admin-only).
- Format-wide delete still materialises the matching ids.
- Duplicate grouping uses Unicode-aware normalisation, so groups can differ slightly from before.
- No audio prewarm buffers are kept.

## Working alongside Backup & recovery

- The backup system keeps its own SQLite file (`backup-v1.db`) and reads the main index only through `records.pageAfter()` and `records.epoch`. The cache manager keeps its statistics in `cache-stats-v1.json`; neither writes to the other's files.
- `RecordTable.clear()` calls the base `clear()`, so a cleared index starts a new epoch and the backup comparer restarts its pass; the FTS and artist tables are emptied in the same step.
- Snapshot restore and cache loading both go through `addRecord`, which notifies the cache, so cached results never outlive an index change.
- `test/cache-backup-interop.test.mjs` runs both systems over the real SQLite store.
