import { z } from "zod";
import {
  availabilityWindow, boundedText, clipBusyPeriod, dateWindow, emailAddress, entityTag, eventChanges, eventDraft,
  eventWriteResult, inboxQuery, instant, listWindow, lookup, outgoingMail, pageSize, providerId, providerRequest,
  readPages, writeFailure, type Availability, type BoundedList, type BusyPeriod, type CalendarEvent, type DateWindow,
  type EventChanges, type EventDraft, type EventWriteResult, type Lookup, type OutgoingMail, type ProviderConnection,
  type SendResult, type TextBody,
} from "./provider-http";

const graphBase = "https://graph.microsoft.com/v1.0/";
const inboxPath = "me/mailFolders/inbox/messages";
const preferUtc = { prefer: 'outlook.timezone="UTC"' };
const graphEventFields = "id,subject,start,end,isAllDay,isCancelled,showAs";
const graphPage = z.object({ value: z.array(z.unknown()), "@odata.nextLink": z.unknown().optional() });

function graphList<T extends { id: string }>(
  connection: ProviderConnection, first: URL, parse: (value: unknown) => T | null | undefined, headers?: Record<string, string>,
): Promise<BoundedList<T>> {
  return readPages(first, (url) => providerRequest(connection, url, { headers }), (value) => {
    const page = graphPage.safeParse(value);
    if (page.success) return { entries: page.data.value, continuation: page.data["@odata.nextLink"] };
  }, parse, (link) => {
    const next = URL.parse(link);
    if (next && next.origin === first.origin && !next.username && !next.password && !next.hash
      && next.pathname === first.pathname && next.search) return next;
  });
}

const graphDateTime = z.object({ dateTime: z.string(), timeZone: z.literal("UTC") });

function graphRange(start: z.infer<typeof graphDateTime>, end: z.infer<typeof graphDateTime>): DateWindow | undefined {
  return dateWindow.safeParse({
    start: start.dateTime.endsWith("Z") ? start.dateTime : `${start.dateTime}Z`,
    end: end.dateTime.endsWith("Z") ? end.dateTime : `${end.dateTime}Z`,
  }).data;
}

const graphEvent = z.object({
  id: providerId,
  "@odata.etag": z.unknown().optional(),
  subject: z.string().optional(),
  start: graphDateTime,
  end: graphDateTime,
  isAllDay: z.boolean(),
  isCancelled: z.boolean().optional(),
  showAs: z.string().optional(),
});

function graphCalendarEvent(event: z.infer<typeof graphEvent>): CalendarEvent | undefined {
  const range = graphRange(event.start, event.end);
  if (!range || event.isCancelled) return undefined;
  return {
    id: event.id, title: event.subject ?? "", version: entityTag.safeParse(event["@odata.etag"]).data ?? null,
    time: event.isAllDay ? { kind: "all_day", format: "instant", ...range } : { kind: "timed", ...range },
  };
}

function parseGraphEvent(value: unknown): CalendarEvent | undefined {
  const parsed = graphEvent.safeParse(value);
  if (parsed.success) return graphCalendarEvent(parsed.data);
}

function graphCalendarPath(calendarId?: string): string | undefined {
  if (calendarId === undefined) return "me";
  const parsed = providerId.safeParse(calendarId);
  if (parsed.success) return `me/calendars/${encodeURIComponent(parsed.data)}`;
}

const graphCancelled = z.object({ id: providerId, isCancelled: z.literal(true) });

function graphCalendarList(connection: ProviderConnection, path: string, range: DateWindow) {
  const url = new URL(`${path}/calendarView`, graphBase);
  url.search = new URLSearchParams({
    startDateTime: range.start, endDateTime: range.end, $top: String(pageSize), $select: graphEventFields,
  }).toString();
  return graphList(connection, url, (value) => {
    if (graphCancelled.safeParse(value).success) return null;
    const parsed = graphEvent.safeParse(value);
    if (!parsed.success) return undefined;
    const event = graphCalendarEvent(parsed.data);
    if (event) return { id: event.id, event, showAs: parsed.data.showAs };
  }, preferUtc);
}

export async function microsoftCalendarList(
  connection: ProviderConnection,
  input: DateWindow & { calendarId?: string },
): Promise<BoundedList<CalendarEvent>> {
  const path = graphCalendarPath(input.calendarId);
  const range = listWindow.safeParse(input);
  if (!path || !range.success) return { kind: "unavailable" };
  const list = await graphCalendarList(connection, path, range.data);
  if (list.kind === "unavailable") return list;
  return { ...list, items: list.items.map(({ event }) => event) };
}

