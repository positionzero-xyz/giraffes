import { z } from "zod";
import {
  availabilityWindow, boundedText, clipBusyPeriod, dateWindow, emailAddress, entityTag, eventChanges, eventDraft,
  eventWriteResult, inboxQuery, listWindow, lookup, outgoingMail, pageSize, providerId, providerRequest, readPages,
  writeFailure, type Availability, type BoundedList, type CalendarEvent, type DateWindow, type EventChanges,
  type EventDraft, type EventWriteResult, type Lookup, type OutgoingMail, type ProviderConnection, type SendResult,
  type TextBody,
} from "./provider-http";

const calendarBase = "https://www.googleapis.com/calendar/v3/";
const gmailMessages = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const googlePage = z.object({
  kind: z.literal("calendar#events").optional(), items: z.array(z.unknown()).optional(), nextPageToken: z.unknown().optional(),
});
const googleEventFields = "id,etag,status,summary,start,end";
const googleEvent = z.object({
  id: providerId,
  etag: z.unknown().optional(),
  status: z.string().optional(),
  summary: z.string().optional(),
  start: z.object({ date: z.iso.date().optional(), dateTime: z.string().optional() }),
  end: z.object({ date: z.iso.date().optional(), dateTime: z.string().optional() }),
});

function parseGoogleEvent(input: unknown): CalendarEvent | undefined {
  const parsed = googleEvent.safeParse(input);
  if (!parsed.success || parsed.data.status === "cancelled") return undefined;
  const { id, etag, summary, start, end } = parsed.data;
  const version = entityTag.safeParse(etag).data ?? null;
  const base = { id, version, title: summary ?? "" };
  if (start.date && end.date && !start.dateTime && !end.dateTime && start.date < end.date) {
    return { ...base, time: { kind: "all_day", format: "date", start: start.date, end: end.date } };
  }
  if (start.date || end.date) return undefined;
  const range = dateWindow.safeParse({ start: start.dateTime, end: end.dateTime });
  if (range.success) return { ...base, time: { kind: "timed", ...range.data } };
}

const googleCancelled = z.object({ id: providerId, status: z.literal("cancelled") });

function eventsUrl(calendarId: string): URL {
  return new URL(`calendars/${encodeURIComponent(calendarId)}/events`, calendarBase);
}

function withPageToken(first: URL, pageToken: string): URL {
  const next = new URL(first);
  next.searchParams.set("pageToken", pageToken);
  return next;
}

export async function googleCalendarList(
  connection: ProviderConnection,
  input: DateWindow & { calendarId?: string },
): Promise<BoundedList<CalendarEvent>> {
  const calendar = providerId.safeParse(input.calendarId ?? "primary");
  const range = listWindow.safeParse(input);
  if (!calendar.success || !range.success) return { kind: "unavailable" };
  const first = eventsUrl(calendar.data);
  first.search = new URLSearchParams({
    timeMin: range.data.start, timeMax: range.data.end, timeZone: "UTC", singleEvents: "true",
    orderBy: "startTime", maxResults: String(pageSize), showDeleted: "false",
    fields: `kind,items(${googleEventFields}),nextPageToken`,
  }).toString();
  return readPages(first, (url) => providerRequest(connection, url), (value) => {
    const result = googlePage.safeParse(value);
    if (result.success && (result.data.kind || result.data.items || result.data.nextPageToken !== undefined)) {
      return { entries: result.data.items ?? [], continuation: result.data.nextPageToken };
    }
  }, (value) => googleCancelled.safeParse(value).success ? null : parseGoogleEvent(value), (token) => withPageToken(first, token));
}

const googleBusyCalendar = z.object({
  busy: z.array(dateWindow).max(1000),
  errors: z.array(z.unknown()).max(0).optional(),
});
const googleBusy = z.object({
  timeMin: z.string(), timeMax: z.string(), calendars: z.record(z.string(), z.unknown()),
});

