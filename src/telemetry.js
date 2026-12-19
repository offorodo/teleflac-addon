// Provider telemetry for the TeleFLAC dashboard.
//
// Everything here concerns PROVIDER-reported usage (Render and Deplexo APIs). Local audio-delivery
// counters live in app.js and are never an input to anything in this file.
//
// Rules this module enforces:
//  * A metric is either a validated provider value or it is unavailable with a reason. There is no
//    "fall back to a local counter" path and no zero-by-default.
//  * A well-formed empty response is NOT a zero. Only an explicit provider value of 0 is a zero.
//  * Cumulative snapshots are never summed. Instances are never double counted.
//  * Secrets never appear in returned data, errors, or logs.

export const DECIMAL = 1000;
const UNIT_BYTES = {
  b: 1, byte: 1, bytes: 1,
  kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12,
  kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4,
};

export class ProviderError extends Error {
  /** code: auth | forbidden | rate_limited | timeout | network | http | malformed | missing | not_configured | unmapped */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
    Object.assign(this, extra);
  }
}

/** Convert a provider value+unit to bytes. Unknown units are an error, never a guess. */
export function toBytes(value, unit) {
  const n = Number(value);
  if (typeof value === "boolean" || value === null || value === "" || !Number.isFinite(n) || n < 0) {
    throw new ProviderError("malformed", `Invalid byte value: ${JSON.stringify(value)}`);
  }
  const factor = UNIT_BYTES[String(unit ?? "").trim().toLowerCase()];
  if (!factor) throw new ProviderError("malformed", `Unknown data unit: ${JSON.stringify(unit)}`);
  return n * factor;
}

export const percentOf = (used, limit) => (Number.isFinite(used) && Number.isFinite(limit) && limit > 0 ? (used / limit) * 100 : null);

// ---------------------------------------------------------------------------------------------
// Render: parsing
// ---------------------------------------------------------------------------------------------

/**
 * Validate a Render metrics response into series. Accepts the REST shape (an array of
 * {labels:[{field,value}], unit, values:[{timestamp,value}]}) and the same series wrapped as
 * {metrics:[{type, data:[...series]}]}. Anything else is malformed.
 */
export function parseRenderSeries(body) {
  let raw;
  if (Array.isArray(body)) raw = body;
  else if (body && Array.isArray(body.metrics)) {
    raw = [];
    for (const m of body.metrics) {
      if (!m || !Array.isArray(m.data)) throw new ProviderError("malformed", "Render metrics response has an entry without a data array");
      raw.push(...m.data);
    }
  } else throw new ProviderError("malformed", "Render metrics response is not a list of series");
  return raw.map((s, i) => {
    if (!s || typeof s !== "object" || !Array.isArray(s.values) || typeof s.unit !== "string" || !Array.isArray(s.labels ?? [])) {
      throw new ProviderError("malformed", `Render series ${i} is missing labels, unit or values`);
    }
    const labels = {};
    for (const l of s.labels ?? []) if (l && typeof l.field === "string") labels[l.field] = String(l.value);
    const points = s.values.map((p, j) => {
      const t = Date.parse(p?.timestamp);
      const v = Number(p?.value);
      if (!Number.isFinite(t) || typeof p?.value === "boolean" || p?.value === null || !Number.isFinite(v)) {
        throw new ProviderError("malformed", `Render series ${i} point ${j} has an invalid timestamp or value`);
      }
      return { t, v };
    });
    points.sort((a, b) => a.t - b.t);
    return { labels, unit: s.unit, points };
  });
}

const labelKey = (labels) => Object.keys(labels).sort().map((k) => `${k}=${labels[k]}`).join("&");

/** Interval series are not monotonic; a long strictly rising series is a running total. */
function looksCumulative(points) {
  if (points.length < 10) return false;
  for (let i = 1; i < points.length; i++) if (!(points[i].v > points[i - 1].v)) return false;
  return true;
}