function busyStatus(value: string | undefined): BusyPeriod["status"] | "free" | undefined {
  switch (value) {
    case "free": return "free";
    case "busy": return "busy";
    case "tentative": return "tentative";
    case "oof": return "out_of_office";
    case "workingElsewhere": return "working_elsewhere";
  }
}

export async function microsoftCalendarOwnFreeBusy(
  connection: ProviderConnection,
  input: DateWindow & { calendarId?: string },
): Promise<Availability> {
  const id = input.calendarId ?? "primary";
  const path = graphCalendarPath(input.calendarId);
  const range = availabilityWindow.safeParse(input);
  if (!path || !range.success) return { id, kind: "unavailable" };
  const list = await graphCalendarList(connection, path, range.data);
  if (list.kind !== "complete") return { id, kind: "unavailable" };
  const periods: BusyPeriod[] = [];
  for (const { event, showAs } of list.items) {
    const status = busyStatus(showAs);
    if (!status) return { id, kind: "unavailable" };
    if (status !== "free") periods.push(...clipBusyPeriod(range.data, { start: event.time.start, end: event.time.end, status }));
  }
  return { id, kind: "known", periods };
}

const graphSchedule = z.object({
  scheduleId: emailAddress,
  error: z.null().optional(),
  scheduleItems: z.array(z.object({ start: graphDateTime, end: graphDateTime, status: z.string() })).max(1000),
});
const graphSchedules = z.object({ value: z.array(z.unknown()), "@odata.nextLink": z.undefined().optional() });

function graphUtc(instant: string) {
  return { dateTime: new Date(instant).toISOString().slice(0, -1), timeZone: "UTC" };
}

export async function microsoftCalendarFreeBusy(
  connection: ProviderConnection,
  input: DateWindow & { scheduleIds: string[] },
): Promise<Availability[]> {
  const ids = z.array(emailAddress).min(1).max(20).safeParse(input.scheduleIds);
  if (!ids.success) return [];
  const schedules = [...new Set(ids.data.map((id) => id.toLowerCase()))];
  const range = availabilityWindow.safeParse(input);
  if (!range.success) return schedules.map((id) => ({ id, kind: "unavailable" }));
  const reply = await providerRequest(connection, new URL("me/calendar/getSchedule", graphBase), {
    method: "POST", headers: preferUtc,
    body: { schedules, startTime: graphUtc(range.data.start), endTime: graphUtc(range.data.end) },
  });
  const result = graphSchedules.safeParse(reply?.status === 200 ? reply.data : undefined);
  const responseId = z.object({ scheduleId: emailAddress });
  const byId = new Map<string, unknown[]>();
  for (const entry of result.data?.value ?? []) {
    const key = responseId.safeParse(entry).data?.scheduleId.toLowerCase();
    if (!key) continue;
    const entries = byId.get(key) ?? [];
    entries.push(entry);
    byId.set(key, entries);
  }
  return schedules.map((id) => {
    const entries = byId.get(id);
    const schedule = entries?.length === 1 ? graphSchedule.safeParse(entries[0]).data : undefined;
    if (!schedule) return { id, kind: "unavailable" };
    const periods: BusyPeriod[] = [];
    for (const item of schedule.scheduleItems) {
      const status = busyStatus(item.status);
      const period = graphRange(item.start, item.end);
      if (!period || !status) return { id, kind: "unavailable" };
      if (status !== "free") periods.push(...clipBusyPeriod(range.data, { ...period, status }));
    }
    return { id, kind: "known", periods };
  });
}

function graphEventBody({ title, time }: EventChanges) {
  return { subject: title, start: time && graphUtc(time.start), end: time && graphUtc(time.end) };
}

export async function microsoftCalendarCreate(
  connection: ProviderConnection,
  input: EventDraft & { transactionId: string; calendarId?: string },
): Promise<EventWriteResult> {
  const path = graphCalendarPath(input.calendarId);
  const transactionId = z.uuid().safeParse(input.transactionId);
  const draft = eventDraft.safeParse(input);
  if (!path || !transactionId.success || !draft.success) return { kind: "refused", reason: "invalid_input" };
  const reply = await providerRequest(connection, new URL(`${path}/events`, graphBase), {
    method: "POST", headers: preferUtc, body: { ...graphEventBody(draft.data), transactionId: transactionId.data },
  });
  return eventWriteResult(reply, 201, parseGraphEvent, { kind: "create" });
}

