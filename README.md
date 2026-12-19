![TeleFLAC dashboard](docs/screenshots/newoverview-.png)

# TeleFLAC – Telegram Music Add-on for BitChord

TeleFLAC lets you search and play music from Telegram chats and channels in [BitChord](https://bitchord.kushagrasingh.in/docs).

You choose which Telegram sources to use. TeleFLAC indexes their audio files and streams the original audio when you play a track.

## What it does

- Search music from your Telegram chats and channels. Searches use your local index first and fall back to a live Telegram search when nothing is found.
- Add and manage sources from a private web dashboard.
- Index audio files so they are easier to find, with scan progress and duplicate handling.
- Stream the original audio without converting it, with seeking and partial playback.
- Keep memory use bounded with a three-tier [cache manager](docs/CACHE-MANAGER.md).
- Copy your music to a private archive channel and save daily index snapshots with [backup & recovery](docs/BACKUP.md).
- Create temporary guest addon links for **BitChord, Mochy, LastWave, Eclipse Music and Revera (Myspoti)**, each with its own expiry, bandwidth limit and device restrictions. Revera compatibility is experimental.
- Monitor bandwidth, CPU/RAM, deployments and logs from the dashboard.

## How it works

TeleFLAC uses two services. Render manages the library; Deplexo delivers the audio.

```mermaid
flowchart TD
    U[You] -->|Choose Telegram sources| R[Render controller]
    T[Your Telegram chats and channels] -->|Scan and index| R
    B[BitChord] -->|Search tracks| R
    R -->|Track results and secure playback link| B
    B -->|Request audio| D[Deplexo delivery]
    D -->|Fetch audio from Telegram| T
    D -->|Stream audio bytes| B
```

- **Render:** source management, scanning, indexing, search and secure playback links.
- **Deplexo:** fetches and streams audio to BitChord.
- **BitChord:** stays unchanged; it uses the Render add-on and plays the returned stream.

This split keeps most audio traffic off Render.

## Dashboard

Open `https://YOUR-RENDER-URL/YOUR-ADDON-SECRET/manage`. Click the small **i** icons for optional explanations.

| Tab | What it shows |
| --- | --- |
| Overview | Song counts, bandwidth, cache, backup and temporary addon summaries, indexing progress, service health |
| Sources & indexing | Add or remove Telegram sources, per-channel song counts, indexing capacity |
| Music library | Search, filter and manage indexed songs; find duplicates; export CSV or JSON |
| Cache manager | Hot, Warm and Cold cache state and settings |
| Temporary addons | Guest links, usage and expiry |
| Backup & recovery | Archive status, snapshots, schedule and settings |
| Deployments & logs | Render and Deplexo resource usage, deploys and logs |

## Free hosting resources

The Deplexo Free plan currently gives **one app** 100 GB monthly transfer (shared across your account), 0.25 shared CPU, 128 MB RAM, 250 MB disk and 10 Mbit/s, with no credit card and no idle sleep timer.

These are Deplexo's published limits, not a guarantee. If the account reaches its monthly transfer limit, apps may be stopped until it resets. Check [Deplexo's current plans](https://deplexo.com/plans) before deploying, as limits can change.

## What you need

- A Telegram account that can access the chats or channels you want to use.
- A Telegram API ID and API hash from [my.telegram.org/apps](https://my.telegram.org/apps).
- Accounts on [Render](https://render.com/) and [Deplexo](https://dashboard.deplexo.com/).

## Setup

### 1. Get your Telegram session

On your own computer, clone this repository and install its dependencies:

```bash
git clone https://github.com/offorodo/teleflac-addon.git
cd teleflac-addon
npm install
npm run login
```

Follow the prompts. Save the generated session string somewhere private. You will need it for Render.

**Keep your session private.** It gives access to your Telegram account. Never post it on GitHub or share it with anyone.

### 2. Deploy the controller on Render

1. Push this repository to your GitHub account.
2. In Render, choose **New → Web Service** and connect the repository.
3. Let Render use the included Dockerfile.
4. Add these environment variables:

| Variable | What to enter |
| --- | --- |
| `TG_API_ID` | Your Telegram API ID |
| `TG_API_HASH` | Your Telegram API hash |
| `TG_SESSION` | The session you generated above |
| `TG_CHANNELS` | Telegram chat/channel IDs or usernames, separated by commas |
| `ADDON_SECRET` | A private random secret, at least 16 characters |
| `DELIVERY_URL` | Your Deplexo URL, for example `https://offorodo-addon.de.deplexo.com` |
| `STREAM_TOKEN_KEY` | A shared secret; use the same value on Deplexo |

Set the Render health check path to `/health`, then deploy.

**Optional settings** (all have defaults):

| Variable | Purpose |
| --- | --- |
| `RENDER_API_KEY`, `RENDER_SERVICE_ID`, `RENDER_OWNER_ID` | Let the dashboard read Render usage, deploys and logs, and run the Deploy button. Set the service and owner IDs to your own. |
| `DEPLEXO_TOKEN`, `DEPLEXO_APP_ID` | Let the dashboard read Deplexo usage, deploys and logs. |
| `RENDER_BANDWIDTH_ALLOWANCE_GB`, `DEPLEXO_BANDWIDTH_ALLOWANCE_GIB`, `DEPLEXO_CPU_LIMIT_VCPU` | Plan limits used for the dashboard percentages (Deplexo defaults: 100 GiB, 0.25 vCPU). |
| `RENDER_MEMORY_LIMIT_MB`, `INDEX_SAFETY_PERCENT` | Memory limit if it cannot be read, and the safety margin kept free (default 15 %). |
| `TG_REFRESH_MINUTES`, `TG_INDEX_LIMIT` | How often to check for new songs (default 30) and a cap on songs indexed per channel (0 = whole channel). |
| `DATA_DIR`, `INDEX_STORE` | Folder for saved data if you have a persistent disk, and the index storage mode (default `sqlite`). |
| `PUBLIC_URL`, `PORT` | Public address of the service and the port (default 8787). |
| `MEDIA_SECRET`, `STREAM_TOKEN_TTL`, `TEMP_STREAM_TTL` | Playback link signing secret and link lifetimes in seconds. |
| `BACKUP_DISABLED` | Set to `true` to turn backup & recovery off. |

### 3. Deploy audio delivery on Deplexo

Deploy the separate [TeleFLAC Deplexo repository](https://github.com/offorodo/teleflac-new-deplexo).

Deplexo needs the same Telegram API ID and API hash, but it must use its **own Telegram session**. Set the same `STREAM_TOKEN_KEY` on both Render and Deplexo.

See the [Deplexo README](https://github.com/offorodo/teleflac-new-deplexo#readme) for its environment variables and setup steps.

To create a shared key on your computer, run:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Copy the output into `STREAM_TOKEN_KEY` on both services. Do not share or commit it.

### 4. Add TeleFLAC to BitChord

After both services are running:

1. Open your Render service's `/health` page and check that it is ready.
2. Open the source manager at `https://YOUR-RENDER-URL/YOUR-ADDON-SECRET/manage`.
3. Add the Telegram chats or channels you want to scan.
4. In BitChord, open **Settings → Sources → Add an addon**.
5. Paste this URL, replacing the placeholders:

```
https://YOUR-RENDER-URL/YOUR-ADDON-SECRET/manifest.json
```

Use the **Render manifest URL**, not the Deplexo URL.

## Temporary addons and indexing capacity

Open the manager (`/YOUR-ADDON-SECRET/manage`).

### Compatibility with other music services

TeleFLAC's **Temporary addons** tab supports these service formats:

| Service | Compatibility / how to use it |
| --- | --- |
| **BitChord** | Native TeleFLAC addon manifest; paste the generated URL into BitChord's **Settings → Sources → Add an addon**. |
| **Mochy** | Temporary addon endpoint formatted for Mochy. |
| **LastWave** | Temporary addon endpoint formatted for LastWave. |
| **Eclipse Music** | Eclipse-compatible manifest with search and stream operations, track results and stream metadata. |
| **Revera (Myspoti)** <br> *Experimental* | Experimental compatibility via the separate [TeleFLAC Revera extension](revera-extension/README.md). Paste the generated Manifest URL into its extension settings and adjust Revera's playback source order if you want TeleFLAC tried first. |

All temporary service links use TeleFLAC's Telegram search and playback system and can inherit their own expiry, bandwidth allowance, device limit and revocation controls. **Revera compatibility is experimental** and may be less reliable or change as the integration evolves. It uses its extension to match selected tracks and can also provide FLAC, M4A and MP3 download sources.

**Known limitations:** Eclipse album/artist/catalog browsing and ISRC resolution aren't currently supported because the Telegram index lacks enough verified metadata. Revera doesn't provide album/artist catalog browsing or playlists, and only returns matches when the track title matches confidently (artist and duration help reduce false matches).

**Temporary addons** tab: generate separate addon links for guests. Each link has its own random token, expiry, bandwidth allowance and optional device limit, and can be terminated or re-issued on its own. The link looks like `https://YOUR-RENDER-URL/temporary/<token>/manifest.json` and contains no part of your main secret, Telegram session or keys. The link is shown once when created (only a SHA-256 fingerprint is stored).

- **Enforcement** happens on this service on every request: expiry, bandwidth, device limit and termination. Closing the dashboard changes nothing.
- **Bandwidth when Deplexo delivers audio is an estimate.** Deplexo only reports process-wide counters, so each stream link issued to a guest is charged the track's full size. Links live at most one hour (`TEMP_STREAM_TTL`, seconds) and never past the addon's expiry. A download already under way on Deplexo cannot be cut. Without `DELIVERY_URL`, Render serves the audio and the usage is measured byte for byte (and streams are cut when the allowance ends or the addon is terminated).
- **Devices** are approximate: they are told apart by a salted hash of network address and app identity, and count as connected for 10 minutes after their last request. No addresses are stored or shown.
- **Persistence:** state is saved to a file in Telegram Saved Messages (like the index) at most every 15 seconds and on shutdown. A hard crash can lose a few seconds of usage. If the saved state cannot be read, temporary addons stay unavailable rather than starting from zero.

**Indexing capacity** card (Sources & indexing tab): shows the RAM limit, current use and how many more songs fit. The per-song RAM cost is measured from this service's own memory as the library grows, so it shows "insufficient data" until the library has grown. New scans and channel additions are refused when memory is already past the safety margin (default 15 %, adjustable in the card, or `INDEX_SAFETY_PERCENT`). If the container limit cannot be read, set `RENDER_MEMORY_LIMIT_MB`.

## Logs and scan progress

In Render, open your service and select **Logs**. You can see Telegram connection, indexing, search and stream activity there. Scan progress is shown as a percentage when the total is known. The **Deployments & logs** tab also shows Render and Deplexo logs, and Deplexo's delivery counters (audio bytes streamed, active and started streams). These Deplexo counters are measured since its current process started; they reset if Deplexo restarts, so use Deplexo's account usage page for the authoritative monthly transfer total.

## Important notes

- Render and Deplexo must use different Telegram session strings.
- Both services must have exactly the same `STREAM_TOKEN_KEY`.
- Keep your Telegram session, API hash, shared key and add-on URL private.
- Render's free service may sleep when idle. It can take a little time to wake up.
- Render Free has no persistent disk, so the local index and backup database are lost on restart. Settings and snapshots are kept in Telegram Saved Messages, so they can be restored. See [Backup & recovery](docs/BACKUP.md).
- A healthy status does not guarantee playback; test by playing a track in BitChord.

## More documentation

- [Start here: Render + Deplexo setup walkthrough](START-HERE.md)
- [Cache manager](docs/CACHE-MANAGER.md)
- [Backup & recovery](docs/BACKUP.md)

To run the tests: `npm test` (Node 22.13 or newer).

## License

MIT. See [LICENSE](./LICENSE) and [NOTICE.md](./NOTICE.md).
