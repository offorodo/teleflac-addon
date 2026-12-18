// Telegram error classification. FloodWait is never retried early: the exact server-provided period is honoured.
export class FloodWait extends Error {
  constructor(seconds) { super(`FloodWait: Telegram asks to wait ${seconds}s`); this.name = "FloodWait"; this.seconds = Number(seconds) || 0; }
}
export class BackupError extends Error {
  /** kind: "permanent" (this job can never succeed), "channel" (destination or permission problem: pause everything). */
  constructor(code, message, kind = "permanent") { super(message || code); this.name = "BackupError"; this.code = code; this.kind = kind; }
}
const CHANNEL_CODES = /CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|CHANNEL_PRIVATE|USER_BANNED_IN_CHANNEL|CHAT_SEND_MEDIA_FORBIDDEN|CHANNEL_INVALID|PEER_ID_INVALID|CHAT_RESTRICTED/;
const PERMANENT_CODES = /MESSAGE_ID_INVALID|MESSAGE_EMPTY|MEDIA_EMPTY|FILE_REFERENCE_INVALID_PERMANENT|CHAT_FORWARDS_RESTRICTED|DOCUMENT_INVALID/;

/** { kind: "flood", seconds } | { kind: "permanent"|"channel", code } | { kind: "transient" } */
export function classify(e) {
  if (e instanceof FloodWait) return { kind: "flood", seconds: e.seconds };
  if (e instanceof BackupError) return { kind: e.kind, code: e.code };
  const msg = String(e?.errorMessage || e?.message || "");
  if (typeof e?.seconds === "number" && /FLOOD|SLOWMODE_WAIT/i.test(msg + (e?.constructor?.name || ""))) return { kind: "flood", seconds: e.seconds };
  const m = /(?:FLOOD_WAIT|SLOWMODE_WAIT|FLOOD_PREMIUM_WAIT)_?(\d+)/.exec(msg);
  if (m) return { kind: "flood", seconds: Number(m[1]) };
  if (CHANNEL_CODES.test(msg)) return { kind: "channel", code: (CHANNEL_CODES.exec(msg) || [])[0] };
  if (PERMANENT_CODES.test(msg)) return { kind: "permanent", code: (PERMANENT_CODES.exec(msg) || [])[0] };
  return { kind: "transient" };
}
