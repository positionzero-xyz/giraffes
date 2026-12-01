import { describe, expect, test } from "vitest";
import { gmailOpenMessage, gmailSearchInbox, gmailSend, googleCalendarCreate, googleCalendarFreeBusy,
  googleCalendarList, googleCalendarUpdate } from "../src/connectors/google";
import { microsoftCalendarCreate, microsoftCalendarFreeBusy, microsoftCalendarList, microsoftCalendarOwnFreeBusy,
  microsoftCalendarUpdate, microsoftOpenMessage, microsoftSearchInbox, microsoftSend } from "../src/connectors/microsoft";

function provider(...responses: (Response | Error)[]) {
  const calls: Request[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    calls.push(new Request(input, init));
    const response = responses.shift();
    if (!response || response instanceof Error) throw response ?? new Error("unexpected provider call");
    return response;
  };
  return { connection: { fetch, accessToken: "fixture-token" }, calls };
}

const range = { start: "2016-12-09T20:00:00Z", end: "2016-12-10T22:00:00Z" };
const draft = { title: "Team lunch", time: { start: "2016-12-09T13:30:00-07:00", end: "2016-12-09T15:00:00-07:00" } };
const mail = { from: "sender@example.test", to: ["first@example.test", "second@example.test"], subject: "จองโต๊ะ", text: "สวัสดี\nSee you soon" };

// Synthesized values following the Event resource representation and list response schema.
// https://developers.google.com/workspace/calendar/api/v3/reference/events
// https://developers.google.com/workspace/calendar/api/v3/reference/events/list
const googleEvent = {
  id: "event123", etag: '"old-version"', summary: "Team lunch", status: "confirmed",
  start: { dateTime: "2016-12-09T20:30:00Z" }, end: { dateTime: "2016-12-09T22:00:00Z" },
};

// Projected from the first event in the CalendarView delta response example. The status flags
// and /calendarView collection envelope are synthesized from the event and collection schemas.
// https://learn.microsoft.com/en-us/graph/delta-query-events
// https://learn.microsoft.com/en-us/graph/api/user-list-calendarview?view=graph-rest-1.0
const graphEvent = {
  id: "AAMkADNVxRAAA=", "@odata.etag": 'W/"EZ9r3czxY0m2jz8c45czkwAAFXcvIQ=="', subject: "Plan shopping list",
  start: { dateTime: "2016-12-09T20:30:00.0000000", timeZone: "UTC" },
  end: { dateTime: "2016-12-09T22:00:00.0000000", timeZone: "UTC" }, isAllDay: false, isCancelled: false, showAs: "busy",
};

