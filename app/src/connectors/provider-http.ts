import { z } from "zod";
import { readBody } from "../body";

export type ProviderConnection = Readonly<{ fetch: typeof fetch; accessToken: string }>;

export const providerId = z.string().min(1).max(512).refine(
  (value) => value.isWellFormed() && !/[\s\x00-\x1f\x7f]/.test(value) && value !== "." && value !== "..",
);
export const entityTag = z.string().max(1024).regex(/^(?:W\/)?"[\x21\x23-\x7e]+"$/);
export const instant = z.iso.datetime({ offset: true }).refine(
  (value) => /T\d{2}:\d{2}:\d{2}/.test(value) && Number.isFinite(Date.parse(value)),
);
export const dateWindow = z.object({ start: instant, end: instant }).refine(
  ({ start, end }) => Date.parse(start) < Date.parse(end),
);
export type DateWindow = z.infer<typeof dateWindow>;
export const availabilityWindow = dateWindow.refine(({ start, end }) => Date.parse(end) - Date.parse(start) <= 31 * 86_400_000);
export const listWindow = dateWindow.refine(({ start, end }) => Date.parse(end) - Date.parse(start) <= 366 * 86_400_000);
const eventTitle = z.string().min(1).max(512);
export const eventDraft = z.object({ title: eventTitle, time: dateWindow });
export type EventDraft = z.infer<typeof eventDraft>;
export const eventChanges = eventDraft.partial().refine(({ title, time }) => title !== undefined || time !== undefined);
export type EventChanges = z.infer<typeof eventChanges>;
export type CalendarEvent = {
  id: string;
  title: string;
  version: string | null;
  time: { kind: "timed"; start: string; end: string }
    | { kind: "all_day"; format: "date" | "instant"; start: string; end: string };
};

