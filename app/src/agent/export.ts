import type { EpochMs } from "../domain";
import { storedWatchRule } from "./page-watch";
import type { AgentRow } from "./store";

const iso = (at: number) => new Date(at).toISOString();
const maybeIso = (at: number | null) => (at === null ? null : iso(at));

export type ExportFile = { readonly payload: string; readonly fileName: string };

export const EXPORT_LIFETIME_MS = 24 * 60 * 60_000;
export const EXPORT_LINK_REMOVED = "[export link removed]";
const TOKEN = "gx_[A-Za-z0-9_-]{43}";
export const EXPORT_PATH = new RegExp(`^/export/([^/]+)/(${TOKEN})$`);
const EXPORT_BEARER = new RegExp(String.raw`(?:https?://[^\s<>()"']+/export/[^/\s<>()"']+/)?${TOKEN}(?![A-Za-z0-9_-])`, "g");

export function redactExportLinks(text: string): string {
  return text.replace(EXPORT_BEARER, EXPORT_LINK_REMOVED);
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function newExportToken(): string {
  return "gx_" + base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function exportTokenHash(token: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

function rows<T extends Record<string, SqlStorageValue>>(sql: SqlStorage, query: string, ...args: unknown[]): T[] {
  return sql.exec<T>(query, ...args).toArray();
}

/** One portable JSON document containing the person's remaining conversation and everything code saved for them. */
export function buildExport(sql: SqlStorage, agent: AgentRow, now: EpochMs): ExportFile {
  const chat = rows<{ role: string; text: string; at: number }>(sql, "SELECT role, text, at FROM turn ORDER BY seq").map((r) => ({
    role: r.role,
    at: iso(r.at),
    text: r.text,
  }));
  const notes = rows<{ text: string; created_at: number }>(sql, "SELECT text, created_at FROM memory_note ORDER BY id").map((r) => ({
    text: r.text,
    createdAt: iso(r.created_at),
  }));
  const reminders = rows<{
    key: string; kind: string; origin: string; note: string; due_at: number; status: string; repeat: string | number | null; repeat_anchor: string | null;
    time_zone: string | null; created_at: number; closed_at: number | null;
  }>(sql, "SELECT key, kind, origin, note, due_at, status, repeat, repeat_anchor, time_zone, created_at, closed_at FROM wakeup ORDER BY id").map((r) => ({
    key: r.key,
    kind: r.kind,
    origin: r.origin,
    note: r.note,
    dueAt: iso(r.due_at),
    status: r.status,
    repeat: r.repeat,
    repeatAnchor: r.repeat_anchor,
    ...(r.time_zone === null ? {} : { timeZone: r.time_zone }),
    createdAt: iso(r.created_at),
    closedAt: maybeIso(r.closed_at),
  }));
  const facts = rows<{ task_id: number; kind: string; ref: string; detail: string; completes: number; person_decision: number; at: number }>(
    sql,
    "SELECT task_id, kind, ref, detail, completes, person_decision, at FROM task_fact ORDER BY id",
  );
  const watches = rows<{
    key: string; url: string; rule: string; end_at: number; next_at: number; checked_at: number | null;
    last_value: string | null; failures: number; closed_at: number | null;
  }>(sql, "SELECT key, url, rule, end_at, next_at, checked_at, last_value, failures, closed_at FROM page_watch ORDER BY id").map((r) => ({
    key: r.key,
    url: r.url,
    ...storedWatchRule(r.rule),
    endAt: iso(r.end_at),
    nextAt: r.closed_at === null ? iso(r.next_at) : null,
    checkedAt: maybeIso(r.checked_at),
    lastValue: r.last_value === null ? null : JSON.parse(r.last_value),
    consecutiveFailures: r.failures,
    closedAt: maybeIso(r.closed_at),
  }));
  const tasks = rows<{ id: number; ref: string; kind: string; title: string; status: string; opened_at: number; touched_at: number; closed_at: number | null }>(
    sql,
    "SELECT id, ref, kind, title, status, opened_at, touched_at, closed_at FROM task ORDER BY id",
  ).map((t) => ({
    ref: t.ref,
    kind: t.kind,
    title: t.title,
    status: t.status,
    openedAt: iso(t.opened_at),
    touchedAt: iso(t.touched_at),
    closedAt: maybeIso(t.closed_at),
    facts: facts.filter((f) => f.task_id === t.id).map((f) => {
      const detail: unknown = JSON.parse(f.detail);
      return {
        kind: f.kind,
        ref: f.ref,
        detail,
        completes: f.completes === 1,
        personDecision: f.person_decision === 1,
        at: iso(f.at),
      };
    }),
  }));
  const memory = sql.exec<{ summary: string; through_turn_seq: number; updated_at: number }>("SELECT summary, through_turn_seq, updated_at FROM memory").one();
  const exportedAt = iso(now);
  const payload = JSON.stringify(
    {
      format: "giraffe-personal-data-export",
      version: 1,
      exportedAt,
      person: { channel: agent.identity.channel, channelUserId: agent.identity.channelUserId },
      settings: { language: agent.language, timeZone: agent.tz, dailyCheckin: agent.checkinLocal },
      memory: { summary: memory.summary, throughTurnSeq: memory.through_turn_seq, updatedAt: memory.updated_at === 0 ? null : iso(memory.updated_at) },
      notes,
      reminders,
      watches,
      tasks,
      chat,
    },
    null,
    2,
  );
  return { payload, fileName: `giraffe-export-${exportedAt.slice(0, 10)}.json` };
}
