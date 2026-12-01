import { describe, expect, it, vi } from "vitest";
import { CaldavClient, type CaldavCreate, type CaldavEventRef, type CaldavFetch } from "../src/connectors/caldav";

const ORIGIN = "https://calendar.example.test";
const CALENDAR = ORIGIN + "/owner/work/";
const WINDOW = { start: "2026-11-23T00:00:00Z", end: "2026-11-28T00:00:00Z" };
const SIGNAL = new AbortController().signal;
const EVENT_REF: CaldavEventRef = {
  calendarUrl: CALENDAR, href: CALENDAR + "standup.ics", uid: "standup", recurrenceId: null, etag: '"version-1"',
};
const DRAFT: CaldavCreate = {
  calendarUrl: CALENDAR, operationId: "standup", title: "Team, notes; and updates",
  range: { kind: "utc", start: "2026-11-23T02:00:00Z", end: "2026-11-23T02:30:00Z" },
};

function stub(fetch: CaldavFetch, endpoint = ORIGIN) {
  return new CaldavClient({
    endpoint, credential: { kind: "basic", username: "fixture", password: "synthetic" }, transport: { kind: "public", fetch },
  });
}

function multi(...responses: string[]): Response {
  return new Response(`<x:multistatus xmlns:x="DAV:" xmlns:y="urn:ietf:params:xml:ns:caldav">${responses.join("")}</x:multistatus>`, { status: 207 });
}

function row(href: string, good: string, failed?: string): string {
  return `<x:response><x:href>${href}</x:href><x:propstat><x:prop>${good}</x:prop><x:status>HTTP/1.1 200 OK</x:status></x:propstat>` +
    (failed ? `<x:propstat><x:prop>${failed}</x:prop><x:status>HTTP/1.1 404 Not Found</x:status></x:propstat>` : "") + "</x:response>";
}

function ics(...lines: string[]): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", ...lines, "END:VCALENDAR", ""].join("\r\n");
}

function event(...lines: string[]): string[] {
  return ["BEGIN:VEVENT", "UID:standup", "DTSTAMP:20261122T010000Z", ...lines, "END:VEVENT"];
}

function expanded(body: string, href = "/owner/work/standup.ics", etag = EVENT_REF.etag): Response {
  return multi(row(href, `<x:getetag>${etag}</x:getetag><y:calendar-data><![CDATA[${body}]]></y:calendar-data>`));
}

function item(body: string, etag = EVENT_REF.etag ?? ""): Response {
  return new Response(body, { headers: { ETag: etag } });
}