export const emailAddress = z.string().max(254).regex(
  /^[a-z\d!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z\d!#$%&'*+\/=?^_`{|}~-]+)*@[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)+$/i,
).refine((value) => value.indexOf("@") <= 64);
export const outgoingMail = z.object({
  to: z.array(emailAddress).min(1).max(10),
  subject: z.string().max(240).regex(/^[^\x00-\x1f\x7f]*$/),
  text: z.string().max(24_000),
});
export type OutgoingMail = z.infer<typeof outgoingMail>;
export const inboxQuery = z.string().max(512).regex(/^[^\x00-\x1f\x7f]*$/);

export type Lookup<T> = { kind: "found"; item: T } | { kind: "missing" | "unavailable" };
export type TextBody = { kind: "text" | "truncated"; text: string } | { kind: "unavailable" };
export function boundedText(text: string): TextBody {
  if (text.length <= 24_000) return { kind: "text", text };
  const prefix = text.slice(0, 24_000);
  return { kind: "truncated", text: prefix.isWellFormed() ? prefix : prefix.toWellFormed() };
}

export type BusyPeriod = DateWindow & { status: "busy" | "tentative" | "out_of_office" | "working_elsewhere" };
export type Availability = { id: string } & (
  { kind: "known"; periods: BusyPeriod[] } | { kind: "unavailable" }
);

export function clipBusyPeriod(window: DateWindow, period: BusyPeriod): BusyPeriod[] {
  const start = Math.max(Date.parse(window.start), Date.parse(period.start));
  const end = Math.min(Date.parse(window.end), Date.parse(period.end));
  return start < end ? [{ start: new Date(start).toISOString(), end: new Date(end).toISOString(), status: period.status }] : [];
}

export type Refusal = { kind: "refused"; reason: "invalid_input" | "provider_rejected" };
export type SendResult = { kind: "accepted"; messageId: string | null } | Refusal | { kind: "uncertain" };
export type EventWriteResult = { kind: "accepted"; eventId: string | null; event: CalendarEvent | null }
  | Refusal | { kind: "stale" | "conflict" | "uncertain" };

type ProviderReply = { status: number; data: unknown } | null;
const maxBodyBytes = 1024 * 1024;

export async function providerRequest(
  connection: ProviderConnection,
  url: URL,
  options: { method?: "GET" | "POST" | "PATCH"; body?: object; headers?: Record<string, string>; readJson?: boolean } = {},
): Promise<ProviderReply> {
  const { fetch, accessToken } = connection;
  if (typeof accessToken !== "string" || accessToken.length > 16_384 || !/^[A-Za-z0-9._~+\/-]+=*$/.test(accessToken)) {
    return { status: 401, data: undefined };
  }
  try {
    const response = await fetch(url.href, {
      method: options.method ?? "GET",
      headers: {
        ...options.headers,
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok || options.readJson === false || Number(response.headers.get("content-length")) > maxBodyBytes) {
      void response.body?.cancel().catch(() => {});
      return { status: response.status, data: undefined };
    }
    let data: unknown;
    try {
      const bytes = await readBody(response.body, maxBodyBytes);
      if (bytes?.length) data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    } catch {
      // A lost or malformed body does not undo an HTTP acknowledgement.
    }
    return { status: response.status, data };
  } catch {
    return null;
  }
}

export function lookup<T>(reply: ProviderReply, parse: (value: unknown) => T | undefined): Lookup<T> {
  if (reply?.status === 404 || reply?.status === 410) return { kind: "missing" };
  const item = reply?.status === 200 ? parse(reply.data) : undefined;
  return item === undefined ? { kind: "unavailable" } : { kind: "found", item };
}

const refusedStatuses = new Set([400, 401, 403, 404, 405, 409, 410, 413, 415, 422, 429]);

export function writeFailure(status: number | undefined): Refusal | { kind: "uncertain" } {
  if (status !== undefined && refusedStatuses.has(status)) return { kind: "refused", reason: "provider_rejected" };
  return { kind: "uncertain" };
}

export function eventWriteResult(
  reply: ProviderReply,
  expectedStatus: number,
  parse: (value: unknown) => CalendarEvent | undefined,
  target: { kind: "create"; id?: string } | { kind: "update"; id: string },
): EventWriteResult {
  if (reply?.status === expectedStatus) {
    const id = z.object({ id: providerId }).safeParse(reply.data);
    const eventId = target.id ?? (id.success ? id.data.id : null);
    const event = parse(reply.data);
    return { kind: "accepted", eventId, event: event?.id === eventId ? event : null };
  }
  if (target.kind === "update" && (reply?.status === 404 || reply?.status === 410 || reply?.status === 412)) return { kind: "stale" };
  if (reply?.status === 409) return { kind: "conflict" };
  return writeFailure(reply?.status);
}

type PageIssue = "limit" | "invalid_response" | "unavailable";
export type BoundedList<T> = { kind: "complete"; items: T[] }
  | { kind: "partial"; items: T[]; issues: PageIssue[] }
  | { kind: "unavailable" };

export const pageSize = 25;
export const maxContinuationLength = 4096;

export async function readPages<T extends { id: string }>(
  first: URL,
  read: (url: URL) => Promise<ProviderReply>,
  parsePage: (input: unknown) => { entries: unknown[]; continuation: unknown } | undefined,
  parseItem: (input: unknown) => T | null | undefined,
  nextPage: (continuation: string) => URL | undefined,
): Promise<BoundedList<T>> {
  const items: T[] = [];
  const issues = new Set<PageIssue>();
  const seenUrls = new Set([first.href]);
  const seenIds = new Set<string>();
  let url = first;
  let inspected = 0;
  for (let page = 0; page < 3; page++) {
    const reply = await read(url);
    const result = reply?.status === 200 ? parsePage(reply.data) : undefined;
    if (!result) {
      if (page === 0) return { kind: "unavailable" };
      issues.add(reply?.status === 200 ? "invalid_response" : "unavailable");
      break;
    }
    for (const entry of result.entries) {
      if (inspected === 50) {
        issues.add("limit");
        break;
      }
      inspected++;
      const item = parseItem(entry);
      if (item === null) continue;
      if (!item || seenIds.has(item.id)) {
        issues.add("invalid_response");
        continue;
      }
      seenIds.add(item.id);
      items.push(item);
    }
    if (result.continuation === undefined) break;
    const token = result.continuation;
    const next = typeof token === "string" && token.length > 0 && token.length <= maxContinuationLength
      ? nextPage(token) : undefined;
    if (!next || seenUrls.has(next.href)) {
      issues.add("invalid_response");
      break;
    }
    if (page === 2 || inspected === 50) {
      issues.add("limit");
      break;
    }
    seenUrls.add(next.href);
    url = next;
  }
  return issues.size ? { kind: "partial", items, issues: [...issues] } : { kind: "complete", items };
}