/**
 * Monthly outbound bandwidth for ONE Render resource (service). Values are per-interval amounts:
 * they are de-duplicated by (series labels, timestamp) and summed. This is service-level usage; it
 * is not the workspace billing meter, and Render only retains metrics for a limited time
 * (7 days Hobby / 14 Pro / 30 Scale), so `possiblyPartial` flags a first sample later than period start.
 */
export function normalizeRenderBandwidth(body, { resourceId, periodStart, periodEnd }) {
  const all = parseRenderSeries(body).filter((s) => !s.labels.resource || s.labels.resource === resourceId);
  if (!all.length) throw new ProviderError("missing", "Render returned no bandwidth series for this service in the period");
  const seen = new Map();
  let first = Infinity, last = -Infinity;
  for (const s of all) {
    if (looksCumulative(s.points)) throw new ProviderError("malformed", "Render bandwidth series looks cumulative; refusing to sum running totals");
    const key = labelKey(s.labels);
    for (const p of s.points) {
      if (p.t < periodStart.getTime() || p.t > periodEnd.getTime()) continue;
      seen.set(`${key}@${p.t}`, toBytes(p.v, s.unit));
      first = Math.min(first, p.t); last = Math.max(last, p.t);
    }
  }
  if (!seen.size) throw new ProviderError("missing", "Render returned no bandwidth samples inside the reporting period");
  let bytes = 0;
  for (const v of seen.values()) bytes += v;
  return {
    bytes, points: seen.size, seriesCount: all.length,
    firstPointAt: new Date(first).toISOString(), lastPointAt: new Date(last).toISOString(),
    // Hourly samples with no traffic are omitted by Render, so allow a day before calling it partial.
    possiblyPartial: first - periodStart.getTime() > 24 * 3600 * 1000,
    unitsSeen: [...new Set(all.map((s) => s.unit))],
  };
}

/**
 * Latest CPU or memory reading per LIVE instance, summed over live instances.
 * Render returns one series per instance, and during a rollover an old instance's series ends a few
 * minutes before the new one's. An instance is live when its newest sample is within `liveWindowMs`
 * of the newest sample of any instance; terminated instances are excluded, never summed.
 */
export function normalizeRenderResource(usageBody, limitBody, { kind, resourceId, liveWindowMs }) {
  const filt = (b) => parseRenderSeries(b).filter((s) => !s.labels.resource || s.labels.resource === resourceId);
  const usage = filt(usageBody), limit = filt(limitBody);
  const unitOk = (u) => (kind === "cpu" ? u.toLowerCase() === "cpu" : u.toLowerCase() in UNIT_BYTES);
  const convert = (v, u) => {
    if (!unitOk(u)) throw new ProviderError("malformed", `Unexpected ${kind} unit: ${JSON.stringify(u)}`);
    return kind === "cpu" ? v : toBytes(v, u);
  };
  const latest = (series) => {
    const byInstance = new Map();
    for (const s of series) {
      const id = s.labels.instance ?? "_";
      const p = s.points[s.points.length - 1];
      if (!p) continue;
      const cur = byInstance.get(id);
      if (!cur || p.t > cur.t) byInstance.set(id, { t: p.t, v: convert(p.v, s.unit) });
    }
    return byInstance;
  };
  const u = latest(usage), l = latest(limit);
  if (!u.size) throw new ProviderError("missing", `Render returned no ${kind} usage samples`);
  const newest = Math.max(...[...u.values()].map((x) => x.t));
  const instances = [];
  for (const [id, x] of u) {
    if (newest - x.t > liveWindowMs) continue; // terminated / replaced instance
    instances.push({ instance: id, used: x.v, limit: l.get(id)?.v ?? null, sampleAt: new Date(x.t).toISOString() });
  }
  const used = instances.reduce((a, i) => a + i.used, 0);
  const limitKnown = instances.every((i) => i.limit != null && i.limit > 0);
  const limitTotal = limitKnown ? instances.reduce((a, i) => a + i.limit, 0) : null;
  return {
    used, limit: limitTotal, percent: percentOf(used, limitTotal), unit: kind === "cpu" ? "cores" : "bytes",
    instances, liveInstanceCount: instances.length, sampleAt: new Date(newest).toISOString(),
    limitError: limitKnown ? null : "Render did not return a limit for every live instance",
  };
}

