import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActivityLog, addSecret, scrub, LIMITS } from "../src/activity.js";

const clock = (t = 1_700_000_000_000) => { const c = { t, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const mk = (o = {}) => { const c = clock(); return { c, log: new ActivityLog({ now: c.now, ...o }) }; };

test("never throws and records readable fields", () => {
  const { log } = mk();
  assert.doesNotThrow(() => log.add("app", undefined, null));
  const e = log.add("app", "playback_completed", { title: "Song", artist: "Band", bytesSent: 2048 });
  assert.equal(e.severity, "success"); assert.equal(e.status, "done"); assert.match(e.message, /Song — Band finished \(2\.0 KB\)/);
});

test("unknown events are kept, not lost", () => {
  const { log } = mk();
  const e = log.add("app", "totally_new_thing", { message: "hello there" });
  assert.ok(e); assert.equal(e.title, "Totally new thing"); assert.match(e.message, /hello there/);
});

test("secrets are masked in messages, details, errors and nested objects", () => {
  const { log } = mk();
  addSecret("supersecretvalue123");
  const err = new Error("boom supersecretvalue123");
  const e = log.add("app", "request_failed", { path: "/temporary/abcdefghijklmnop1234", error: err, nested: { token: "x", note: "Bearer abc.def.ghi" }, apiHash: "deadbeef", url: "https://h/stream/ABCDEFGHIJKLMNOP?sig=1" }, true);
  const s = JSON.stringify(e);
  for (const bad of ["supersecretvalue123", "abcdefghijklmnop1234", "abc.def.ghi", "deadbeef", "ABCDEFGHIJKLMNOP"]) assert.ok(!s.includes(bad), bad);
  assert.ok(!/at .*\(.*:\d+:\d+\)/.test(s), "no stack frames in stored event");
});

test("error severity is never downgraded (backup, cache, app)", () => {
  const { log } = mk();
  assert.equal(log.add("backup", "some_new_backup_event", { level: "error", message: "x" }).severity, "error");
  assert.equal(log.add("backup", "backup_queued", { level: "error", message: "x" }).severity, "error");
  assert.equal(log.add("cache", "promotion", { error: "SQLITE_BUSY" }, true).severity, "error");
  assert.equal(log.add("cache", "promotion", { error: "SQLITE_BUSY" }).severity, "warn", "cache event carrying an error is at least a warning");
  assert.equal(log.add("app", "search_found", { query: "q", count: 1 }, true).severity, "error", "success rule reported as an error");
});

test("repeats are grouped but still advance their process", () => {
  const { c, log } = mk();
  log.add("telegram", "startup_connecting");
  for (let i = 0; i < 3; i++) { c.tick(1000); log.add("telegram", "startup_connecting"); }
  assert.equal(log.events.length, 1); assert.equal(log.events[0].count, 4);
  const p = log.processList()[0];
  assert.equal(p.lastTs, c.t, "process timestamp follows grouped repeats");
  c.tick(1000); log.add("render", "startup_ready", { channels: 1, songs: 2 });
  assert.equal(log.processList()[0].status, "done");
});

test("recovery is only set when a matching recovery event happened", () => {
  const { log } = mk();
  const bad = log.add("telegram", "connection_warning", { attempt: 1, error: "Not connected" }, true);
  assert.notEqual(bad.recovery, "recovered");
  log.add("telegram", "connection_reconnected", { method: "watchdog" });
  assert.equal(bad.recovery, "recovered");
  assert.equal(log.add("telegram", "connection_reconnected", {}).recovery, "none", "nothing open, nothing recovered");
});

test("pruning is predictable: old routine events go on the next add, important ones stay longer", () => {
  const { c, log } = mk();
  log.add("app", "search_found", { query: "a", count: 1 });
  log.add("app", "playback_error", { title: "t" });
  c.tick(LIMITS.routineMs + 1000);
  log.add("app", "search_found", { query: "b", count: 1 });
  const titles = log.events.map((e) => e.event + ":" + (e.details.query || ""));
  assert.ok(!titles.includes("search_found:a"), "old routine event pruned");
  assert.ok(log.events.some((e) => e.event === "playback_error"), "old error still kept");
  c.tick(LIMITS.importantMs);
  log.add("app", "search_found", { query: "c", count: 1 });
  assert.ok(!log.events.some((e) => e.event === "playback_error"), "error pruned after its longer age");
});

test("count cap drops routine events first", () => {
  const { log } = mk({ max: 20 });
  log.add("app", "playback_error", { title: "keep" });
  for (let i = 0; i < 60; i++) log.add("app", "search_found", { query: "q" + i, count: 1 });
  assert.ok(log.events.length <= 20);
  assert.ok(log.events.some((e) => e.details.title === "keep"));
});

test("persistence restores open problems, processes and grouping; failures never throw", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "act-"));
  const file = path.join(dir, "a.json");
  const a = mk({ file });
  a.log.add("telegram", "connection_warning", { attempt: 1 }, true);
  a.log.add("telegram", "startup_connecting");
  a.log.persist(true);
  const b = mk({ file }); b.log.load();
  const warn = b.log.events.find((e) => e.event === "connection_warning");
  assert.ok(warn, "important event restored");
  b.log.add("telegram", "connection_reconnected", {});
  assert.equal(warn.recovery, "recovered", "open-problem state restored so recovery still works");
  assert.ok(b.log.processList().every((p) => p.status !== "running"), "no process left running after a restart");
  const bad = new ActivityLog({ file: path.join(dir, "nope", "x", "\0bad") });
  bad.add("app", "playback_error", {}); assert.doesNotThrow(() => bad.persist(true));
});

test("clear removes only log history", () => {
  const { log } = mk();
  log.add("app", "playback_error", {}); log.add("app", "search_found", { query: "x", count: 1 });
  assert.equal(log.clear({ keepImportant: true }), 1);
  assert.equal(log.events.length, 1);
  log.clear(); assert.equal(log.events.length, 0); assert.equal(log.counts().open.length, 0);
});

test("same operation reported by two layers is recorded once", () => {
  const { log } = mk();
  log.add("app", "playback_error", { title: "S", error: "x" }, true);
  log.add("telegram", "playback_error", { title: "S", error: "x" }, true);
  assert.equal(log.events.length, 1);
});

test("scrub bounds length", () => assert.ok(scrub("x ".repeat(1000)).length <= LIMITS.detailChars));