export async function googleCalendarFreeBusy(
  connection: ProviderConnection,
  input: DateWindow & { calendarIds: string[] },
): Promise<Availability[]> {
  const ids = z.array(providerId).min(1).max(20).safeParse(input.calendarIds);
  if (!ids.success) return [];
  const calendars = [...new Set(ids.data)];
  const range = availabilityWindow.safeParse(input);
  if (!range.success) return calendars.map((id) => ({ id, kind: "unavailable" }));
  const { start, end } = range.data;
  const reply = await providerRequest(connection, new URL("freeBusy", calendarBase), {
    method: "POST",
    body: { timeMin: start, timeMax: end, calendarExpansionMax: 20, items: calendars.map((id) => ({ id })) },
  });
  const result = googleBusy.safeParse(reply?.status === 200 ? reply.data : undefined);
  const windowMatches = result.success && Date.parse(result.data.timeMin) === Date.parse(start)
    && Date.parse(result.data.timeMax) === Date.parse(end);
  return calendars.map((id) => {
    const value = windowMatches && Object.hasOwn(result.data.calendars, id) ? result.data.calendars[id] : undefined;
    const calendar = googleBusyCalendar.safeParse(value);
    if (!calendar.success) return { id, kind: "unavailable" };
    return { id, kind: "known", periods: calendar.data.busy.flatMap((period) => clipBusyPeriod(range.data, { ...period, status: "busy" })) };
  });
}

function googleEventBody({ title, time }: EventChanges) {
  return {
    summary: title,
    start: time && { dateTime: time.start },
    end: time && { dateTime: time.end },
  };
}

export async function googleCalendarCreate(
  connection: ProviderConnection,
  input: EventDraft & { eventId: string; calendarId?: string },
): Promise<EventWriteResult> {
  const calendar = providerId.safeParse(input.calendarId ?? "primary");
  const draft = eventDraft.safeParse(input);
  if (!calendar.success || !draft.success || !/^[0-9a-v]{5,128}$/.test(input.eventId)) {
    return { kind: "refused", reason: "invalid_input" };
  }
  const url = eventsUrl(calendar.data);
  url.searchParams.set("fields", googleEventFields);
  const reply = await providerRequest(connection, url, {
    method: "POST", body: { id: input.eventId, ...googleEventBody(draft.data) },
  });
  return eventWriteResult(reply, 200, parseGoogleEvent, { kind: "create", id: input.eventId });
}

export async function googleCalendarUpdate(
  connection: ProviderConnection,
  input: { eventId: string; observedVersion: string; changes: EventChanges; calendarId?: string },
): Promise<EventWriteResult> {
  const calendar = providerId.safeParse(input.calendarId ?? "primary");
  const id = providerId.safeParse(input.eventId);
  const version = entityTag.safeParse(input.observedVersion);
  const changes = eventChanges.safeParse(input.changes);
  if (!calendar.success || !id.success || !version.success || !changes.success) {
    return { kind: "refused", reason: "invalid_input" };
  }
  const url = new URL(`${eventsUrl(calendar.data).href}/${encodeURIComponent(id.data)}`);
  url.searchParams.set("fields", googleEventFields);
  const reply = await providerRequest(connection, url, {
    method: "PATCH", headers: { "if-match": version.data }, body: googleEventBody(changes.data),
  });
  return eventWriteResult(reply, 200, parseGoogleEvent, { kind: "update", id: id.data });
}

const gmailReference = z.object({ id: providerId, threadId: providerId });
export type GmailReference = z.infer<typeof gmailReference>;
const gmailPage = z.object({
  messages: z.array(z.unknown()).optional(),
  resultSizeEstimate: z.number().int().nonnegative().optional(),
  nextPageToken: z.unknown().optional(),
});

export async function gmailSearchInbox(connection: ProviderConnection, input: { query?: string }): Promise<BoundedList<GmailReference>> {
  const query = inboxQuery.safeParse(input.query ?? "");
  if (!query.success) return { kind: "unavailable" };
  const first = new URL(gmailMessages);
  first.search = new URLSearchParams({
    labelIds: "INBOX", maxResults: String(pageSize),
    fields: "messages(id,threadId),resultSizeEstimate,nextPageToken",
  }).toString();
  if (query.data) first.searchParams.set("q", query.data);
  return readPages(first, (url) => providerRequest(connection, url), (value) => {
    const result = gmailPage.safeParse(value);
    if (!result.success) return undefined;
    const { messages, resultSizeEstimate, nextPageToken } = result.data;
    if (messages || resultSizeEstimate === 0 || nextPageToken !== undefined) {
      return { entries: messages ?? [], continuation: nextPageToken };
    }
  }, (value) => gmailReference.safeParse(value).data, (token) => withPageToken(first, token));
}

