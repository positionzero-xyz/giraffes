import { z } from "zod";
import { fromLocal, parseLocalDateTime } from "../policy/time";
import type { TimeZone } from "../domain";
import { CaldavClient, type CaldavEventRef, type CaldavTime, type CaldavWindow } from "./caldav";
import type { ConnectionSettings } from "./connections";
import { davFetch } from "./dav-transport";
import { secretScrubber } from "./mail/core";
import type { ConnectionRead } from "./read";

type Settings = Extract<ConnectionSettings, { kind: "calendar" }>;
type EventItem = { readonly ref: CaldavEventRef; readonly start: CaldavTime; readonly end: CaldavTime; readonly title: string | null };
const LocalDates = z.tuple([z.iso.date(), z.iso.date()]);
const Time = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("date"), iso: z.iso.date() }),
  z.object({ kind: z.literal("utc"), iso: z.iso.datetime() }),
  z.object({ kind: z.literal("local"), iso: z.string(), timeZone: z.string().nullable() }),
]);

export const CalendarItem = z.strictObject({
  ref: z.object({ calendarUrl: z.url(), href: z.url(), uid: z.string(), recurrenceId: Time.nullable(), etag: z.string().nullable() }),
  start: Time,
  end: Time,
  title: z.string().nullable(),
});

function caldav(settings: Settings, password: string, dev: boolean): CaldavClient {
  const url = new URL(settings.url);
  const transport = dev && url.hostname === "localhost" ? { kind: "fixture" as const, origin: url.origin, fetch: davFetch }
    : { kind: "public" as const, fetch: davFetch };
  return new CaldavClient({ endpoint: settings.url, credential: { kind: "basic", username: settings.username, password }, transport });
}

export function calendarWindow(query: string, zone: TimeZone): CaldavWindow | null {
  const dates = LocalDates.safeParse(query.split("/"));
  if (!dates.success) return null;
  const start = parseLocalDateTime(dates.data[0] + "T00:00");
  const end = parseLocalDateTime(dates.data[1] + "T00:00");
  if (!start || !end) return null;
  return { start: new Date(fromLocal(start, zone)).toISOString(), end: new Date(fromLocal(end, zone)).toISOString() };
}

export async function readCalendarAccount(input: {
  settings: Settings; password: string; request: ConnectionRead; zone: TimeZone; signal: AbortSignal; dev: boolean;
  bindItem: (item: EventItem) => string | null;
}): Promise<string | null> {
  const { settings, password, request, zone, signal, dev, bindItem } = input;
  const window = calendarWindow(request.query, zone);
  if (!window) return null;
  const client = caldav(settings, password, dev);
  const calendars = await client.listCalendars(signal);
  if (calendars.length > 12) return null;
  const scrub = secretScrubber({ user: settings.username, pass: password });
  if (request.operation === "calendar_free_busy") {
    const busy = await Promise.all(calendars.map(({ url }) => client.freeBusy(url, window, signal)));
    return JSON.stringify({ zone, window, busy: busy.flat() });
  }
  if (request.operation !== "calendar_events") return null;
  const pages = await Promise.all(calendars.map(async (calendar) => ({ calendar, events: await client.listEvents(calendar.url, window, signal) })));
  return scrub(JSON.stringify({ zone, window, calendars: pages.map(({ calendar, events }) => ({
    name: calendar.name,
    hasUnexpandedRecurrence: events.some(({ kind }) => kind === "unexpanded"),
    truncated: events.length > 20,
    events: events.filter((event) => event.kind === "occurrence").slice(0, 20).map((event) => {
      const { ref, start, end, title, location } = event;
      const item = { ref, start, end, title: title === null ? null : scrub(title) };
      const safeReference = JSON.stringify(item);
      return { reference: scrub(safeReference) === safeReference ? bindItem(item) : null, start, end, title, location };
    }),
  })) }));
}

export async function writeCalendarAccount(input: {
  settings: Settings; password: string; effect: { start: string; end: string }; signal: AbortSignal; dev: boolean;
} & ({ kind: "create"; operationId: string; title: string; calendar: string } | { kind: "move"; item: EventItem })) {
  const { settings, password, effect, signal, dev } = input;
  const client = caldav(settings, password, dev);
  const range = { kind: "utc" as const, start: new Date(effect.start).toISOString(), end: new Date(effect.end).toISOString() };
  if (input.kind === "move") return client.changeEvent({ ref: input.item.ref, range }, signal);
  return client.createEvent({ calendarUrl: input.calendar, title: input.title, range, operationId: input.operationId }, signal);
}

export async function onlyCalendar(settings: Settings, password: string, signal: AbortSignal, dev: boolean): Promise<string | null> {
  const calendars = await caldav(settings, password, dev).listCalendars(signal);
  if (calendars.length !== 1 || secretScrubber({ user: settings.username, pass: password })(calendars[0].url) !== calendars[0].url) return null;
  return calendars[0].url;
}
