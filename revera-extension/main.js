/* TeleFLAC source for Revera / Myspoti extension API v1.
 * The user pastes a TeleFLAC Temporary Addon manifest URL into the secret setting.
 */
(function () {
  "use strict";

  function rootUrl() {
    var value = String(myspoti.settings.get("manifest_url") || "").trim();
    if (!value) return "";
    return value.replace(/\\/g, "").replace(/\\/manifest\\.json(?:\\?.*)?$/i, "").replace(/\\/+$/, "");
  }

  function getJson(path, timeout) {
    var root = rootUrl();
    if (!root) return null;
    var response = myspoti.http.get(root + path, { timeout: timeout || 10000 });
    if (!response.ok) return null;
    return response.json();
  }

  function normalize(value) {
    return String(value || "").toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\\s+/g, " ")
      .trim();
  }

  function artistText(track) {
    if (track.artist) return track.artist;
    if (Array.isArray(track.artists)) return track.artists.join(" ");
    return "";
  }

  function findMatch(track) {
    if (!track || !track.title) return null;
    var title = normalize(track.title);
    var artist = normalize(artistText(track));
    if (!title) return null;
    var query = String(track.title) + (artistText(track) ? " " + artistText(track) : "");
    var result = getJson("/search?" + myspoti.query({ q: query }), 12000);
    var tracks = result && Array.isArray(result.tracks) ? result.tracks : [];
    var best = null;
    var bestScore = -1;

    for (var i = 0; i < tracks.length; i++) {
      var candidate = tracks[i];
      if (!candidate || normalize(candidate.title) !== title || !candidate.id) continue;
      var candidateArtist = normalize(candidate.artist);
      if (artist && candidateArtist && candidateArtist !== artist &&
          candidateArtist.indexOf(artist) !== 0 && artist.indexOf(candidateArtist) !== 0) continue;

      var score = candidateArtist && artist && candidateArtist === artist ? 100 : 50;
      var wantedDuration = Number(track.durationMs || 0);
      var foundDuration = Number(candidate.duration || 0) * 1000;
      if (wantedDuration > 0 && foundDuration > 0) {
        var delta = Math.abs(wantedDuration - foundDuration);
        if (delta > 20000) continue;
        score += Math.max(0, 30 - Math.round(delta / 1000));
      }
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    return best;
  }

  function streamInfo(track) {
    var match = findMatch(track);
    if (!match) return null;
    return getJson("/stream/" + encodeURIComponent(String(match.id)), 12000);
  }

  function audioSource(track) {
    try {
      var info = streamInfo(track);
      if (!info || !info.url) return null;
      return {
        url: info.url,
        mimeType: info.mimeType || "audio/flac",
        durationMs: Number(info.durationMs || track.durationMs || 0) || undefined,
        expiresInMs: Number(info.expiresInMs || 600000),
        codec: String(info.codec || info.format || "flac").toLowerCase(),
        bitDepth: info.bitDepth,
        sampleRate: info.sampleRate,
        source: info.quality || "TeleFLAC"
      };
    } catch (error) {
      myspoti.log("TeleFLAC playback lookup failed:", String(error && error.message || error));
      return null;
    }
  }

  function downloadSource(track) {
    try {
      var info = streamInfo(track);
      if (!info || !info.url) return null;
      var format = String(info.format || "").toLowerCase();
      if (["flac", "m4a", "mp3"].indexOf(format) < 0) return null;
      return [{
        url: info.url,
        format: format,
        bitDepth: info.bitDepth,
        sampleRate: info.sampleRate,
        sizeHint: Number(info.sizeHint || 0) || undefined,
        provider: "TeleFLAC"
      }];
    } catch (error) {
      myspoti.log("TeleFLAC download lookup failed:", String(error && error.message || error));
      return null;
    }
  }

  myspoti.provide("audio-source", audioSource);
  myspoti.provide("download-source", downloadSource);
  myspoti.provide("status", function () {
    try {
      if (!rootUrl()) return { live: false, detail: "Paste your TeleFLAC manifest URL in extension settings." };
      var response = myspoti.http.get(String(myspoti.settings.get("manifest_url")).trim(), { timeout: 4000 });
      if (response.ok) return { live: true };
      return { live: false, detail: "TeleFLAC returned HTTP " + response.status + ". Check the temporary link." };
    } catch (error) {
      return { live: false, detail: "TeleFLAC is unreachable. Check the temporary link and connection." };
    }
  });
})();