export async function microsoftCalendarUpdate(
  connection: ProviderConnection,
  input: { eventId: string; observedVersion: string; changes: EventChanges; calendarId?: string },
): Promise<EventWriteResult> {
  const path = graphCalendarPath(input.calendarId);
  const id = providerId.safeParse(input.eventId);
  const version = entityTag.safeParse(input.observedVersion);
  const changes = eventChanges.safeParse(input.changes);
  if (!path || !id.success || !version.success || !changes.success) return { kind: "refused", reason: "invalid_input" };
  const url = new URL(`${path}/events/${encodeURIComponent(id.data)}`, graphBase);
  const reply = await providerRequest(connection, url, {
    method: "PATCH", headers: { ...preferUtc, "if-match": version.data }, body: graphEventBody(changes.data),
  });
  return eventWriteResult(reply, 200, parseGraphEvent, { kind: "update", id: id.data });
}

const graphMailFields = "id,subject,from,receivedDateTime,bodyPreview";
const graphMail = z.object({
  id: providerId,
  subject: z.string().nullable().optional(),
  from: z.object({ emailAddress: z.object({ address: z.string() }) }).nullable().optional(),
  receivedDateTime: instant.optional(),
  bodyPreview: z.string().nullable().optional(),
});
const graphMailBody = graphMail.extend({ body: z.object({ contentType: z.string(), content: z.string() }).optional() });
export type MicrosoftMailReference = { id: string; subject: string | null; from: string | null; receivedAt: string | null; snippet: string | null };
export type MicrosoftMailMessage = MicrosoftMailReference & { body: TextBody };

function graphMailSummary(message: z.infer<typeof graphMail>): MicrosoftMailReference {
  return { id: message.id, subject: message.subject ?? null, from: message.from?.emailAddress.address ?? null,
    receivedAt: message.receivedDateTime ?? null, snippet: message.bodyPreview ?? null };
}

export async function microsoftSearchInbox(connection: ProviderConnection, input: { query?: string }): Promise<BoundedList<MicrosoftMailReference>> {
  const query = inboxQuery.safeParse(input.query ?? "");
  if (!query.success) return { kind: "unavailable" };
  const url = new URL(inboxPath, graphBase);
  url.search = new URLSearchParams({ $select: graphMailFields, $top: String(pageSize) }).toString();
  if (query.data) url.searchParams.set("$search", `"${query.data.replace(/[\\"]/g, "\\$&")}"`);
  return graphList(connection, url, (value) => {
    const message = graphMail.safeParse(value).data;
    if (message) return graphMailSummary(message);
  });
}

export async function microsoftOpenMessage(connection: ProviderConnection, input: { messageId: string }): Promise<Lookup<MicrosoftMailMessage>> {
  const id = providerId.safeParse(input.messageId);
  if (!id.success) return { kind: "unavailable" };
  const url = new URL(`${inboxPath}/${encodeURIComponent(id.data)}`, graphBase);
  url.searchParams.set("$select", `${graphMailFields},body`);
  const reply = await providerRequest(connection, url, { headers: { prefer: 'outlook.body-content-type="text"' } });
  return lookup(reply, (value) => {
    const message = graphMailBody.safeParse(value).data;
    if (!message || message.id !== id.data) return undefined;
    const body: TextBody = message.body?.contentType.toLowerCase() === "text"
      ? boundedText(message.body.content) : { kind: "unavailable" };
    return { ...graphMailSummary(message), body };
  });
}

export async function microsoftSend(connection: ProviderConnection, input: OutgoingMail): Promise<SendResult> {
  const mail = outgoingMail.safeParse(input);
  if (!mail.success) return { kind: "refused", reason: "invalid_input" };
  const { to, subject, text } = mail.data;
  const reply = await providerRequest(connection, new URL("me/sendMail", graphBase), {
    method: "POST", readJson: false,
    body: { message: { subject, body: { contentType: "Text", content: text },
      toRecipients: to.map((address) => ({ emailAddress: { address } })) } },
  });
  return reply?.status === 202 ? { kind: "accepted", messageId: null } : writeFailure(reply?.status);
}