// ---------------------------------------------------------------------------------------------
// Deplexo: path-mapped normalization
// ---------------------------------------------------------------------------------------------
//
// Deplexo does not document these response fields. The map below was taken from real
// /apps/{id}/live-stats responses (2026-12-17). Each metric is read ONLY from the exact path listed.
// /usage returns netMonthlyBytes: 0 with no monthly meter, so monthly traffic comes from live-stats
// and is app-level. The API returns no bandwidth allowance and no CPU limit: those are configured.
// cpuPct is read as vCPU (it matches the vCPU figure on Deplexo's own dashboard).
//
// An entry looks like:  { path: "dot.separated.path", unit: "bytes" }  or  { path, unitPath: "other.path" }
// For CPU "unit" may be "cores" (used/limit in cores). Paths are verified against real responses.
export const DEPLEXO_FIELD_MAP = {
  usage: { bandwidthUsed: { path: "netMonthlyBytes", unit: "bytes" }, bandwidthAllowance: null, periodStart: null, periodEnd: null },
  liveStats: {
    cpuUsed: { path: "cpuPct", unit: "cores" }, cpuLimit: null,
    memoryUsed: { path: "memBytes", unit: "bytes" }, memoryLimit: { path: "memLimitBytes", unit: "bytes" },
    status: { path: "status" }, sampleAt: null,
  },
};

const getPath = (obj, path) => String(path).split(".").reduce((o, k) => (o != null && typeof o === "object" ? o[k] : undefined), obj);

function readMapped(raw, entry, what) {
  if (!entry) throw new ProviderError("unmapped", `Deplexo ${what} field is not mapped yet (response schema unverified)`);
  const value = getPath(raw, entry.path);
  if (value === undefined || value === null) throw new ProviderError("missing", `Deplexo response has no value at "${entry.path}" for ${what}`);
  const unit = entry.unit ?? (entry.unitPath ? getPath(raw, entry.unitPath) : undefined);
  return { value, unit };
}

const mappedBytes = (raw, entry, what) => {
  const { value, unit } = readMapped(raw, entry, what);
  return toBytes(value, unit);
};
const mappedNumber = (raw, entry, what) => {
  const { value } = readMapped(raw, entry, what);
  const n = Number(value);
  if (typeof value === "boolean" || value === "" || !Number.isFinite(n) || n < 0) throw new ProviderError("malformed", `Deplexo ${what} is not a valid number`);
  return n;
};

export function normalizeDeplexoUsage(raw, map = DEPLEXO_FIELD_MAP.usage) {
  if (raw == null || typeof raw !== "object") throw new ProviderError("malformed", "Deplexo /usage did not return a JSON object");
  const used = mappedBytes(raw, map.bandwidthUsed, "bandwidth used");
  let allowance = null, allowanceError = null;
  try { allowance = mappedBytes(raw, map.bandwidthAllowance, "bandwidth allowance"); } catch (e) { allowanceError = e.message; }
  const optional = (entry, what) => { try { return String(readMapped(raw, entry, what).value); } catch { return null; } };
  return {
    bandwidthUsedBytes: used, bandwidthAllowanceBytes: allowance, allowanceError,
    remainingBytes: allowance == null ? null : Math.max(0, allowance - used),
    percent: percentOf(used, allowance),
    periodStart: optional(map.periodStart, "period start"), periodEnd: optional(map.periodEnd, "period end"),
  };
}

