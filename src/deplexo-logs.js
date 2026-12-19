// Cursor-based Deplexo runtime log reader. Uses the documented User API endpoint.
export function createDeplexoRuntimeLogPoller({
  token,
  appId,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  intervalMs = 15_000,
  timeoutMs = 5_000,
} = {}) {
  let cursor = null;
  let lastPollAt = null;
  let inflight = null;

  async function poll({ force = false } = {}) {
    if (!token || !appId) return { configured: false, available: false, lines: [] };
    if (inflight) return inflight;
    if (!force && lastPollAt !== null && now() - lastPollAt < intervalMs) {
      return { configured: true, available: true, skipped: true, lines: [], cursor };
    }

    lastPollAt = now();
    inflight = (async () => {
      const params = new URLSearchParams({ limit: "100" });
      if (cursor) params.set("since", cursor);
      const url = `https://deplexo.com/user/api/v1/apps/${encodeURIComponent(appId)}/logs/runtime?${params}`;
      try {
        const response = await fetchImpl(url, {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          const error = new Error(`Deplexo runtime logs returned HTTP ${response.status}`);
          error.status = response.status;
          throw error;
        }
        const body = await response.json();
        const lines = Array.isArray(body?.lines) ? body.lines : [];
        if (typeof body?.nextSince === "string" && body.nextSince) cursor = body.nextSince;
        return { configured: true, available: true, lines, cursor, checkedAt: new Date(now()).toISOString() };
      } catch (error) {
        return { configured: true, available: false, lines: [], cursor, error: error.message, status: error.status || null };
      }
    })().finally(() => { inflight = null; });
    return inflight;
  }

  return { poll, get cursor() { return cursor; } };
}
