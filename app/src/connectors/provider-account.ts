import { z } from "zod";
import type { Env } from "../config";
import type { TimeZone } from "../domain";
import { calendarWindow } from "./calendar-account";
import type { ProviderSettings } from "./connections";
import { gmailOpenMessage, gmailSearchInbox, gmailSend, googleCalendarCreate, googleCalendarFreeBusy, googleCalendarList, googleCalendarUpdate } from "./google";
import { microsoftCalendarCreate, microsoftCalendarList, microsoftCalendarOwnFreeBusy, microsoftOpenMessage, microsoftSearchInbox, microsoftSend } from "./microsoft";
import { oauthConfig, OAuthGrant, oauthToken } from "./oauth";
import { entityTag, providerId, type ProviderConnection } from "./provider-http";
import type { ConnectionRead } from "./read";
import type { ConnectionEffect } from "./write";

const ProviderMailItem = z.strictObject({ messageId: providerId });
export const ProviderEventItem = z.strictObject({
  eventId: providerId, version: entityTag, title: z.string().max(1024), start: z.string().max(100), end: z.string().max(100),
});
type ProviderEventItem = z.infer<typeof ProviderEventItem>;

export async function providerSession(input: {
  env: Env; settings: ProviderSettings; publicUrl: string | null; secret: string; signal: AbortSignal;
  now: number; replace: (plain: string) => Promise<boolean>;
}): Promise<{ connection: ProviderConnection; scrub: (value: string) => string } | null> {
  const { env, settings, publicUrl, signal, now } = input;
  const config = publicUrl && oauthConfig(env, publicUrl, settings.provider, settings.accountKind);
  if (!config) return null;
  const parsed = OAuthGrant.safeParse(JSON.parse(input.secret));
  if (!parsed.success || signal.aborted) return null;
  const old = parsed.data;
  const grant = old.expires > now + 60_000 ? old : await oauthToken({ config, fetch, now, signal, refresh: old.refresh });
  if (!grant || signal.aborted) return null;
  if (grant !== old && !await input.replace(JSON.stringify(grant))) return null;
  const scrub = (value: string) => [old.access, old.refresh, grant.access, grant.refresh]
    .reduce((text, token) => text.split(token).join("[hidden]"), value);
  const request: typeof fetch = (url, init) => fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
  return { connection: { fetch: request, accessToken: grant.access }, scrub };
}

export async function readProviderAccount(input: {
  settings: ProviderSettings; session: NonNullable<Awaited<ReturnType<typeof providerSession>>>;
  request: ConnectionRead; zone: TimeZone; bind: (item: unknown) => string | null; find: (id: string) => unknown;
}): Promise<string | null> {
  const { settings, request, zone, bind, find, session: { connection, scrub } } = input;
  const google = settings.provider === "google";
  const safeReference = (item: unknown) => {
    const json = JSON.stringify(item);
    return scrub(json) === json ? bind(item) : null;
  };
  const encode = (value: unknown): string => scrub(JSON.stringify(value));
  if (settings.accountKind === "mail") {
    if (request.operation === "mail_open") {
      const item = ProviderMailItem.safeParse(find(request.query));
      if (!item.success) return null;
      const opened = google ? await gmailOpenMessage(connection, item.data) : await microsoftOpenMessage(connection, item.data);
      return opened.kind === "found" ? encode(opened.item) : null;
    }
    if (request.operation !== "mail_search") return null;
    const query = request.query === "latest" ? "" : request.query;
    if (google) {
      const list = await gmailSearchInbox(connection, { query: query === "unread" ? "is:unread" : query });
      if (list.kind === "unavailable") return null;
      const messages = [];
      for (const item of list.items.slice(0, 8)) {
        const opened = await gmailOpenMessage(connection, { messageId: item.id });
        if (opened.kind === "found") {
          const { subject, from, snippet } = opened.item;
          messages.push({ reference: safeReference({ messageId: item.id }), subject, from, snippet });
        }
      }
      return encode({ messages, partial: list.kind === "partial" || messages.length !== list.items.length });
    }
    const list = await microsoftSearchInbox(connection, { query });
    if (list.kind === "unavailable") return null;
    return encode({ messages: list.items.slice(0, 12).map(({ id, ...item }) => ({ ...item, reference: safeReference({ messageId: id }) })),
      partial: list.kind === "partial" || list.items.length > 12 });
  }
  const window = calendarWindow(request.query, zone);
  if (!window) return null;
  if (request.operation === "calendar_free_busy") {
    const availability = google ? (await googleCalendarFreeBusy(connection, { ...window, calendarIds: ["primary"] }))[0]
      : await microsoftCalendarOwnFreeBusy(connection, window);
    return availability?.kind === "known" ? encode({ window, zone, busy: availability.periods }) : null;
  }
  if (request.operation !== "calendar_events") return null;
  const list = google ? await googleCalendarList(connection, window) : await microsoftCalendarList(connection, window);
  if (list.kind === "unavailable") return null;
  return encode({ zone, window, partial: list.kind === "partial", events: list.items.map(({ id, title, version, time }) => ({
    title, time, reference: version ? safeReference({ eventId: id, version, title: scrub(title), start: time.start, end: time.end }) : null,
  })) });
}

export async function writeProviderAccount(input: {
  settings: ProviderSettings; connection: ProviderConnection; effect: ConnectionEffect; operationId: string; item?: ProviderEventItem;
}): Promise<{ kind: "accepted"; messageId: string | null } | { kind: "rejected"; reason: string } | { kind: "uncertain" }> {
  const { settings, connection, effect, operationId, item } = input;
  const google = settings.provider === "google";
  const rejected = { kind: "rejected", reason: "operation unavailable" } as const;
  if (effect.kind === "mail_send") {
    if (settings.accountKind !== "mail" || !settings.address) return rejected;
    const mail = { to: [effect.to], subject: effect.subject, text: effect.body };
    const result = google ? await gmailSend(connection, { ...mail, from: settings.address }) : await microsoftSend(connection, mail);
    return result.kind === "refused" ? rejected : result;
  }
  if (settings.accountKind !== "calendar") return rejected;
  const time = { start: effect.start, end: effect.end };
  if (effect.kind === "calendar_move" && (!item || !google)) return rejected;
  const result = effect.kind === "calendar_create"
    ? google
      ? await googleCalendarCreate(connection, { title: effect.title, time, eventId: operationId.replace(/^ow_/, "").replaceAll("-", "") })
      : await microsoftCalendarCreate(connection, { title: effect.title, time, transactionId: operationId.replace(/^ow_/, "") })
    : item ? await googleCalendarUpdate(connection, { eventId: item.eventId, observedVersion: item.version, changes: { time } }) : null;
  return result?.kind === "accepted" ? { kind: "accepted", messageId: null } : result?.kind === "uncertain" ? { kind: "uncertain" } : rejected;
}