describe("Google Calendar", () => {
  test("uses the documented list query and follows bounded pages, preserving timed and all-day events", async () => {
    const { connection, calls } = provider(
      Response.json({ items: [googleEvent, { id: "cancelled123", status: "cancelled" }], nextPageToken: "abc+/=" }),
      Response.json({ items: [{ id: "all-day", start: { date: "2016-12-10" }, end: { date: "2016-12-11" } }] }),
    );
    await expect(googleCalendarList(connection, { ...range, calendarId: "team@example.test" })).resolves.toEqual({
      kind: "complete", items: [
        { id: googleEvent.id, version: googleEvent.etag, title: "Team lunch", time: { kind: "timed", start: googleEvent.start.dateTime, end: googleEvent.end.dateTime } },
        { id: "all-day", version: null, title: "", time: { kind: "all_day", format: "date", start: "2016-12-10", end: "2016-12-11" } },
      ],
    });
    const first = new URL(calls[0].url);
    expect(first.origin + first.pathname).toBe("https://www.googleapis.com/calendar/v3/calendars/team%40example.test/events");
    expect(Object.fromEntries(first.searchParams)).toMatchObject({ timeMin: range.start, timeMax: range.end, singleEvents: "true", maxResults: "25" });
    expect(new URL(calls[1].url).searchParams.get("pageToken")).toBe("abc+/=");
    expect(calls[0].headers.get("authorization")).toBe("Bearer fixture-token");
    expect(calls[0].redirect).toBe("manual");
  });

  test("keeps valid events and reports duplicate rows, invalid rows, and failed later pages", async () => {
    const { connection } = provider(
      Response.json({ items: [googleEvent, googleEvent, { id: "invalid" }], nextPageToken: "more" }),
      Response.json({ error: { message: "provider secret" } }, { status: 410 }),
    );
    await expect(googleCalendarList(connection, range)).resolves.toMatchObject({
      kind: "partial", items: [{ id: googleEvent.id }], issues: ["invalid_response", "unavailable"],
    });
  });

  // Synthesized from the documented freeBusy response schema, including per-calendar errors.
  // https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query
  test("returns known busy periods but does not mark failed or omitted calendars free", async () => {
    const { connection, calls } = provider(Response.json({ timeMin: range.start, timeMax: range.end, calendars: {
      primary: { busy: [{ start: "2016-12-09T19:00:00Z", end: "2016-12-09T21:00:00Z" }] },
      failed: { errors: [{ reason: "provider secret" }], busy: [] },
    } }));
    await expect(googleCalendarFreeBusy(connection, { ...range, calendarIds: ["primary", "failed", "missing"] })).resolves.toEqual([
      { id: "primary", kind: "known", periods: [{ status: "busy", start: "2016-12-09T20:00:00.000Z", end: "2016-12-09T21:00:00.000Z" }] },
      { id: "failed", kind: "unavailable" }, { id: "missing", kind: "unavailable" },
    ]);
    expect(calls[0].url).toBe("https://www.googleapis.com/calendar/v3/freeBusy");
    expect(calls[0].method).toBe("POST");
    await expect(calls[0].json()).resolves.toMatchObject({ timeMin: range.start, timeMax: range.end, items: [{ id: "primary" }, { id: "failed" }, { id: "missing" }] });
  });

  // Synthesized insert/conflict responses and conditional PATCH from the documented methods.
  // https://developers.google.com/workspace/calendar/api/v3/reference/events/insert
  // https://developers.google.com/workspace/calendar/api/v3/reference/events/patch
  // https://developers.google.com/workspace/calendar/api/guides/version-resources
  test("sets a stable event ID, distinguishes an ID conflict, and pins an update to its observed ETag", async () => {
    const { connection, calls } = provider(
      Response.json(googleEvent), new Response(null, { status: 409 }),
      Response.json({ ...googleEvent, etag: '"new-version"', summary: "New title" }), new Response(null, { status: 412 }),
    );
    const create = { ...draft, eventId: googleEvent.id };
    await expect(googleCalendarCreate(connection, create)).resolves.toMatchObject({ kind: "accepted", eventId: googleEvent.id, event: { version: googleEvent.etag } });
    await expect(googleCalendarCreate(connection, create)).resolves.toEqual({ kind: "conflict" });
    const update = { eventId: googleEvent.id, observedVersion: googleEvent.etag, changes: { title: "New title" } };
    await expect(googleCalendarUpdate(connection, update)).resolves.toMatchObject({ kind: "accepted", event: { version: '"new-version"', title: "New title" } });
    await expect(googleCalendarUpdate(connection, update)).resolves.toEqual({ kind: "stale" });
    expect(calls.map((request) => request.method)).toEqual(["POST", "POST", "PATCH", "PATCH"]);
    expect(new URL(calls[0].url).pathname).toBe("/calendar/v3/calendars/primary/events");
    expect(new URL(calls[2].url).pathname).toBe(`/calendar/v3/calendars/primary/events/${googleEvent.id}`);
    expect(calls[2].headers.get("if-match")).toBe(googleEvent.etag);
    await expect(calls[0].json()).resolves.toMatchObject({ id: googleEvent.id, start: { dateTime: draft.time.start } });
    await expect(calls[2].json()).resolves.toEqual({ summary: "New title" });
  });
});

