# Start here: run TeleFLAC on Render + Deplexo

This setup keeps **search, indexing and Telegram library management on Render**, while **Deplexo fetches Telegram audio and sends it directly to BitChord**. Audio bytes should not pass through Render.

Repositories:
- Render/controller: https://github.com/offorodo/teleflac-new (default branch: `main`)
- Deplexo/audio delivery: https://github.com/offorodo/bitchord-hires-addon (default branch: `master`)

The code is already committed to both repositories. **Do not copy an old ZIP over either repository.** Let each connected host deploy the latest commit from its configured branch.

## Before starting

You need:
- Access to your existing Render TeleFLAC service.
- Access to your existing Deplexo Hi-Res Addon app.
- Your existing Render Telegram values: `TG_API_ID`, `TG_API_HASH`, and `TG_SESSION`.
- Your existing BitChord manifest URL and add-on secret.

Do not remove or replace your existing Render Telegram credentials. The delivery service needs a second, separate Telegram login session.

## 1. Create a separate Telegram session for Deplexo

On your Fedora/Linux computer, run:

```bash
git clone https://github.com/offorodo/bitchord-hires-addon.git
cd bitchord-hires-addon
npm install
npm run delivery:login
```

The script asks for your Telegram API ID, API hash, phone number, login code and (if enabled) your 2FA password. It then prints `TG_STREAM_SESSION`.

Copy that session string somewhere private temporarily. Never post it, commit it, or send it in chat.

**Important:** This must be a new login session. Do not copy Render's `TG_SESSION` into Deplexo. Keep the sessions separate:
- Render: existing `TG_SESSION`
- Deplexo: newly generated `TG_STREAM_SESSION`

If you already created a separate delivery session and it is still valid, you can reuse it; you do not need to log in again.

## 2. Generate one shared encryption key

On your computer, run:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Copy the output. Use the **exact same value** for `STREAM_TOKEN_KEY` on both hosts. Do not regenerate it for just one host.

## 3. Configure the Deplexo app first

Open your existing Deplexo app for `bitchord-hires-addon`:

https://dashboard.deplexo.com/

Make sure it is connected to `offorodo/bitchord-hires-addon` and deploys the `master` branch. Pushes to that branch should trigger its build.

In the app's environment/secrets settings, add:

| Variable | Value |
|---|---|
| `TG_API_ID` | Same numeric API ID used by Render |
| `TG_API_HASH` | Same API hash used by Render |
| `TG_STREAM_SESSION` | The new session from step 1 |
| `STREAM_TOKEN_KEY` | The shared key from step 2 |
| `DELIVERY_MAX_STREAMS` | `2` |
| `DELIVERY_CHUNK_KB` | `128` |
| `DELIVERY_PREFETCH` | `0` |

The last three settings keep Deplexo's memory use conservative. You can increase concurrency later if memory and stability allow it.

Save the variables and deploy the latest commit. Wait for the deployment to finish.

Then open:

https://bitchord-hires-addon.de.deplexo.com/delivery/health?strict=1

Continue only when the response is JSON with `"ready": true`. It should also show the Telegram connection as connected and authorized.

If this endpoint is 404, delivery did not load. Check Deplexo logs for a line beginning `[Delivery] disabled:` and correct the missing/invalid variable. If it returns 503, Telegram is not ready yet; check the `lastError` field and Deplexo logs.

## 4. Configure Render second

Open your existing TeleFLAC Web Service in Render:

https://dashboard.render.com/

Confirm it is connected to `offorodo/teleflac-new` and deploys the `main` branch. The repository Dockerfile uses Node 22, which is required for the SQLite-backed index.

In Render → your service → Environment, keep all existing variables unchanged and add:

| Variable | Value |
|---|---|
| `DELIVERY_URL` | `https://bitchord-hires-addon.de.deplexo.com` |
| `STREAM_TOKEN_KEY` | The exact same shared key used on Deplexo |

Do not add `TG_STREAM_SESSION` to Render. Do not replace Render's existing `TG_SESSION`.