const gmailPart = z.object({
  mimeType: z.string(),
  filename: z.string().optional(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
  body: z.object({ data: z.string().optional(), size: z.number().int().nonnegative().optional() }).optional(),
  parts: z.array(z.unknown()).optional(),
});
const gmailMessage = gmailReference.extend({
  labelIds: z.array(z.string()),
  payload: gmailPart,
  snippet: z.string().optional(),
});
export type GmailMessage = GmailReference & { subject: string | null; from: string | null; snippet: string | null; body: TextBody };

function gmailHeader(part: z.infer<typeof gmailPart>, name: string): string | null {
  return part.headers?.find((header) => header.name.toLowerCase() === name)?.value ?? null;
}

function gmailPlainText(payload: z.infer<typeof gmailPart>): TextBody {
  const queue: unknown[] = [payload];
  for (let index = 0; index < queue.length && index < 100; index++) {
    const part = gmailPart.safeParse(queue[index]).data;
    if (!part || part.filename || /^\s*attachment\b/i.test(gmailHeader(part, "content-disposition") ?? "")) continue;
    if (part.mimeType.toLowerCase() === "text/plain") {
      if (part.body?.data === undefined && part.body?.size === 0) return { kind: "text", text: "" };
      const data = part.body?.data;
      if (data !== undefined && /^[A-Za-z0-9_-]*={0,2}$/.test(data)) {
        try {
          const bytes = Uint8Array.from(atob(data.replace(/-/g, "+").replace(/_/g, "/")), (byte) => byte.charCodeAt(0));
          return boundedText(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
        } catch {
          continue;
        }
      }
    }
    if (part.mimeType.toLowerCase().startsWith("multipart/")) {
      queue.push(...(part.parts ?? []).slice(0, 100 - queue.length));
    }
  }
  return { kind: "unavailable" };
}

export async function gmailOpenMessage(connection: ProviderConnection, input: { messageId: string }): Promise<Lookup<GmailMessage>> {
  const id = providerId.safeParse(input.messageId);
  if (!id.success) return { kind: "unavailable" };
  const url = new URL(`${gmailMessages}/${encodeURIComponent(id.data)}`);
  url.searchParams.set("format", "full");
  const reply = await providerRequest(connection, url);
  const message = lookup(reply, (value) => {
    const result = gmailMessage.safeParse(value);
    if (result.success && result.data.id === id.data) return result.data;
  });
  if (message.kind !== "found") return message;
  const { id: messageId, threadId, labelIds, payload, snippet } = message.item;
  if (!labelIds.includes("INBOX")) return { kind: "missing" };
  return { kind: "found", item: { id: messageId, threadId, subject: gmailHeader(payload, "subject"),
    from: gmailHeader(payload, "from"), snippet: snippet ?? null, body: gmailPlainText(payload) } };
}

const gmailOutgoing = outgoingMail.extend({ from: emailAddress });
const encoder = new TextEncoder();

function encodeBase64(text: string): string {
  const bytes = encoder.encode(text);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 4096) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 4096));
  }
  return btoa(binary);
}

function mimeSubject(subject: string): string {
  if (subject === "") return "";
  const words: string[] = [];
  let word = "";
  let bytes = 0;
  for (const char of subject) {
    const length = encoder.encode(char).length;
    if (bytes + length > 42) {
      words.push(word);
      word = "";
      bytes = 0;
    }
    word += char;
    bytes += length;
  }
  words.push(word);
  return words.map((value) => `=?UTF-8?B?${encodeBase64(value)}?=`).join("\r\n ");
}

function gmailRaw({ from, to, subject, text }: z.infer<typeof gmailOutgoing>): string {
  const body = encodeBase64(text.replace(/\r\n|\r|\n/g, "\r\n"));
  const message = [
    `From: ${from}`, `To: ${to.join(",\r\n ")}`, `Subject: ${mimeSubject(subject)}`, "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "",
    body.match(/.{1,76}/g)?.join("\r\n") ?? "", "",
  ].join("\r\n");
  return encodeBase64(message).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function gmailSend(connection: ProviderConnection, input: OutgoingMail & { from: string }): Promise<SendResult> {
  const mail = gmailOutgoing.safeParse(input);
  if (!mail.success) return { kind: "refused", reason: "invalid_input" };
  const reply = await providerRequest(connection, new URL(`${gmailMessages}/send`), {
    method: "POST", body: { raw: gmailRaw(mail.data) },
  });
  if (reply?.status !== 200) return writeFailure(reply?.status);
  const id = z.object({ id: providerId }).safeParse(reply.data).data?.id;
  return { kind: "accepted", messageId: id ?? null };
}