describe("Gmail", () => {
  // Synthesized list, multipart message and send responses from the typed representations.
  // https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list
  // https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get
  // https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages
  test("searches Inbox IDs and opens inline plain text while ignoring attachment and HTML parts", async () => {
    const ref = { id: "letter", threadId: "thread" };
    const message = { ...ref, payload: { mimeType: "multipart/mixed", headers: [{ name: "SUBJECT", value: "Lunch" }], parts: [
      { mimeType: "text/plain", filename: "notes.txt", body: { data: "U2VjcmV0" } },
      { mimeType: "multipart/alternative", parts: [
        { mimeType: "text/html", body: { data: "PGI-SGk8L2I-" } },
        { mimeType: "text/plain", body: { data: "4Liq4Lin4Lix4Liq4LiU4Li1" } },
      ] },
    ] } };
    const { connection, calls } = provider(
      Response.json({ messages: [ref], resultSizeEstimate: 1 }),
      Response.json({ ...message, labelIds: ["INBOX"] }), Response.json({ ...message, labelIds: ["SENT"] }),
    );
    await expect(gmailSearchInbox(connection, { query: "from:sender@example.test is:unread" })).resolves.toEqual({ kind: "complete", items: [ref] });
    await expect(gmailOpenMessage(connection, { messageId: ref.id })).resolves.toMatchObject({ kind: "found", item: { ...ref, subject: "Lunch", body: { kind: "text", text: "สวัสดี" } } });
    await expect(gmailOpenMessage(connection, { messageId: ref.id })).resolves.toEqual({ kind: "missing" });
    const search = new URL(calls[0].url);
    expect(search.origin + search.pathname).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages");
    expect(search.searchParams.get("labelIds")).toBe("INBOX");
    expect(search.searchParams.get("q")).toBe("from:sender@example.test is:unread");
    expect(calls[1].url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/letter?format=full");
  });

  test("stops on page, item, continuation-length and repeated-token bounds", async () => {
    const items = Array.from({ length: 51 }, (_, index) => ({ id: `letter-${index}`, threadId: "thread" }));
    const overItems = provider(Response.json({ messages: items }));
    const overPages = provider(...[1, 2, 3].map((page) => Response.json({ messages: [], nextPageToken: `token-${page}` })));
    const largeToken = provider(Response.json({ messages: [], nextPageToken: "t".repeat(4097) }));
    const repeatedToken = provider(...[1, 2].map(() => Response.json({ messages: [], nextPageToken: "repeated" })));
    await expect(gmailSearchInbox(overItems.connection, {})).resolves.toEqual({ kind: "partial", items: items.slice(0, 50), issues: ["limit"] });
    await expect(gmailSearchInbox(overPages.connection, {})).resolves.toEqual({ kind: "partial", items: [], issues: ["limit"] });
    await expect(gmailSearchInbox(largeToken.connection, {})).resolves.toEqual({ kind: "partial", items: [], issues: ["invalid_response"] });
    await expect(gmailSearchInbox(repeatedToken.connection, {})).resolves.toEqual({ kind: "partial", items: [], issues: ["invalid_response"] });
    expect([overItems, overPages, largeToken, repeatedToken].map(({ calls }) => calls.length)).toEqual([1, 3, 1, 2]);
  });

  // Synthesized Message acknowledgment, following Gmail's documented MIME send request.
  // https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send
  // https://developers.google.com/workspace/gmail/api/guides/sending
  test("sends Unicode text as base64url MIME and refuses injected headers before fetching", async () => {
    const { connection, calls } = provider(Response.json({ id: "sent-id", labelIds: ["SENT"] }));
    await expect(gmailSend(connection, mail)).resolves.toEqual({ kind: "accepted", messageId: "sent-id" });
    await expect(gmailSend(connection, { ...mail, subject: "Subject\r\nBcc: other@example.test" })).resolves.toEqual({ kind: "refused", reason: "invalid_input" });
    await expect(gmailSend(connection, { ...mail, to: ["sender@example.test\r\nBcc: other@example.test"] })).resolves.toEqual({ kind: "refused", reason: "invalid_input" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    const { raw } = await calls[0].json<{ raw: string }>();
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    const mime = Buffer.from(raw, "base64url").toString("utf8");
    const [headers, body] = mime.split("\r\n\r\n");
    expect(headers).toContain("To: first@example.test,\r\n second@example.test");
    expect(headers).toContain(`Subject: =?UTF-8?B?${Buffer.from(mail.subject).toString("base64")}?=`);
    expect(Buffer.from(body, "base64").toString("utf8")).toBe("สวัสดี\r\nSee you soon");
  });
});

describe("Microsoft Graph", () => {
  test("reads the documented UTC calendar event shape and follows the same collection's own page link", async () => {
    const next = "https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=next%2Btoken";
    const { connection, calls } = provider(Response.json({ value: [graphEvent], "@odata.nextLink": next }), Response.json({ value: [] }));
    await expect(microsoftCalendarList(connection, range)).resolves.toEqual({ kind: "complete", items: [{
      id: graphEvent.id, version: graphEvent["@odata.etag"], title: graphEvent.subject,
      time: { kind: "timed", start: "2016-12-09T20:30:00.0000000Z", end: "2016-12-09T22:00:00.0000000Z" },
    }] });
    expect(new URL(calls[0].url).searchParams.get("startDateTime")).toBe(range.start);
    expect(calls[1].url).toBe(next);
    expect(calls[1].headers.get("prefer")).toBe('outlook.timezone="UTC"');
  });

  test.each([
    "https://attacker.example.test/v1.0/me/calendarView?$skiptoken=next",
    "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=next",
    "https://user@graph.microsoft.com/v1.0/me/calendarView?$skiptoken=next",
  ])("does not forward the token to an unexpected continuation %s", async (link) => {
    const { connection, calls } = provider(Response.json({ value: [graphEvent], "@odata.nextLink": link }));
    await expect(microsoftCalendarList(connection, range)).resolves.toMatchObject({ kind: "partial", issues: ["invalid_response"] });
    expect(calls).toHaveLength(1);
  });

  // Projected from the getSchedule example for its first busy period and converted from Pacific
  // Daylight Time to UTC to match the request preference. The per-schedule error is synthesized.
  // https://learn.microsoft.com/en-us/graph/api/calendar-getschedule?view=graph-rest-1.0
  test("separates successful and failed organisations' schedule responses", async () => {
    const window = { start: "2019-03-15T16:00:00Z", end: "2019-03-16T01:00:00Z" };
    const { connection, calls } = provider(Response.json({ value: [
      { scheduleId: "adelev@contoso.com", availabilityView: "000220130", scheduleItems: [{ status: "busy",
        start: { dateTime: "2019-03-15T19:00:00.0000000", timeZone: "UTC" },
        end: { dateTime: "2019-03-15T21:00:00.0000000", timeZone: "UTC" },
      }] },
      { scheduleId: "meganb@contoso.com", error: { message: "provider secret" } },
    ] }));
    await expect(microsoftCalendarFreeBusy(connection, { ...window, scheduleIds: ["AdeleV@contoso.com", "meganb@contoso.com"] })).resolves.toEqual([
      { id: "adelev@contoso.com", kind: "known", periods: [{ status: "busy", start: "2019-03-15T19:00:00.000Z", end: "2019-03-15T21:00:00.000Z" }] },
      { id: "meganb@contoso.com", kind: "unavailable" },
    ]);
    expect(calls[0].url).toBe("https://graph.microsoft.com/v1.0/me/calendar/getSchedule");
    await expect(calls[0].json()).resolves.toMatchObject({ schedules: ["adelev@contoso.com", "meganb@contoso.com"], startTime: { dateTime: "2019-03-15T16:00:00.000", timeZone: "UTC" } });
  });

  test("personal calendar availability requires a complete calendar view and known showAs values", async () => {
    const { connection, calls } = provider(
      Response.json({ value: [graphEvent] }), Response.json({ value: [{ ...graphEvent, showAs: "unknown" }] }),
      Response.json({ value: [], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=next" }),
      new Response(null, { status: 503 }),
    );
    await expect(microsoftCalendarOwnFreeBusy(connection, range)).resolves.toMatchObject({ kind: "known", periods: [{ status: "busy" }] });
    await expect(microsoftCalendarOwnFreeBusy(connection, range)).resolves.toEqual({ id: "primary", kind: "unavailable" });
    await expect(microsoftCalendarOwnFreeBusy(connection, range)).resolves.toEqual({ id: "primary", kind: "unavailable" });
    expect(calls.every((call) => new URL(call.url).pathname === "/v1.0/me/calendarView")).toBe(true);
  });

  // Create response projected from example 1, with dates adjusted to UTC for this request.
  // The 412 is a synthesized fault, not a Microsoft event-specific response example.
  // https://learn.microsoft.com/en-us/graph/api/user-post-events?view=graph-rest-1.0
  // https://learn.microsoft.com/en-us/graph/api/event-update?view=graph-rest-1.0
  // https://learn.microsoft.com/en-us/graph/errors
  test("uses Graph's transactionId for creation and preserves the observed weak ETag verbatim for updates", async () => {
    const transactionId = "7E163156-7762-4BEB-A1C6-729EA81755A7";
    const created = { id: "AAMkAGI1AAAt9AHjAAA=", subject: "Let's go brunch", "@odata.etag": 'W/"ZlnW4RIAV06KYYwlrfNZvQAALfZeRQ=="',
      start: { dateTime: "2017-04-15T19:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2017-04-15T21:00:00.0000000", timeZone: "UTC" }, isAllDay: false,
    };
    const newEtag = 'W/"new-version"';
    const { connection, calls } = provider(Response.json(created, { status: 201 }),
      Response.json({ ...created, subject: "New title", "@odata.etag": newEtag }), new Response(null, { status: 412 }));
    const create = { title: created.subject, time: { start: "2017-04-15T12:00:00-07:00", end: "2017-04-15T14:00:00-07:00" }, transactionId };
    await expect(microsoftCalendarCreate(connection, create)).resolves.toMatchObject({ kind: "accepted", eventId: created.id, event: { version: created["@odata.etag"] } });
    const update = { eventId: created.id, observedVersion: created["@odata.etag"], changes: { title: "New title" } };
    await expect(microsoftCalendarUpdate(connection, update)).resolves.toMatchObject({ kind: "accepted", event: { version: newEtag } });
    await expect(microsoftCalendarUpdate(connection, update)).resolves.toEqual({ kind: "stale" });
    await expect(microsoftCalendarUpdate(connection, { ...update, observedVersion: "*" })).resolves.toEqual({ kind: "refused", reason: "invalid_input" });
    expect(calls.map((request) => request.method)).toEqual(["POST", "PATCH", "PATCH"]);
    expect(calls[0].url).toBe("https://graph.microsoft.com/v1.0/me/events");
    expect(calls[1].url).toBe("https://graph.microsoft.com/v1.0/me/events/AAMkAGI1AAAt9AHjAAA%3D");
    expect(calls[1].headers.get("if-match")).toBe(created["@odata.etag"]);
    await expect(calls[0].json()).resolves.toMatchObject({ transactionId, start: { dateTime: "2017-04-15T19:00:00.000", timeZone: "UTC" } });
    await expect(calls[1].json()).resolves.toEqual({ subject: "New title" });
  });

  // The text body shape and first line are projected from example 2 of Get message. The folder
  // page, HTML response, query and recipients are synthesized from the other referenced schemas.
  // https://learn.microsoft.com/en-us/graph/api/mailfolder-list-messages?view=graph-rest-1.0
  // https://learn.microsoft.com/en-us/graph/api/message-get?view=graph-rest-1.0
  // https://learn.microsoft.com/en-us/graph/search-query-parameter
  // https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0
  test("uses the Inbox collection for search and open, and accepts Graph's empty 202 send response", async () => {
    const summary = { id: "AAMkAGI1AAAoZCfHAAA=", subject: "Welcome to our group!" };
    const text = "Welcome to our group, Dana!";
    const { connection, calls } = provider(Response.json({ value: [summary] }),
      Response.json({ ...summary, body: { contentType: "text", content: text } }),
      Response.json({ ...summary, body: { contentType: "html", content: "<b>Hidden</b>" } }), new Response(null, { status: 202 }));
    await expect(microsoftSearchInbox(connection, { query: "pizza" })).resolves.toMatchObject({ kind: "complete", items: [summary] });
    await expect(microsoftOpenMessage(connection, { messageId: summary.id })).resolves.toMatchObject({ kind: "found", item: { body: { kind: "text", text } } });
    await expect(microsoftOpenMessage(connection, { messageId: summary.id })).resolves.toMatchObject({ kind: "found", item: { body: { kind: "unavailable" } } });
    await expect(microsoftSend(connection, mail)).resolves.toEqual({ kind: "accepted", messageId: null });
    const search = new URL(calls[0].url);
    expect(search.pathname).toBe("/v1.0/me/mailFolders/inbox/messages");
    expect(search.searchParams.get("$search")).toBe('"pizza"');
    expect(calls[1].headers.get("prefer")).toBe('outlook.body-content-type="text"');
    expect(new URL(calls[1].url).pathname).toBe("/v1.0/me/mailFolders/inbox/messages/AAMkAGI1AAAoZCfHAAA%3D");
    expect(calls[3].url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    await expect(calls[3].json()).resolves.toEqual({ message: { subject: mail.subject, body: { contentType: "Text", content: mail.text },
      toRecipients: mail.to.map((address) => ({ emailAddress: { address } })) } });
  });
});

describe("provider failure contracts (synthesized fault responses)", () => {
  test.each([gmailSend, microsoftSend])("classifies a refusal and ambiguous failures without retrying or returning private details", async (send) => {
    const { connection, calls } = provider(new Error("fixture-token, recipient, transport details"),
      Response.json({ error: "provider secret" }, { status: 503 }),
      Response.json({ error: "provider secret" }, { status: 408 }),
      Response.redirect("https://attacker.example.test/collect", 307),
      Response.json({ error: "provider secret" }, { status: 403 }));
    for (let index = 0; index < 4; index++) {
      await expect(send(connection, mail)).resolves.toEqual({ kind: "uncertain" });
      expect(calls).toHaveLength(index + 1);
    }
    await expect(send(connection, mail)).resolves.toEqual({ kind: "refused", reason: "provider_rejected" });
    expect(calls).toHaveLength(5);
  });

  test("preserves a Gmail acknowledgment when the response body is lost, without guessing a message ID", async () => {
    const { connection } = provider(new Response(new ReadableStream({ start(controller) { controller.error(new Error("lost body")); } })));
    await expect(gmailSend(connection, mail)).resolves.toEqual({ kind: "accepted", messageId: null });
  });

  test("does not retry either event create after an ambiguous transport failure", async () => {
    const google = provider(new Error("response lost"));
    const graph = provider(new Error("response lost"));
    await expect(googleCalendarCreate(google.connection, { ...draft, eventId: googleEvent.id })).resolves.toEqual({ kind: "uncertain" });
    await expect(microsoftCalendarCreate(graph.connection, { ...draft, transactionId: "7E163156-7762-4BEB-A1C6-729EA81755A7" })).resolves.toEqual({ kind: "uncertain" });
    expect([google.calls.length, graph.calls.length]).toEqual([1, 1]);
  });

  test("rejects oversized response bodies and malformed access tokens", async () => {
    const { connection, calls } = provider(new Response(`"${"a".repeat(1024 * 1024)}"`));
    await expect(gmailSearchInbox(connection, {})).resolves.toEqual({ kind: "unavailable" });
    await expect(gmailSend({ ...connection, accessToken: "bad\r\ninjected" }, mail)).resolves.toEqual({ kind: "refused", reason: "provider_rejected" });
    expect(calls).toHaveLength(1);
  });
});