Save changes and use **Manual Deploy → Deploy latest commit** if Render does not automatically redeploy.

Check your Render service health endpoint:

`https://YOUR-RENDER-SERVICE.onrender.com/health`

Replace the hostname with the actual service URL shown in your Render dashboard. The response should contain:
- `"ok": true`
- `"audio": "external"`
- `"ready": true` once the Render Telegram client has connected.

If startup fails with a configuration error, verify that both `DELIVERY_URL` and `STREAM_TOKEN_KEY` are set and that the key is identical on both services.

## 5. Keep the existing BitChord addon URL

Do not change the manifest URL configured in BitChord. Keep using the existing **Render TeleFLAC manifest URL** and the same add-on secret.

Render still handles search and returns a short-lived encrypted playback URL pointing to Deplexo. BitChord then downloads audio directly from Deplexo.

## 6. Test playback

1. Wait until both health checks are ready.
2. Open BitChord and play a Telegram track.
3. Try seeking forward and backward.
4. Skip to another track.
5. Open Deplexo's `/delivery/health` endpoint again.

The Deplexo health response should show active stream activity while playing and an increasing `totals.bytesOutMB` value. Deplexo logs should show `[Delivery] start` and `[Delivery] done` events.

Render's `/health` should continue to report `"audio": "external"`. This confirms the external-delivery configuration is enabled; the actual playback test confirms that Deplexo can fetch and deliver the Telegram audio.

## 7. Troubleshooting

| Symptom | What to check |
|---|---|
| Deplexo delivery health is 404 | Delivery is disabled. Check Deplexo logs for `[Delivery] disabled:` and verify all four required variables. |
| Deplexo health is 503 with `?strict=1` | Telegram session is not ready. Check `lastError`, API credentials and session validity. |
| `AUTH_KEY_DUPLICATED` | The Deplexo session is being used elsewhere. Generate a fresh `TG_STREAM_SESSION` and use it only on Deplexo. |
| Songs return 404 | Confirm the source is accessible to the Telegram account logged into Deplexo, and check the delivery logs. |
| Songs return 404/invalid token | The two `STREAM_TOKEN_KEY` values do not match. Set the same key on both services. |
| Playback link returns 410 | The playback token expired. Start playback again; the default lifetime is three hours. |
| Deplexo restarts or runs out of memory | Keep `DELIVERY_MAX_STREAMS=1` or `2`, `DELIVERY_PREFETCH=0`, and `DELIVERY_CHUNK_KB=128`. |
| Render says `"audio": "local"` | Render did not load the external-delivery configuration. Check both Render variables and redeploy. |

## Rollback

If delivery is not working, remove **both** `DELIVERY_URL` and `STREAM_TOKEN_KEY` from Render, then redeploy. Render will return to serving audio itself. Do not delete your existing Telegram credentials or source configuration.

## Environment variable summary

### Render (TeleFLAC)

Existing required settings remain as they are: `TG_API_ID`, `TG_API_HASH`, `TG_SESSION`, `TG_CHANNELS`, and `ADDON_SECRET` (or the aliases documented in the main README).

New:
- `DELIVERY_URL=https://bitchord-hires-addon.de.deplexo.com`
- `STREAM_TOKEN_KEY=<same random key as Deplexo>`
- Optional: `STREAM_TOKEN_TTL=10800` (default: three hours)
- Optional: `INDEX_STORE=sqlite` (default; do not set to `memory` if you want the RAM-saving index)

### Deplexo (Hi-Res Addon)

Required for delivery:
- `TG_API_ID`
- `TG_API_HASH`
- `TG_STREAM_SESSION` (new separate session)
- `STREAM_TOKEN_KEY` (same key as Render)

Recommended low-memory settings:
- `DELIVERY_MAX_STREAMS=2`
- `DELIVERY_CHUNK_KB=128`
- `DELIVERY_PREFETCH=0`

Never put Telegram sessions or the shared key in GitHub files, README examples, screenshots, or public issue reports.
