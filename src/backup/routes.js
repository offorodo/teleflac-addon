// Admin API for the Backup & recovery tab. Mounted behind the same secret guard as the other /admin routes.
// Destructive actions need an explicit confirmation field in the request body.
export function mountBackupRoutes(app, { guard, getService }) {
  const wrap = (fn) => async (req, res) => {
    res.set("Cache-Control", "no-store");
    const svc = getService();
    if (!svc) return res.status(503).json({ error: "Backup service is still starting (Telegram must connect first)." });
    try { await fn(svc, req, res); }
    catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : "Backup request failed", code: e.code }); }
  };
  const base = "/:secret/admin/backup";
  app.get(`${base}/status`, guard, wrap((s, _q, res) => res.json(s.status())));
  app.get(`${base}/activity`, guard, wrap((s, req, res) => res.json({ events: s.activity(Math.min(300, Number(req.query.limit) || 100), req.query.level === "error" ? "error" : req.query.level === "warn" ? "warn" : null) })));
  app.post(`${base}/config`, guard, wrap(async (s, req, res) => res.json({ config: await s.configure(req.body || {}, { confirm: req.body?.confirm === true }) })));
  app.post(`${base}/scan`, guard, wrap((s, req, res) => res.status(202).json(s.startScan({ restart: req.body?.restart === true }))));
  app.post(`${base}/compare`, guard, wrap((s, _q, res) => res.status(202).json(s.startComparison())));
  app.post(`${base}/pause`, guard, wrap(async (s, _q, res) => res.json(await s.setPaused(true))));
  app.post(`${base}/resume`, guard, wrap(async (s, _q, res) => res.json(await s.setPaused(false))));
  app.post(`${base}/retry-failed`, guard, wrap((s, _q, res) => res.json(s.retryFailed())));
  app.post(`${base}/snapshot`, guard, wrap(async (s, _q, res) => { await s.snapshotNow(); res.status(201).json({ ok: true }); }));
  app.post(`${base}/restore`, guard, wrap(async (s, req, res) => res.json(await s.restore({ confirm: req.body?.confirm }))));
  app.post(`${base}/reset`, guard, wrap((s, req, res) => res.json(s.resetArchiveIndex({ confirm: req.body?.confirm }))));
}
