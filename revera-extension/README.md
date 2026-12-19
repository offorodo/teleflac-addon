# TeleFLAC for Revera / Myspoti

This is a separate Revera extension package. It does not change the TeleFLAC Telegram index, cache, backup, or delivery architecture.

## What it does

- Uses Revera's `audio-source` hook to match the currently selected track against a private TeleFLAC temporary addon and play the Telegram copy in Revera's player.
- Uses `download-source` for FLAC, M4A and MP3 files that match the requested track.
- Uses the existing temporary link's expiry, bandwidth allowance, device limit and revocation.
- Does not expose the main TeleFLAC addon URL or Telegram credentials.

## Build the installable package

Use the Revera/Myspoti extension CLI from the Revera repository:

```sh
myspoti-ext check ./revera-extension
myspoti-ext pack ./revera-extension
```

The pack command creates the installable ZIP. Add that package to an extension repository/index as described in the [Revera extension author guide](https://github.com/caruno-git/Revera/blob/main/docs/extensions/API.md).

## Connect it to TeleFLAC

1. In TeleFLAC Manager, open **Temporary Addons**.
2. Generate an addon and select **Revera (Myspoti)**.
3. Copy the generated **Manifest URL**.
4. Install TeleFLAC in Revera and open its extension settings.
5. Paste the full Manifest URL into **Temporary Addon Manifest URL**.
6. In Revera's Playback source order, move TeleFLAC above the streaming-service source if you want TeleFLAC to be tried first. In Downloads, enable/order TeleFLAC if you want its download source.

The manifest URL is a private access credential. Share it only with the intended user. You can terminate or regenerate the temporary addon from TeleFLAC Manager at any time.

## Matching and limitations

Matching requires the indexed track title to match; artist and duration are used to reduce false matches. The extension returns no answer when it cannot confidently match a track, so Revera falls back to its next source / normal streaming-service playback. It does not provide album/artist catalog browsing or playlists.

The extension currently declares the TeleFLAC Render host `teleflac-new.onrender.com`. If your TeleFLAC deployment uses another host, update the `network` host in `manifest.json` and rebuild the package.