describe("CalDAV discovery and transport", () => {
  it("follows a validated discovery redirect, verifies namespaces and honors per-property status", async () => {
    const fetch = vi.fn<CaldavFetch>()
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { Location: "/dav/" } }))
      .mockResolvedValueOnce(multi(row("/dav/", '<x:current-user-principal><x:href>/owner/</x:href></x:current-user-principal>')))
      .mockResolvedValueOnce(multi(row("/owner/", '<y:calendar-home-set><x:href>/owner/</x:href></y:calendar-home-set>')))
      .mockResolvedValueOnce(multi(
        row("/owner/", '<x:resourcetype><x:collection/></x:resourcetype>'),
        row("/owner/%77ork/", '<x:resourcetype><x:collection/><y:calendar/></x:resourcetype><x:displayname>Work &amp; Travel</x:displayname>'),
        row("/owner/tasks/", '<x:resourcetype><y:calendar/></x:resourcetype><y:supported-calendar-component-set><y:comp name="VTODO"/></y:supported-calendar-component-set>'),
        row("/owner/personal/", '<x:resourcetype><y:calendar/></x:resourcetype>', '<x:displayname>ignored</x:displayname>'),
        row("/owner/other/", '<x:resourcetype><calendar xmlns="example:foreign"/></x:resourcetype>'),
      ));
    await expect(stub(fetch, "https://CALENDAR.example.test:443/.well-known/caldav").listCalendars(SIGNAL))
      .resolves.toEqual([{ url: CALENDAR, name: "Work & Travel" }, { url: ORIGIN + "/owner/personal/", name: null }]);
    expect(fetch.mock.calls.map(([url, init]) => [url, init.method, init.redirect, new Headers(init.headers).get("Depth")])).toEqual([
      [ORIGIN + "/.well-known/caldav", "PROPFIND", "manual", "0"],
      [ORIGIN + "/dav/", "PROPFIND", "manual", "0"],
      [ORIGIN + "/owner/", "PROPFIND", "manual", "0"],
      [ORIGIN + "/owner/", "PROPFIND", "manual", "1"],
    ]);
    expect(fetch.mock.calls.every(([, options]) => new Headers(options.headers).get("Authorization") === "Basic Zml4dHVyZTpzeW50aGV0aWM=")).toBe(true);
  });

  it.each([
    "http://calendar.example.test/", "https://127.1/", "https://2130706433/", "https://[::1]/", "https://example.local/",
    "https://example.test./", "https://example.test:25/", "https:///example.test/", "https://example.test/#",
    "https://example.test/?", "https://@example.test/", "https://%65xample.test/", "https://example.test/%2e%2e/dav",
    "https://example.test/dav%2Fcalendar", "https://example.test/dav%252Fcalendar", "https://example.test/a\\b",
  ])("rejects a nonpublic or ambiguous endpoint %s before fetch", (endpoint) => {
    const fetch = vi.fn<CaldavFetch>();
    expect(() => stub(fetch, endpoint)).toThrow(expect.objectContaining({ code: "invalid-endpoint" }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the chosen TLS port for a self-hosted calendar", async () => {
    const fetch = vi.fn<CaldavFetch>().mockResolvedValue(new Response(null, { status: 403 }));
    await expect(stub(fetch, "https://calendar.example.test:8443/").listCalendars(SIGNAL))
      .rejects.toMatchObject({ code: "auth" });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["https://calendar.example.test:8443/"]);
  });

  it.each([
    ["redirect", () => new Response(null, { status: 302, headers: { Location: "https://other.example.test/calendar" } })],
    ["invalid-response", () => multi(row("/", "<x:current-user-principal><x:href>//other.example.test/owner/</x:href></x:current-user-principal>"))],
  ] as const)("refuses a cross-origin discovery target (%s)", async (code, response) => {
    const fetch = vi.fn<CaldavFetch>().mockImplementation(async () => response());
    await expect(stub(fetch).listCalendars(SIGNAL)).rejects.toMatchObject({ code });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("validates all home-set targets before sending another discovery request", async () => {
    const fetch = vi.fn<CaldavFetch>()
      .mockResolvedValueOnce(multi(row("/", "<x:current-user-principal><x:href>/owner/</x:href></x:current-user-principal>")))
      .mockResolvedValueOnce(multi(row("/owner/", "<y:calendar-home-set><x:href>/owner/</x:href><x:href>//other.example.test/</x:href></y:calendar-home-set>")));
    await expect(stub(fetch).listCalendars(SIGNAL)).rejects.toMatchObject({ code: "invalid-response" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("allows HTTP only within an explicit loopback fixture origin", async () => {
    const origin = "http://127.0.0.1:5232";
    const fetch = vi.fn<CaldavFetch>().mockResolvedValue(multi());
    const transport = { kind: "fixture", origin, fetch } as const;
    const credential = { kind: "bearer", token: "synthetic" } as const;
    const client = new CaldavClient({ endpoint: origin, transport, credential });
    await expect(client.listEvents(origin + "/owner/work/", WINDOW, SIGNAL)).resolves.toEqual([]);
    expect(() => new CaldavClient({ endpoint: "http://127.0.0.1:5233", transport, credential }))
      .toThrow(expect.objectContaining({ code: "invalid-endpoint" }));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("bounds body bytes and cancels both blocked fetch and stalled body reads", async () => {
    const fetch = vi.fn<CaldavFetch>().mockResolvedValueOnce(new Response("A".repeat(1_048_577), { status: 207 }));
    const client = stub(fetch);
    await expect(client.listEvents(CALENDAR, WINDOW, SIGNAL)).rejects.toMatchObject({ code: "limit" });
    const blocked = new AbortController();
    fetch.mockImplementationOnce(() => new Promise(() => {}));
    const fetching = client.listEvents(CALENDAR, WINDOW, blocked.signal);
    blocked.abort(new Error("private reason"));
    await expect(fetching).rejects.toMatchObject({ code: "aborted", message: "CalDAV: aborted" });
    const cancel = vi.fn();
    const bodyReading = new AbortController();
    fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      pull() { setTimeout(() => bodyReading.abort(), 0); },
      cancel,
    }), { status: 207 }));
    await expect(client.listEvents(CALENDAR, WINDOW, bodyReading.signal)).rejects.toMatchObject({ code: "aborted" });
    expect(cancel).toHaveBeenCalledOnce();
    await expect(client.listEvents(CALENDAR, WINDOW, bodyReading.signal)).rejects.toMatchObject({ code: "aborted" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe("CalDAV event and free/busy reads", () => {
  it("keeps all-day dates and distinct occurrence identity, leaving recurrence expansion to the server", async () => {
    const text = ics(
      ...event("RECURRENCE-ID;VALUE=DATE:20261123", "DTSTART;VALUE=DATE:20261124", "DTEND;VALUE=DATE:20261126", "SUMMARY:On retreat"),
      ...event("RECURRENCE-ID;VALUE=DATE:20261126", "DTSTART;VALUE=DATE:20261126", "SUMMARY:On retreat"),
    );
    const fetch = vi.fn<CaldavFetch>().mockResolvedValueOnce(expanded(text)).mockResolvedValueOnce(expanded(
      ics(...event("DTSTART:20261123T020000Z", "DURATION:PT30M", "RRULE:FREQ=DAILY")), "/owner/work/ignored.ics",
    ));
    const client = stub(fetch);
    await expect(client.listEvents(CALENDAR, WINDOW, SIGNAL)).resolves.toMatchObject([
      {
        kind: "occurrence", ref: { ...EVENT_REF, recurrenceId: { kind: "date", iso: "2026-11-23" } },
        start: { kind: "date", iso: "2026-11-24" }, end: { kind: "date", iso: "2026-11-26" },
      },
      {
        kind: "occurrence", ref: { ...EVENT_REF, recurrenceId: { kind: "date", iso: "2026-11-26" } },
        start: { kind: "date", iso: "2026-11-26" }, end: { kind: "date", iso: "2026-11-27" },
      },
    ]);
    expect(fetch.mock.calls[0][1].body).toContain('<c:expand start="20261123T000000Z" end="20261128T000000Z"/>');
    await expect(client.listEvents(CALENDAR, WINDOW, SIGNAL)).resolves.toEqual([{ kind: "unexpanded", href: CALENDAR + "ignored.ics" }]);
  });

  it("returns only clipped busy intervals from standard periods and Radicale's per-occurrence form", async () => {
    const response = ics(
      "BEGIN:VFREEBUSY", "SUMMARY:Private title", "DTSTART:20261123T000000Z", "DTEND:20261128T000000Z",
      "FREEBUSY:20261122T230000Z/20261123T010000Z,20261123T030000Z/PT1H",
      "FREEBUSY;FBTYPE=FREE:20261123T010000Z/20261123T030000Z", "END:VFREEBUSY",
      "BEGIN:VFREEBUSY", "DTSTART:20261123T100000Z", "DTEND:20261123T110000Z", "FBTYPE:BUSY-TENTATIVE", "END:VFREEBUSY",
    );
    const fetch = vi.fn<CaldavFetch>().mockResolvedValue(new Response(response));
    await expect(stub(fetch).freeBusy(CALENDAR, WINDOW, SIGNAL)).resolves.toEqual([
      { start: "2026-11-23T00:00:00Z", end: "2026-11-23T01:00:00Z" },
      { start: "2026-11-23T03:00:00Z", end: "2026-11-23T04:00:00Z" },
      { start: "2026-11-23T10:00:00Z", end: "2026-11-23T11:00:00Z" },
    ]);
    expect(fetch.mock.calls[0][1].body).toContain("<c:free-busy-query");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid windows and unsafe or incomplete REPORT data", async () => {
    const text = ics(...event("DTSTART:20261123T020000Z"));
    const fetch = vi.fn<CaldavFetch>()
      .mockResolvedValueOnce(expanded(text, "/owner/work-other/standup.ics"))
      .mockResolvedValueOnce(multi(row("/owner/work/standup.ics", "", "<y:calendar-data/>")))
      .mockResolvedValueOnce(new Response('<!DOCTYPE x [<!ENTITY injected "text">]><x:multistatus xmlns:x="DAV:"/>', { status: 207 }))
      .mockResolvedValueOnce(expanded(ics(...event("DTSTART;VALUE=DATE:20261131"))));
    const client = stub(fetch);
    await expect(client.listEvents(CALENDAR, { ...WINDOW, start: "2026-11-22T00:00:00" }, SIGNAL)).rejects.toMatchObject({ code: "invalid-input" });
    await expect(client.listEvents(CALENDAR, { ...WINDOW, end: "2027-06-01T00:00:00Z" }, SIGNAL)).rejects.toMatchObject({ code: "invalid-input" });
    for (let rejected = 0; rejected < 4; rejected++) {
      await expect(client.listEvents(CALENDAR, WINDOW, SIGNAL)).rejects.toMatchObject({ code: "invalid-response" });
    }
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});

describe("CalDAV writes", () => {
  it("uses a stable UID and path and reconciles a lost acknowledgement and a replay", async () => {
    let stored: string | undefined;
    const fetch = vi.fn<CaldavFetch>(async (url, options) => {
      expect(url).toBe(EVENT_REF.href);
      if (options.method === "GET") return item(stored ?? "", '"actual"');
      expect(options.method).toBe("PUT");
      expect(new Headers(options.headers).get("If-None-Match")).toBe("*");
      expect(options.body).toContain("UID:standup");
      if (stored) return new Response("private conflict body", { status: 412 });
      if (typeof options.body !== "string") throw new Error("missing request body");
      stored = options.body;
      throw new Error("private transport detail");
    });
    const client = stub(fetch);
    const reconciled = { kind: "applied", ref: { ...EVENT_REF, etag: '"actual"' }, reconciled: true };
    await expect(client.createEvent(DRAFT, SIGNAL)).resolves.toEqual(reconciled);
    await expect(client.createEvent(DRAFT, SIGNAL)).resolves.toEqual(reconciled);
    await expect(client.createEvent({ ...DRAFT, title: "Different content" }, SIGNAL)).resolves.toEqual({ kind: "conflict" });
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["PUT", "GET", "PUT", "GET", "PUT", "GET"]);
  });

  it("patches the stored original with the approved ETag and reads back after a failed acknowledgement", async () => {
    let stored = ics(...event(
      "DTSTART;VALUE=DATE:20261123", "DURATION:P2D", "SUMMARY:Original", "LOCATION:Room 4",
      "ATTENDEE;CN=Test Person:mailto:fixture@example.test", "X-PRESERVE:raw",
      "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Original alarm", "TRIGGER:-PT10M", "END:VALARM",
    ));
    const fetch = vi.fn<CaldavFetch>()
      .mockImplementationOnce(async () => item(stored))
      .mockImplementationOnce(async (_url, init) => {
        expect(init.method).toBe("PUT");
        expect(new Headers(init.headers).get("If-Match")).toBe(EVENT_REF.etag);
        expect(new Headers(init.headers).get("If-None-Match")).toBeNull();
        expect(init.redirect).toBe("manual");
        if (typeof init.body !== "string") throw new Error("missing request body");
        stored = init.body;
        return new Response("private error", { status: 502 });
      })
      .mockImplementationOnce(async () => item(stored, '"version-2"'))
      .mockImplementationOnce(async () => item(stored, '"version-2"'));
    const client = stub(fetch);
    await expect(client.changeEvent({ ref: EVENT_REF, title: "Updated" }, SIGNAL)).resolves.toEqual({
      kind: "applied", ref: { ...EVENT_REF, etag: '"version-2"' }, reconciled: true,
    });
    for (const retained of ["DTSTART;VALUE=DATE:20261123", "DURATION:P2D", "SUMMARY:Updated", "LOCATION:Room 4", "ATTENDEE;", "X-PRESERVE:raw", "DESCRIPTION:Original alarm"]) {
      expect(stored).toContain(retained);
    }
    await expect(client.changeEvent({ ref: EVENT_REF, title: "Wrong version" }, SIGNAL)).resolves.toEqual({ kind: "conflict" });
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "PUT", "GET", "GET"]);
  });

  it("keeps stored overrides' recurrence IDs and refuses to invent a missing override", async () => {
    const original = ics(
      ...event("DTSTART:20261123T020000Z", "DTEND:20261123T023000Z", "RRULE:FREQ=DAILY"),
      ...event("RECURRENCE-ID:20261124T020000Z", "DTSTART:20261124T040000Z", "DTEND:20261124T043000Z", "SUMMARY:Moved"),
    );
    const fetch = vi.fn<CaldavFetch>()
      .mockResolvedValueOnce(item(original))
      .mockResolvedValueOnce(item(original))
      .mockResolvedValueOnce(new Response(null, { status: 204, headers: { ETag: '"version-2"' } }));
    const client = stub(fetch);
    const missingRef = { ...EVENT_REF, recurrenceId: { kind: "utc", iso: "2026-11-25T02:00:00Z" } } as const;
    await expect(client.changeEvent({ ref: missingRef, title: "New override" }, SIGNAL)).rejects.toMatchObject({ code: "unsupported" });
    const override = { ...EVENT_REF, recurrenceId: { kind: "utc", iso: "2026-11-24T02:00:00Z" } } as const;
    await expect(client.changeEvent({
      ref: override, range: { kind: "utc", start: "2026-11-24T05:00:00Z", end: "2026-11-24T05:30:00Z" },
    }, SIGNAL)).resolves.toMatchObject({ kind: "applied", ref: { recurrenceId: override.recurrenceId } });
    const body = fetch.mock.calls[2][1].body;
    expect(body).toContain("RECURRENCE-ID:20261124T020000Z");
    expect(body).toContain("RRULE:FREQ=DAILY");
    expect(body).toContain("DTSTART:20261124T050000Z");
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "GET", "PUT"]);
  });

  it("matches an expanded UTC recurrence ID to a fixed-offset override without rewriting it", async () => {
    const original = ics(
      "BEGIN:VTIMEZONE", "TZID:Fixture/Fixed", "BEGIN:STANDARD", "DTSTART:19700101T000000",
      "TZOFFSETFROM:+0700", "TZOFFSETTO:+0700", "END:STANDARD", "END:VTIMEZONE",
      ...event("DTSTART;TZID=Fixture/Fixed:20261123T090000", "RRULE:FREQ=DAILY"),
      ...event("RECURRENCE-ID;TZID=Fixture/Fixed:20261124T090000", "DTSTART;TZID=Fixture/Fixed:20261124T110000", "SUMMARY:Moved"),
    );
    const fetch = vi.fn<CaldavFetch>()
      .mockResolvedValueOnce(item(original))
      .mockResolvedValueOnce(new Response(null, { status: 204, headers: { ETag: '"version-2"' } }));
    const ref = { ...EVENT_REF, recurrenceId: { kind: "utc", iso: "2026-11-24T02:00:00Z" } } as const;
    await expect(stub(fetch).changeEvent({ ref, title: "Moved again" }, SIGNAL)).resolves.toMatchObject({ kind: "applied" });
    const body = fetch.mock.calls[1][1].body;
    expect(body).toContain("RECURRENCE-ID;TZID=Fixture/Fixed:20261124T090000");
    expect(body).toContain("DTSTART;TZID=Fixture/Fixed:20261124T110000");
    expect(body).toContain("RRULE:FREQ=DAILY");
    expect(body).toContain("SUMMARY:Moved again");
  });

  it("keeps writes conditional during a race and leaves failures without readback evidence uncertain", async () => {
    const before = ics(...event("DTSTART:20261123T020000Z", "DTEND:20261123T023000Z", "SUMMARY:Before"));
    const other = ics(...event("DTSTART:20261123T020000Z", "DTEND:20261123T023000Z", "SUMMARY:Another edit"));
    const fetch = vi.fn<CaldavFetch>()
      .mockResolvedValueOnce(item(before))
      .mockResolvedValueOnce(new Response(null, { status: 412 }))
      .mockResolvedValueOnce(item(other, '"other"'))
      .mockRejectedValue(new Error("private transport detail"));
    const client = stub(fetch);
    await expect(client.changeEvent({ ref: EVENT_REF, title: "Mine" }, SIGNAL)).resolves.toEqual({ kind: "conflict" });
    await expect(client.createEvent(DRAFT, SIGNAL)).resolves.toEqual({ kind: "uncertain" });
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "PUT", "GET", "PUT", "GET"]);
  });

  it("rejects weak ETags, handles outside the calendar, and redirects before a write can continue", async () => {
    const fetch = vi.fn<CaldavFetch>()
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: "https://other.example.test/" } }));
    const client = stub(fetch);
    await expect(client.changeEvent({ ref: { ...EVENT_REF, etag: 'W/"weak"' }, title: "No" }, SIGNAL))
      .rejects.toMatchObject({ code: "invalid-input" });
    await expect(client.changeEvent({ ref: { ...EVENT_REF, href: ORIGIN + "/elsewhere.ics" }, title: "No" }, SIGNAL))
      .rejects.toMatchObject({ code: "invalid-input" });
    await expect(client.createEvent(DRAFT, SIGNAL)).rejects.toMatchObject({ code: "redirect" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