export function normalizeDeplexoLive(raw, map = DEPLEXO_FIELD_MAP.liveStats) {
  if (raw == null || typeof raw !== "object") throw new ProviderError("malformed", "Deplexo live-stats did not return a JSON object");
  const result = { cpu: null, memory: null, cpuError: null, memoryError: null, status: null, sampleAt: null };
  try {
    const used = mappedNumber(raw, map.cpuUsed, "CPU used");
    let limit = null;
    try { limit = mappedNumber(raw, map.cpuLimit, "CPU limit"); } catch (e) { result.cpuError = e.message; }
    result.cpu = { used, limit, percent: percentOf(used, limit), unit: map.cpuUsed.unit ?? null };
  } catch (e) { result.cpuError = e.message; }
  try {
    const used = mappedBytes(raw, map.memoryUsed, "memory used");
    let limit = null;
    try { limit = mappedBytes(raw, map.memoryLimit, "memory limit"); } catch (e) { result.memoryError = e.message; }
    result.memory = { used, limit, percent: percentOf(used, limit) };
  } catch (e) { result.memoryError = e.message; }
  try { result.status = String(readMapped(raw, map.status, "status").value); } catch { /* optional */ }
  try { result.sampleAt = String(readMapped(raw, map.sampleAt, "sample time").value); } catch { /* optional */ }
  if (!result.cpu && !result.memory) {
    throw new ProviderError(result.cpuError?.includes("not mapped") ? "unmapped" : "missing", `${result.cpuError}; ${result.memoryError}`);
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// HTTP helper with error classification
// ---------------------------------------------------------------------------------------------

export async function providerGet(url, { headers, timeoutMs = 8000, fetchImpl = globalThis.fetch, provider = "provider" }) {
  let response;
  try {
    response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") throw new ProviderError("timeout", `${provider} did not respond within ${Math.round(timeoutMs / 1000)}s`);
    throw new ProviderError("network", `Could not reach ${provider}`);
  }
  if (!response.ok) {
    const status = response.status;
    const retry = Number(response.headers?.get?.("retry-after"));
    if (status === 400) {
      let detail = "";
      try { detail = String((await response.json())?.message ?? "").slice(0, 200); } catch { /* no readable body */ }
      for (const h of Object.values(headers ?? {})) detail = detail.split(String(h).replace(/^Bearer /, "")).join("[redacted]");
      throw new ProviderError("http", `${provider} returned HTTP 400${detail ? ": " + detail : ""}`, { status });
    }
    if (status === 401) throw new ProviderError("auth", `${provider} rejected the API key (HTTP 401)`, { status });
    if (status === 403) throw new ProviderError("forbidden", `${provider} denied access: the API key lacks permission (HTTP 403)`, { status });
    if (status === 429) throw new ProviderError("rate_limited", `${provider} rate limit reached (HTTP 429)`, { status, retryAfterSec: Number.isFinite(retry) && retry > 0 ? retry : 60 });
    throw new ProviderError("http", `${provider} returned HTTP ${status}`, { status });
  }
  try {
    return await response.json();
  } catch {
    throw new ProviderError("malformed", `${provider} returned a response that is not valid JSON`);
  }
}

// ---------------------------------------------------------------------------------------------
// Render fetchers
// ---------------------------------------------------------------------------------------------

const RENDER = "https://api.render.com/v1/metrics/";

export function renderMonthWindow(now = new Date()) {
  return { periodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), periodEnd: now };
}

export function createRenderFetchers({ token, serviceId, allowanceBytes, fetchImpl, now = () => new Date(), resolutionSec = 60 }) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const get = (metric, params) => providerGet(RENDER + metric + "?" + new URLSearchParams({ resource: serviceId, ...params }), { headers, fetchImpl, provider: "Render", timeoutMs: 8000 });
  return {
    async bandwidth() {
      const { periodStart, periodEnd } = renderMonthWindow(now());
      // Render rejects a startTime more than 30 days back, which the 31st of a month would otherwise hit.
      const queryStart = new Date(Math.max(periodStart.getTime(), periodEnd.getTime() - (30 * 24 * 3600 - 300) * 1000));
      const body = await get("bandwidth", { startTime: queryStart.toISOString(), endTime: periodEnd.toISOString() });
      const r = normalizeRenderBandwidth(body, { resourceId: serviceId, periodStart, periodEnd });
      return {
        ...r, scope: "service", scopeLabel: "This Render service only (not the whole workspace)",
        periodStart: periodStart.toISOString(), periodEnd: periodEnd.toISOString(), periodLabel: "Calendar month (UTC)",
        allowanceBytes, allowanceSource: "configured plan allowance (Render API does not report it)",
        percent: percentOf(r.bytes, allowanceBytes),
      };
    },
    async resources() {
      const end = now(), start = new Date(end.getTime() - 15 * 60 * 1000);
      const q = { startTime: start.toISOString(), endTime: end.toISOString(), resolutionSeconds: String(resolutionSec) };
      const [cpu, cpuLimit, mem, memLimit] = await Promise.all([get("cpu", q), get("cpu-limit", q), get("memory", q), get("memory-limit", q)]);
      const liveWindowMs = resolutionSec * 3 * 1000;
      const out = { scope: "service" };
      const errors = {};
      for (const [kind, a, b] of [["cpu", cpu, cpuLimit], ["memory", mem, memLimit]]) {
        try { out[kind] = normalizeRenderResource(a, b, { kind, resourceId: serviceId, liveWindowMs }); } catch (e) { errors[kind] = e.message; }
      }
      if (!out.cpu && !out.memory) throw new ProviderError("missing", Object.values(errors).join("; "));
      return { ...out, errors };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Deplexo fetchers
// ---------------------------------------------------------------------------------------------

const DEPLEXO = "https://deplexo.com/user/api/v1";

export function createDeplexoFetchers({ token, appId, fetchImpl, map = DEPLEXO_FIELD_MAP, onRaw, allowanceBytes = 100 * 1024 ** 3, cpuLimitCores = 0.25 }) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const get = (path) => providerGet(DEPLEXO + path, { headers, fetchImpl, provider: "Deplexo", timeoutMs: 15000 });
  // Usage and live-resource snapshots are both derived from the same verified live-stats
  // response. Share the request and a very short result window so parallel dashboard
  // panels never issue duplicate calls for the same app.
  let liveStatsInflight = null;
  let liveStatsValue = null;
  let liveStatsAt = 0;
  const liveStats = async ({ force = false } = {}) => {
    if (!force && liveStatsValue !== null && Date.now() - liveStatsAt < 1000) return liveStatsValue;
    if (liveStatsInflight) return liveStatsInflight;
    liveStatsInflight = get(`/apps/${encodeURIComponent(appId)}/live-stats`)
      .then((raw) => {
        liveStatsValue = raw;
        liveStatsAt = Date.now();
        return raw;
      })
      .finally(() => { liveStatsInflight = null; });
    return liveStatsInflight;
  };
  return {
    async usage() {
      const raw = await liveStats();
      if (raw?.netMonthlyAvailable !== true) throw new ProviderError("missing", "Deplexo did not report monthly traffic for this app (netMonthlyAvailable is not true)");
      const r = normalizeDeplexoUsage(raw, map.usage);
      return {
        ...r, scope: "app", bandwidthAllowanceBytes: allowanceBytes, allowanceError: null,
        allowanceSource: "configured plan allowance (Deplexo API does not report it)",
        remainingBytes: Math.max(0, allowanceBytes - r.bandwidthUsedBytes), percent: percentOf(r.bandwidthUsedBytes, allowanceBytes),
      };
    },
    async live() {
      const raw = await liveStats();
      onRaw?.("liveStats", raw);
      const r = normalizeDeplexoLive(raw, map.liveStats);
      if (r.cpu && !map.liveStats.cpuLimit) {
        r.cpu.limit = cpuLimitCores; r.cpu.percent = percentOf(r.cpu.used, cpuLimitCores);
        r.cpu.limitSource = "configured"; r.cpuError = null;
      }
      return r;
    },
    /** For the diagnostic endpoint only: fetch raw bodies, redact, never normalize. */
    async probe() {
      const out = {};
      for (const [name, path] of [["usage", "/usage"], ["usageTimeseries", "/usage/timeseries"], ["liveStats", `/apps/${encodeURIComponent(appId)}/live-stats`]]) {
        try { out[name] = { ok: true, body: redact(await get(path)) }; }
        catch (e) { out[name] = { ok: false, code: e.code || "error", error: e.message }; }
      }
      return out;
    },
  };
}

const SECRET_KEY = /token|secret|key|authorization|password|cookie|session/i;
/** Deep-copy JSON with secret-looking keys masked and big arrays truncated. */
export function redact(value, depth = 0) {
  if (depth > 12) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) ? "[redacted]" : redact(v, depth + 1)]));
  return value;
}

