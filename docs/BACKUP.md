# Backup & recovery

TeleFLAC can keep a copy of your music in a **private archive channel** of your own, track that copy in a **separate backup index**, and save a **daily snapshot** of that index in a second private channel. It is a feature of the addon: it uses the same Telegram login and session as everything else, and it never changes the main index.

## Set up

1. Create two **private** Telegram channels you own: one for the archive, one for snapshots. The Telegram account TeleFLAC uses must be able to **post** in both (owner, or admin with "Post messages").
2. Open the dashboard → **Backup & recovery**.
3. Enter the archive channel and the snapshot channel (numeric ID, `@username` or `t.me` link). Saving checks that the account can read and post in each, and that they are different channels.
4. Check the window (default **00:00–06:00, Asia/Kathmandu**) and press **Save settings**.
5. Press **Start initial archive scan**. The archive does not have to be empty: existing audio is indexed first, so nothing already there is uploaded again.
6. When the scan is verified, comparison runs automatically and only missing variants are queued. Transfers happen inside the window.

Nothing is uploaded until step 5 has finished and verified.

## What happens

| Stage | What it does |
|---|---|
| Archive scan | Reads the archive newest to oldest in small batches, writes each batch to the database, checkpoints, resumes after a restart. Complete only after it is verified (rows read back, spot-checked against Telegram). |
| Comparison | Pages the main index by keyset and probes the backup index with one indexed query per page. Queues only variants not in the archive. Runs again automatically for new music. |
| Transfer | One file at a time, inside the window, with Telegram-side copying (nothing is downloaded to your server). Each copy is verified, then recorded. |
| Audit | Daily, confirms every recorded backup message still exists; deleted ones are marked **missing** and re-queued if their source is still accessible. |
| Snapshot | Daily, streams the backup index to a gzip file, verifies it end to end, uploads it, re-downloads and checks it in Telegram, keeps the newest 7 (never fewer than 3 valid). |

A song in FLAC, MP3 and Opus is three independent variants. A file is identified by format, exact byte size, duration and normalized title/artist, never by title and artist alone.

## Safety behaviour

- **FloodWait:** the exact period Telegram gives is stored (it survives restarts). No call is made until it ends. If it ends outside the window, work resumes in the next window.
- **Crash after Telegram accepted a file:** every archived file carries an identity tag in its caption (`tfbk1 v1:…`). On restart, interrupted jobs are checked against the archive (by tag, by messages newer than the pre-send checkpoint) and adopted, not re-uploaded.
- **Playback first:** backup work pauses while a local stream is open (and for 10 s after), and pauses under memory pressure. Batch sizes shrink automatically when memory is high.
- **Protected content:** sources that forbid copying are skipped and reported. They are not downloaded and re-uploaded.
- **Destructive actions** (restore from snapshot, reset backup index, change archive channel) require explicit confirmation. None of them touch Telegram messages or the main index.

## Render Free and the disk

Render Free has no persistent disk, so `backup-v1.db` (in `DATA_DIR`, or the system temp folder) is **lost on every restart or redeploy**. The system is built for that:

- Settings are also saved in **Saved Messages**, so they come back.
- On an empty database the newest **valid** snapshot is restored (older ones are tried if it is corrupt), then a catch-up archive scan runs. No upload happens before that scan finishes.
- Anything uploaded since the last snapshot is found by the scan, so it is not uploaded twice.

Expect to lose, at most, queue state and ledger rows since the last daily snapshot, and they are rebuilt by the scan and comparison. With a persistent disk (`DATA_DIR=/data`) none of this is needed day to day.

## Memory

Measured with `node scripts/bench-backup.mjs 600000` (600,000 main records, 300,000 archived): a full comparison pass takes about 8 s and grows memory by under 10 MB; a streamed snapshot of 300,000 archive rows plus 300,000 queued jobs takes about 9 s, produces about 26 MB, and grows memory by about 1 MB. Default batch size is 200 (`batchSize`, 10–2000) and adapts to memory (`memoryLimitMB`, default 512).

## Environment

No new variables are required. `BACKUP_DISABLED=1` switches the feature off. `DATA_DIR` is used for the backup database if set.

## Known limitations

- The Telegram-facing code (`src/backup/transport.js`) is covered by tests against an in-memory fake only. It has not been exercised against live Telegram. Try it with a small test archive first.
- Telegram's server-side copy depends on the source channel permitting it.
- Backup work is single-flight: transfers wait while a scan, comparison, audit or snapshot runs.
- The main index is rebuilt after each restart, so a restart triggers one full comparison pass (about 8 s at 600,000 records).
