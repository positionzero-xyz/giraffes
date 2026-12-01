import { parseWakeupKey, type AgentEvent, type WakeupKey } from "../domain";

export const CHAT_COMMANDS = {
  connect: "/connect",
  erase: "/erase",
  export: "/export",
  forget: "/forget",
  key: "/key",
  memory: "/memory",
  new: "/new",
  compact: "/compact",
  stop: "/stop",
  plan: "/plan",
} as const;

export type Command =
  | { readonly kind: "claude" }
  | { readonly kind: "claude_remove" }
  | { readonly kind: "key" }
  | { readonly kind: "key_remove" }
  | { readonly kind: "connections" }
  | { readonly kind: "connection_checkins"; readonly on: boolean }
  | { readonly kind: "connection_change"; readonly change: "pause" | "resume" | "revoke"; readonly id: string }
  | { readonly kind: "key_cap"; readonly usd: number }
  | { readonly kind: "key_backup"; readonly on: boolean }
  | { readonly kind: "pasted_key" }
  | { readonly kind: "withheld_secret" }
  | { readonly kind: "plan" }
  | { readonly kind: "feedback"; readonly submitted: boolean }
  | { readonly kind: "export" }
  | { readonly kind: "new_conversation" }
  | { readonly kind: "compact" }
  | { readonly kind: "stop" }
  | { readonly kind: "memory" }
  | { readonly kind: "memory_next" }
  | { readonly kind: "status" }
  | { readonly kind: "watch_list" }
  | { readonly kind: "watch_stop"; readonly key: WakeupKey }
  | { readonly kind: "invite" }
  | { readonly kind: "join"; readonly code: string }
  | { readonly kind: "leave" }
  | { readonly kind: "undo" }
  | { readonly kind: "retry" };

const EXACT: ReadonlyMap<string, Command> = new Map<string, Command>([
  ["/claude", { kind: "claude" }],
  [CHAT_COMMANDS.connect, { kind: "claude" }],
  [CHAT_COMMANDS.plan, { kind: "plan" }],
  ["/invite", { kind: "invite" }],
  ["/leave", { kind: "leave" }],
  [CHAT_COMMANDS.export, { kind: "export" }],
  [CHAT_COMMANDS.new, { kind: "new_conversation" }],
  [CHAT_COMMANDS.compact, { kind: "compact" }],
  [CHAT_COMMANDS.stop, { kind: "stop" }],
]);

const KEY: ReadonlyMap<string, Command> = new Map<string, Command>([
  ["/claude remove", { kind: "claude_remove" }],
  [CHAT_COMMANDS.key, { kind: "key" }],
  ["/key remove", { kind: "key_remove" }],
  ["/accounts", { kind: "connections" }],
  ["/accounts checkins on", { kind: "connection_checkins", on: true }],
  ["/accounts checkins off", { kind: "connection_checkins", on: false }],
  ["/key backup on", { kind: "key_backup", on: true }],
  ["/key backup off", { kind: "key_backup", on: false }],
  [CHAT_COMMANDS.memory, { kind: "memory" }],
  [`${CHAT_COMMANDS.memory} next`, { kind: "memory_next" }],
]);

export function commandText(e: AgentEvent): string | null {
  return e.kind === "message" && !e.edited && e.media === undefined && e.unreadable === undefined ? e.text : null;
}

export function commandOf(e: AgentEvent): Command | null {
  if (e.kind !== "message") return null;
  if (e.redacted === "withheld") return { kind: "withheld_secret" };
  if (e.redacted === "key_only") return { kind: "pasted_key" };
  const input = commandText(e);
  if (input === null || e.redacted) return null;
  const trimmed = input.trim();
  const feedback = /^\/feedback(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (feedback) return { kind: "feedback", submitted: feedback[1] !== undefined };
  const text = trimmed.replace(/\s+/g, " ");
  if (/^(?:\/status|status|what's my status|whats my status|my status|สถานะ|เช็คสถานะ)\??$/i.test(text)) return { kind: "status" };
  const lower = text.toLowerCase();
  const connection = lower.match(/^\/accounts (pause|resume|revoke) ([0-9a-f-]{36})$/);
  if (connection && (connection[1] === "pause" || connection[1] === "resume" || connection[1] === "revoke")) {
    return { kind: "connection_change", change: connection[1], id: connection[2] };
  }
  if (lower === "/watch") return { kind: "watch_list" };
  if (lower.startsWith("/watch stop ")) {
    const key = parseWakeupKey(lower.slice("/watch stop ".length));
    if (key !== null) return { kind: "watch_stop", key };
  }
  if (lower === "/undo" || lower === "undo" || lower === "undo that" || lower === "ยกเลิกเมื่อกี้") return { kind: "undo" };
  if (lower === "/retry") return { kind: "retry" };
  const join = text.match(/^\/join ([A-Za-z0-9]{4,16})$/);
  const cap = text.match(/^\/key cap \$?(\d{1,4}(?:\.\d{1,2})?)$/);
  return EXACT.get(text) ?? KEY.get(lower) ?? (join ? { kind: "join", code: join[1].toUpperCase() } : cap ? { kind: "key_cap", usd: Number(cap[1]) } : null);
}