// ---------------------------------------------------------------------------------------------
// Sync manager: single-flight, cached, never replaces a good value with a failure
// ---------------------------------------------------------------------------------------------

/**
 * status: not_configured | pending | ok | stale | unavailable
 *   ok          latest value is from a successful sync within `staleMs`
 *   stale       a previous good value is kept, but the latest sync failed or is older than `staleMs`
 *   unavailable no good value has ever been obtained (value is null)
 */
export function createSync({ name, fetchFn, configured = true, notConfigured = "Not configured", ttlMs = 60_000, staleMs = 5 * 60_000, now = () => Date.now() }) {
  const st = { value: null, lastSuccessAt: null, lastAttemptAt: null, error: null, inflight: null, blockedUntil: 0 };

  const run = () => {
    st.lastAttemptAt = now();
    st.inflight = (async () => {
      try {
        st.value = await fetchFn();
        st.lastSuccessAt = now();
        st.error = null;
      } catch (e) {
        const known = e instanceof ProviderError;
        st.error = { code: known ? e.code : "error", message: known ? e.message : "Unexpected error while syncing", at: now() };
        if (known && e.retryAfterSec) st.blockedUntil = now() + e.retryAfterSec * 1000;
      } finally { st.inflight = null; }
    })();
    return st.inflight;
  };

  const snapshot = () => {
    if (!configured) return { name, status: "not_configured", value: null, lastSuccessAt: null, lastAttemptAt: null, error: { code: "not_configured", message: notConfigured }, refreshing: false };
    const ageMs = st.lastSuccessAt == null ? null : now() - st.lastSuccessAt;
    let status;
    if (st.value == null) status = st.error ? "unavailable" : "pending";
    else status = !st.error && ageMs <= staleMs ? "ok" : "stale";
    return {
      name, status, value: st.value,
      lastSuccessAt: st.lastSuccessAt == null ? null : new Date(st.lastSuccessAt).toISOString(),
      lastAttemptAt: st.lastAttemptAt == null ? null : new Date(st.lastAttemptAt).toISOString(),
      ageMs, error: st.error ? { code: st.error.code, message: st.error.message, at: new Date(st.error.at).toISOString() } : null,
      refreshing: Boolean(st.inflight), retryAfterAt: st.blockedUntil > now() ? new Date(st.blockedUntil).toISOString() : null,
    };
  };

  /** Start a refresh if due (or forced), without ever starting a second concurrent one. */
  const refresh = ({ force = false } = {}) => {
    if (!configured) return Promise.resolve();
    if (st.inflight) return st.inflight;
    if (st.blockedUntil > now()) return Promise.resolve(); // honour Retry-After even on manual refresh
    if (!force && st.lastAttemptAt != null && now() - st.lastAttemptAt < ttlMs) return Promise.resolve();
    return run();
  };

  /** Dashboard read: kicks a refresh, waits at most `waitMs`, returns whatever is known. */
  const read = async ({ force = false, waitMs = 0 } = {}) => {
    const p = refresh({ force });
    // Only wait when there is nothing to show yet (or the person forced a refresh); never block on a refresh of data we already have.
    if (waitMs > 0 && st.inflight && (force || st.value == null)) await Promise.race([p, new Promise((r) => setTimeout(r, waitMs))]);
    return snapshot();
  };

  return { read, refresh, snapshot, name };
}
/** Field paths and types of a provider response, for mapping it from the logs. String values are never included. */
export function describeShape(value, path = "", out = [], depth = 0) {
  if (out.length >= 80 || depth > 8) return out;
  if (Array.isArray(value)) { out.push(`${path}:array(${value.length})`); if (value.length) describeShape(value[0], path + ".0", out, depth + 1); }
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) describeShape(SECRET_KEY.test(k) ? "[redacted]" : v, path ? `${path}.${k}` : k, out, depth + 1);
  else out.push(`${path}:${value === null ? "null" : typeof value === "number" ? "number=" + value : typeof value}`);
  return out;
}
