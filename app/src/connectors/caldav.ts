import ICAL from "ical.js";
import { SaxesParser } from "saxes";

export type CaldavFetch = (url: string, init: RequestInit) => Promise<Response>;
export type CaldavTransport =
  // The broker's transport checks public DNS at dial time and must honor redirect and signal.
  | { kind: "public"; fetch: CaldavFetch }
  | { kind: "fixture"; origin: string; fetch: CaldavFetch };
export type CaldavCredential =
  | { kind: "basic"; username: string; password: string }
  | { kind: "bearer"; token: string };

export type CaldavErrorCode =
  | "invalid-endpoint" | "invalid-input" | "aborted" | "timeout" | "network"
  | "redirect" | "auth" | "unsupported" | "http" | "invalid-response" | "limit";

export class CaldavError extends Error {
  readonly code: CaldavErrorCode;

  constructor(code: CaldavErrorCode) {
    super(`CalDAV: ${code}`);
    this.name = "CaldavError";
    this.code = code;
  }
}

export type CaldavCalendar = { url: string; name: string | null };
export type CaldavWindow = { start: string; end: string };
export type CaldavBusy = { start: string; end: string };
export type CaldavTime =
  | { kind: "date"; iso: string }
  | { kind: "utc"; iso: string }
  | { kind: "local"; iso: string; timeZone: string | null };
export type CaldavEventRef = {
  calendarUrl: string;
  href: string;
  uid: string;
  recurrenceId: CaldavTime | null;
  etag: string | null;
};
export type CaldavEvent =
  | { kind: "occurrence"; ref: CaldavEventRef; start: CaldavTime; end: CaldavTime; title: string | null; location: string | null; description: string | null }
  | { kind: "unexpanded"; href: string };
export type CaldavEventRange =
  | { kind: "date"; start: string; end: string }
  | { kind: "utc"; start: string; end: string };
type EventText = { title?: string; location?: string; description?: string };
export type CaldavCreate = EventText & { calendarUrl: string; operationId: string; range: CaldavEventRange };
export type CaldavChange = EventText & { ref: CaldavEventRef; range?: CaldavEventRange };
export type CaldavWrite =
  | { kind: "applied"; ref: CaldavEventRef; reconciled: boolean }
  | { kind: "conflict" | "missing" | "uncertain" };

const DAV = "DAV:";
const CALDAV = "urn:ietf:params:xml:ns:caldav";
const XMLNS = `xmlns:d="${DAV}" xmlns:c="${CALDAV}"`;
const MAX_BYTES = 1_048_576;
const MAX_RESULTS = 500;
const MAX_HOMES = 4;
const MAX_WINDOW = 93 * 86_400_000;
const TIMEOUT_MS = 12_000;
const ENCODER = new TextEncoder();
const RECURS = ["rrule", "rdate", "exrule", "exdate"];
const TEXT_FIELDS = [["title", "summary"], ["location", "location"], ["description", "description"]] as const;

function fail(code: CaldavErrorCode): never {
  throw new CaldavError(code);
}

function canonicalUrl(value: string, code: CaldavErrorCode, base?: URL): URL {
  if (!value || value.length > 2048 || /[\s\\?#\x00-\x1f\x7f]/u.test(value) ||
    /%(?![a-f\d]{2})|%(?:2f|5c|25|3f|23|0[0-9a-f]|1[0-9a-f]|7f)/i.test(value) ||
    /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(value)) fail(code);
  // WHATWG repairs malformed authorities such as https:/host and https:///host.
  if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^https?:\/\/[^/]/i.test(value)) fail(code);
  if (value.startsWith("///")) fail(code);
  const url = URL.parse(value, base?.href);
  if (!url || url.username || url.password || /^(?:https?:)?\/\/[^/]*[@%]/i.test(value)) fail(code);
  url.pathname = url.pathname.replace(/%[a-f\d]{2}/gi, (encoded) => {
    const decoded = String.fromCharCode(parseInt(encoded.slice(1), 16));
    return /[a-z\d._~-]/i.test(decoded) ? decoded : encoded.toUpperCase();
  });
  return url;
}

function publicHttps(url: URL): boolean {
  const host = url.hostname;
  return url.protocol === "https:" && (url.port === "" || (Number(url.port) > 0 && Number(url.port) !== 25)) && host.length <= 253 &&
    /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(host) &&
    !/\.\d+$|\.(?:localhost|local|internal|lan|home|corp|arpa|onion|invalid)$/i.test(host);
}

function authorization(credential: CaldavCredential): string {
  if (credential.kind === "bearer") {
    if (credential.token.length > 4096 || !/^[a-z\d._~+/-]+=*$/i.test(credential.token)) fail("invalid-input");
    return `Bearer ${credential.token}`;
  }
  const { username, password } = credential;
  if (!username || !password || username.includes(":") || /[\x00-\x1f\x7f]/.test(username + password) ||
    username.length + password.length > 4096) fail("invalid-input");
  return `Basic ${btoa(String.fromCharCode(...ENCODER.encode(`${username}:${password}`)))}`;
}

function operationSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
}

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) {
    fail(signal.reason instanceof DOMException && signal.reason.name === "TimeoutError" ? "timeout" : "aborted");
  }
}

function discard(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

async function responseText(response: Response, signal: AbortSignal): Promise<string> {
  if (Number(response.headers.get("Content-Length")) > MAX_BYTES) {
    discard(response);
    fail("limit");
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const parts: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      checkSignal(signal);
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) fail("limit");
      parts.push(decoder.decode(value, { stream: true }));
    }
    checkSignal(signal);
    return parts.join("") + decoder.decode();
  } catch (error) {
    cancel();
    checkSignal(signal);
    if (error instanceof CaldavError) throw error;
    fail("invalid-response");
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

type Xml = { ns: string; name: string; text: string; attrs: Record<string, string>; children: Xml[] };

function parseXml(body: string): Xml {
  const parser = new SaxesParser({ xmlns: true });
  const stack: Xml[] = [];
  let root: Xml | undefined;
  let nodes = 0;
  parser.on("doctype", () => fail("invalid-response"));
  parser.on("error", () => fail("invalid-response"));
  parser.on("opentag", (tag) => {
    if (++nodes > 16_000 || stack.length >= 24) fail("limit");
    const attrs: Record<string, string> = Object.create(null);
    for (const attr of Object.values(tag.attributes)) {
      if (attr.uri === "") attrs[attr.local] = attr.value;
    }
    const node: Xml = { ns: tag.uri, name: tag.local, text: "", attrs, children: [] };
    const parent = stack.at(-1);
    if (parent) parent.children.push(node);
    else root = node;
    stack.push(node);
  });
  const append = (text: string) => {
    const node = stack.at(-1);
    if (node) node.text += text;
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => { stack.pop(); });
  parser.write(body).close();
  if (!root || root.ns !== DAV || root.name !== "multistatus") fail("invalid-response");
  return root;
}

function children(node: Xml, ns: string, name: string): Xml[] {
  return node.children.filter((child) => child.ns === ns && child.name === name);
}

function child(node: Xml, ns: string, name: string): Xml | undefined {
  const matches = children(node, ns, name);
  if (matches.length > 1) fail("invalid-response");
  return matches[0];
}

function xmlText(node: Xml | undefined): string {
  if (!node || node.children.length !== 0) fail("invalid-response");
  return node.text;
}

function statusCode(node: Xml | undefined): number {
  const status = /^HTTP\/\d+(?:\.\d+)? ([1-5]\d\d)(?: |$)/.exec(xmlText(node).trim())?.[1];
  if (!status) fail("invalid-response");
  return Number(status);
}

type DavRow = { href: string; props: Map<string, Xml> };
function multistatus(body: string): DavRow[] {
  const rows = children(parseXml(body), DAV, "response");
  if (rows.length > MAX_RESULTS) fail("limit");
  return rows.map((row) => {
    const href = xmlText(child(row, DAV, "href")).trim();
    const status = child(row, DAV, "status");
    const propstats = children(row, DAV, "propstat");
    if (!href || (status && propstats.length) || (!status && !propstats.length)) fail("invalid-response");
    if (status && Math.floor(statusCode(status) / 100) !== 2) fail("invalid-response");
    const props = new Map<string, Xml>();
    for (const propstat of propstats) {
      const code = statusCode(child(propstat, DAV, "status"));
      const prop = child(propstat, DAV, "prop");
      if (!prop) fail("invalid-response");
      if (Math.floor(code / 100) !== 2) continue;
      for (const field of prop.children) {
        const key = field.ns + field.name;
        if (props.has(key)) fail("invalid-response");
        props.set(key, field);
      }
    }
    return { href, props };
  });
}

type Component = InstanceType<typeof ICAL.Component>;
type IcalTime = InstanceType<typeof ICAL.Time>;

function calendarData<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof CaldavError) throw error;
    fail("invalid-response");
  }
}

function parseCalendar(body: string): Component {
  // Bound the component tree before parsing or comparing it.
  const unfolded = body.replace(/\r?\n[ \t]/g, "");
  const stack: string[] = [];
  let count = 0;
  for (const [, directive, name] of unfolded.matchAll(/^(BEGIN|END):([^\r\n]*)/gim)) {
    if (!/^[a-z\d-]+$/i.test(name)) fail("invalid-response");
    const component = name.toLowerCase();
    if (directive.toLowerCase() === "begin") {
      if (stack.length === 0 && (count !== 0 || component !== "vcalendar")) fail("invalid-response");
      if (++count > MAX_RESULTS * 3 || stack.length >= 4) fail("limit");
      stack.push(component);
    } else if (stack.pop() !== component) {
      fail("invalid-response");
    }
  }
  if (!count || stack.length) fail("invalid-response");
  const calendar = new ICAL.Component(ICAL.parse(unfolded));
  if (calendar.name !== "vcalendar") fail("invalid-response");
  return calendar;
}

function utcIso(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

function timeMs(iso: string, kind: CaldavTime["kind"], code: CaldavErrorCode): number {
  const date = /^\d{4}-\d{2}-\d{2}$/;
  const local = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
  const value = kind === "utc" ? iso : kind === "date" ? `${iso}T00:00:00Z` : `${iso}Z`;
  const time = Date.parse(value);
  const valid = kind === "date" ? date.test(iso) : local.test(kind === "utc" ? iso.slice(0, -1) : iso);
  if (!valid || !Number.isFinite(time) || utcIso(time) !== value) fail(code);
  return time;
}

function queryWindow(window: CaldavWindow): { filter: string; start: number; end: number } {
  const start = timeMs(window.start.replace(/\.000Z$/, "Z"), "utc", "invalid-input");
  const end = timeMs(window.end.replace(/\.000Z$/, "Z"), "utc", "invalid-input");
  if (end <= start || end - start > MAX_WINDOW) fail("invalid-input");
  const wire = (ms: number) => utcIso(ms).replace(/[-:]/g, "");
  return { start, end, filter: `start="${wire(start)}" end="${wire(end)}"` };
}

function propertyTime(event: Component, name: string): CaldavTime | null {
  const properties = event.getAllProperties(name);
  if (properties.length === 0) return null;
  const property = properties[0];
  const [, , type, value, extra] = property.toJSON();
  if (properties.length !== 1 || extra !== undefined || typeof value !== "string") fail("invalid-response");
  const timeZone = property.getParameter("tzid");
  if (timeZone != null && (typeof timeZone !== "string" || !timeZone || timeZone.length > 255)) fail("invalid-response");
  if (type === "date" && timeZone == null) {
    timeMs(value, "date", "invalid-response");
    return { kind: "date", iso: value };
  }
  if (type !== "date-time") fail("invalid-response");
  if (value.endsWith("Z")) {
    if (timeZone != null) fail("invalid-response");
    timeMs(value, "utc", "invalid-response");
    return { kind: "utc", iso: value };
  }
  timeMs(value, "local", "invalid-response");
  return { kind: "local", iso: value, timeZone: timeZone ?? null };
}

function textProperty(event: Component, name: string): string | null {
  const properties = event.getAllProperties(name);
  if (properties.length === 0) return null;
  const value: unknown = properties[0].getFirstValue();
  if (properties.length !== 1 || typeof value !== "string") fail("invalid-response");
  return value;
}

function calendarUid(event: Component): string {
  const uid = textProperty(event, "uid");
  if (!uid || uid.length > 1024 || /[\x00-\x1f\x7f]/.test(uid)) fail("invalid-response");
  return uid;
}

function strongEtag(value: string | null): string | null {
  return value && value.length <= 512 && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value) ? value : null;
}

function setTime(event: Component, name: string, time: IcalTime): void {
  event.removeAllProperties(name);
  const property = new ICAL.Property(name);
  property.setValue(time);
  event.addProperty(property);
}

function endTime(event: Component, start: CaldavTime): CaldavTime {
  const end = propertyTime(event, "dtend");
  const durations = event.getAllProperties("duration");
  if (durations.length > 1 || (end && durations.length)) fail("invalid-response");
  if (end) return end;
  const duration: unknown = durations[0]?.getFirstValue();
  if (durations.length && !(duration instanceof ICAL.Duration)) fail("invalid-response");
  const time = ICAL.Time.fromString(start.iso, undefined);
  if (duration instanceof ICAL.Duration) {
    if (duration.isNegative || (start.kind === "date" && (duration.hours || duration.minutes || duration.seconds))) {
      fail("invalid-response");
    }
    time.addDuration(duration);
  } else if (start.kind === "date") {
    time.day += 1;
  }
  return { ...start, iso: time.toString() };
}

function sameTime(a: CaldavTime | null, b: CaldavTime | null): boolean {
  return a === null || b === null ? a === b :
    a.kind === b.kind && a.iso === b.iso && (a.kind !== "local" || (b.kind === "local" && a.timeZone === b.timeZone));
}

function matchesOccurrence(event: Component, expected: CaldavTime | null): boolean {
  const stored = propertyTime(event, "recurrence-id");
  if (sameTime(stored, expected)) return true;
  if (stored?.kind !== "local" || !stored.timeZone || expected?.kind !== "utc") return false;
  // Compare fixed-offset IDs after UTC expansion without evaluating recurrence rules from VTIMEZONE.
  const value: unknown = event.getFirstPropertyValue("recurrence-id");
  if (!(value instanceof ICAL.Time)) return false;
  const observance = value.zone.component?.getAllSubcomponents();
  const standard = observance?.length === 1 ? observance[0] : undefined;
  if (standard?.name !== "standard" || RECURS.some((name) => standard.hasProperty(name))) return false;
  const from: unknown = standard.getFirstPropertyValue("tzoffsetfrom");
  const to: unknown = standard.getFirstPropertyValue("tzoffsetto");
  return from instanceof ICAL.UtcOffset && to instanceof ICAL.UtcOffset && from.toSeconds() === to.toSeconds() &&
    timeMs(stored.iso, "local", "invalid-response") - to.toSeconds() * 1000 === timeMs(expected.iso, "utc", "invalid-input");
}

function checkedEventRange(event: Component): { start: CaldavTime; end: CaldavTime } {
  const start = propertyTime(event, "dtstart");
  if (!start) fail("invalid-response");
  const end = endTime(event, start);
  if ((start.kind === "date") !== (end.kind === "date") ||
    (start.kind === "date" && start.iso === end.iso)) fail("invalid-response");
  timeMs(end.iso, end.kind, "invalid-response");
  if (start.kind === end.kind && (start.kind !== "local" || (end.kind === "local" && start.timeZone === end.timeZone)) &&
    end.iso < start.iso) fail("invalid-response");
  return { start, end };
}

function applyPatch(event: Component, patch: EventText & { range?: CaldavEventRange }): void {
  for (const [field, name] of TEXT_FIELDS) {
    const value = patch[field];
    if (value === undefined) continue;
    if (value.length > (field === "description" ? 8192 : 1024) || /[\x00-\x08\x0b-\x1f\x7f]/.test(value)) fail("invalid-input");
    event.updatePropertyWithValue(name, value);
  }
  const range = patch.range;
  if (!range) return;
  const normalize = (value: string) => range.kind === "utc" ? value.replace(/\.000Z$/, "Z") : value;
  const end = timeMs(normalize(range.end), range.kind, "invalid-input");
  const start = timeMs(normalize(range.start), range.kind, "invalid-input");
  if (end <= start) fail("invalid-input");
  const calendarTime = (value: number) => range.kind === "date" ?
    ICAL.Time.fromDateString(utcIso(value).slice(0, 10)) : ICAL.Time.fromJSDate(new Date(value), true);
  setTime(event, "dtstart", calendarTime(start));
  setTime(event, "dtend", calendarTime(end));
  event.removeAllProperties("duration");
}

function fingerprint(component: Component): string {
  const props = component.getAllProperties().map((property) => {
    const [name, params, ...values] = property.toJSON();
    return JSON.stringify([name, Object.entries(params).sort(([a], [b]) => a.localeCompare(b)), ...values]);
  });
  return JSON.stringify([component.name, props.sort(), component.getAllSubcomponents().map(fingerprint).sort()]);
}

function busyPeriods(body: string, range: { start: number; end: number }): CaldavBusy[] {
  const calendar = parseCalendar(body);
  if (calendar.getAllSubcomponents().some((item) => item.name !== "vfreebusy")) fail("invalid-response");
  const busy: CaldavBusy[] = [];
  let periods = 0;
  const add = (start: number, end: number) => {
    if (++periods > MAX_RESULTS) fail("limit");
    if (end < start) fail("invalid-response");
    start = Math.max(start, range.start);
    end = Math.min(end, range.end);
    if (start < end) busy.push({ start: utcIso(start), end: utcIso(end) });
  };
  for (const component of calendar.getAllSubcomponents("vfreebusy")) {
    const properties = component.getAllProperties("freebusy");
    const fbtype = textProperty(component, "fbtype");
    if (!properties.length && fbtype !== null) {
      // Radicale emits one VFREEBUSY with DTSTART/DTEND and FBTYPE per occurrence.
      const start = propertyTime(component, "dtstart");
      const end = propertyTime(component, "dtend");
      if (start?.kind !== "utc" || end?.kind !== "utc") fail("invalid-response");
      if (fbtype.toUpperCase() !== "FREE") {
        add(timeMs(start.iso, "utc", "invalid-response"), timeMs(end.iso, "utc", "invalid-response"));
      }
    }
    for (const property of properties) {
      if (property.getParameter("fbtype")?.toString().toUpperCase() === "FREE") continue;
      for (const value of property.getValues()) {
        if (!(value instanceof ICAL.Period) || value.start.zone !== ICAL.Timezone.utcTimezone ||
          value.getEnd().zone !== ICAL.Timezone.utcTimezone) fail("invalid-response");
        add(value.start.toUnixTime() * 1000, value.getEnd().toUnixTime() * 1000);
      }
    }
  }
  return busy.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
}

export class CaldavClient {
  readonly #endpoint: URL;
  readonly #fetch: CaldavFetch;
  readonly #authorization: string;

  constructor(options: { endpoint: string; credential: CaldavCredential; transport: CaldavTransport }) {
    this.#endpoint = canonicalUrl(options.endpoint, "invalid-endpoint");
    const transport = options.transport;
    if (transport.kind === "fixture") {
      const fixture = canonicalUrl(transport.origin, "invalid-endpoint");
      if (!((fixture.protocol === "http:" && fixture.hostname === "127.0.0.1") ||
        (fixture.protocol === "https:" && fixture.hostname === "localhost")) || fixture.pathname !== "/" ||
        !fixture.port || fixture.origin !== this.#endpoint.origin) fail("invalid-endpoint");
    } else if (!publicHttps(this.#endpoint)) {
      fail("invalid-endpoint");
    }
    this.#fetch = transport.fetch;
    this.#authorization = authorization(options.credential);
  }

  async listCalendars(signal: AbortSignal): Promise<CaldavCalendar[]> {
    const deadline = operationSignal(signal);
    const entry = await this.#propfind(this.#endpoint, "0", "<d:current-user-principal/>", deadline);
    const principals = this.#discoveryHrefs(entry, DAV + "current-user-principal");
    if (principals.length !== 1) fail("invalid-response");
    const [principal] = principals;
    const profile = await this.#propfind(principal, "0", "<c:calendar-home-set/>", deadline);
    const homes = this.#discoveryHrefs(profile, CALDAV + "calendar-home-set");
    if (homes.length > MAX_HOMES) fail("limit");
    const calendars: CaldavCalendar[] = [];
    const urls = new Set<string>();
    for (const home of homes) {
      const listing = await this.#propfind(home, "1", "<d:resourcetype/><d:displayname/><c:supported-calendar-component-set/>", deadline);
      for (const row of listing.rows) {
        const url = this.#sameOrigin(row.href, listing.url, "invalid-response");
        const resource = row.props.get(DAV + "resourcetype");
        if (!resource) fail("invalid-response");
        if (!child(resource, CALDAV, "calendar")) continue;
        const supported = row.props.get(CALDAV + "supported-calendar-component-set");
        if (supported && !children(supported, CALDAV, "comp").some((node) => node.attrs.name === "VEVENT")) continue;
        if (urls.has(url.href)) continue;
        if (calendars.length >= MAX_RESULTS) fail("limit");
        urls.add(url.href);
        const displayName = row.props.get(DAV + "displayname");
        calendars.push({ url: url.href, name: displayName ? xmlText(displayName) : null });
      }
    }
    return calendars;
  }

  async listEvents(calendarUrl: string, window: CaldavWindow, signal: AbortSignal): Promise<CaldavEvent[]> {
    const url = this.#sameOrigin(calendarUrl, undefined, "invalid-input");
    const deadline = operationSignal(signal);
    const { filter } = queryWindow(window);
    const body = `<c:calendar-query ${XMLNS}><d:prop><d:getetag/><c:calendar-data><c:expand ${filter}/></c:calendar-data></d:prop>` +
      `<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range ${filter}/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const rows = multistatus(await this.#report(url, body, 207, deadline));
    return calendarData(() => {
      const events: CaldavEvent[] = [];
      const hrefs = new Set<string>();
      for (const row of rows) {
        const href = this.#resourceUrl(url, row.href, "invalid-response").href;
        if (hrefs.has(href)) fail("invalid-response");
        hrefs.add(href);
        const components = parseCalendar(xmlText(row.props.get(CALDAV + "calendar-data"))).getAllSubcomponents("vevent");
        if (!components.length) fail("invalid-response");
        if (components.some((event) => RECURS.some((name) => event.hasProperty(name)))) {
          events.push({ kind: "unexpanded", href });
          continue;
        }
        const tag = row.props.get(DAV + "getetag");
        const etag = tag ? strongEtag(xmlText(tag).trim()) : null;
        const uid = calendarUid(components[0]);
        const ids = new Set<string>();
        for (const event of components) {
          const recurrenceId = propertyTime(event, "recurrence-id");
          const id = JSON.stringify(recurrenceId);
          if (calendarUid(event) !== uid || ids.has(id) || (components.length > 1 && !recurrenceId)) fail("invalid-response");
          ids.add(id);
          events.push({
            kind: "occurrence",
            ref: { calendarUrl: url.href, href, etag, uid, recurrenceId },
            ...checkedEventRange(event),
            title: textProperty(event, "summary"),
            location: textProperty(event, "location"),
            description: textProperty(event, "description"),
          });
          if (events.length > MAX_RESULTS) fail("limit");
        }
      }
      return events;
    });
  }

  async freeBusy(calendarUrl: string, window: CaldavWindow, signal: AbortSignal): Promise<CaldavBusy[]> {
    const url = this.#sameOrigin(calendarUrl, undefined, "invalid-input");
    const deadline = operationSignal(signal);
    const range = queryWindow(window);
    const body = `<c:free-busy-query ${XMLNS}><c:time-range ${range.filter}/></c:free-busy-query>`;
    const text = await this.#report(url, body, 200, deadline);
    return calendarData(() => busyPeriods(text, range));
  }

  async createEvent(input: CaldavCreate, signal: AbortSignal): Promise<CaldavWrite> {
    const calendarUrl = this.#sameOrigin(input.calendarUrl, undefined, "invalid-input");
    if (!/^[a-z\d_-]{1,128}$/i.test(input.operationId)) fail("invalid-input");
    const href = this.#resourceUrl(calendarUrl, `${input.operationId}.ics`, "invalid-input");
    const deadline = operationSignal(signal);
    const calendar = new ICAL.Component("vcalendar");
    calendar.addPropertyWithValue("version", "2.0");
    calendar.addPropertyWithValue("prodid", "-//Giraffe//CalDAV//EN");
    const event = new ICAL.Component("vevent");
    calendar.addSubcomponent(event);
    event.addPropertyWithValue("uid", input.operationId);
    setTime(event, "dtstamp", ICAL.Time.fromJSDate(new Date(), true));
    applyPatch(event, input);
    const ref = { calendarUrl: calendarUrl.href, href: href.href, uid: input.operationId, recurrenceId: null, etag: null };
    return this.#put(href, ref, calendar, { "If-None-Match": "*" }, deadline, (stored) => {
      const items = stored.getAllSubcomponents();
      if (items.length !== 1 || items[0].name !== "vevent") return false;
      const found = items[0];
      if (calendarUid(found) !== ref.uid || found.hasProperty("recurrence-id") || RECURS.some((name) => found.hasProperty(name))) return false;
      const wanted = checkedEventRange(event);
      const actual = checkedEventRange(found);
      return sameTime(wanted.start, actual.start) && sameTime(wanted.end, actual.end) &&
        TEXT_FIELDS.every(([, name]) => (textProperty(found, name) ?? "") === (textProperty(event, name) ?? ""));
    });
  }

  async changeEvent(input: CaldavChange, signal: AbortSignal): Promise<CaldavWrite> {
    const { ref } = input;
    const calendarUrl = this.#sameOrigin(ref.calendarUrl, undefined, "invalid-input");
    const href = this.#resourceUrl(calendarUrl, ref.href, "invalid-input");
    const etag = strongEtag(ref.etag);
    if (!etag || (!input.range && TEXT_FIELDS.every(([field]) => input[field] === undefined))) fail("invalid-input");
    const deadline = operationSignal(signal);
    const stored = await this.#read(href, deadline);
    if (!stored) return { kind: "missing" };
    if (stored.etag !== etag) return { kind: "conflict" };
    const expected = calendarData(() => {
      const targets = stored.calendar.getAllSubcomponents("vevent").filter((event) =>
        calendarUid(event) === ref.uid && matchesOccurrence(event, ref.recurrenceId));
      if (targets.length > 1) fail("invalid-response");
      const target = targets[0];
      if (!target || target.getFirstProperty("recurrence-id")?.getParameter("range")) fail("unsupported");
      const original = checkedEventRange(target);
      if (RECURS.some((name) => target.hasProperty(name)) ||
        (input.range && ref.recurrenceId && (input.range.kind === "date") !== (original.start.kind === "date"))) fail("unsupported");
      applyPatch(target, input);
      return fingerprint(stored.calendar);
    });
    return this.#put(href, ref, stored.calendar, { "If-Match": etag }, deadline, (readback) => fingerprint(readback) === expected);
  }

  #sameOrigin(value: string, base: URL | undefined, code: CaldavErrorCode): URL {
    const url = canonicalUrl(value, code, base);
    if (url.origin !== this.#endpoint.origin) fail(code);
    return url;
  }

  #resourceUrl(calendar: URL, value: string, code: CaldavErrorCode): URL {
    const collection = calendar.pathname.endsWith("/") ? calendar.pathname : calendar.pathname + "/";
    const base = new URL(calendar.href);
    base.pathname = collection;
    const url = this.#sameOrigin(value, base, code);
    const name = url.pathname.slice(collection.length);
    if (!url.pathname.startsWith(collection) || !name || name.includes("/")) fail(code);
    return url;
  }

  async #request(url: URL, method: string, headers: HeadersInit, signal: AbortSignal, body?: string): Promise<Response> {
    checkSignal(signal);
    const outgoing = new Headers(headers);
    outgoing.set("Authorization", this.#authorization);
    let response: Response;
    let rejectAbort: () => void = () => {};
    const interrupted = new Promise<never>((_, reject) => { rejectAbort = () => reject(); });
    signal.addEventListener("abort", rejectAbort, { once: true });
    try {
      const request = this.#fetch(url.href, { method, headers: outgoing, signal, body, redirect: "manual" }).then((result) => {
        if (signal.aborted) discard(result);
        return result;
      });
      response = await Promise.race([request, interrupted]);
    } catch {
      checkSignal(signal);
      fail("network");
    } finally {
      signal.removeEventListener("abort", rejectAbort);
    }
    if (signal.aborted || response.redirected || (response.url && response.url !== url.href)) {
      discard(response);
      checkSignal(signal);
      fail("redirect");
    }
    return response;
  }

  #expect(response: Response, status: number): void {
    if (response.status === status) return;
    discard(response);
    if (response.status >= 300 && response.status < 400) fail("redirect");
    if (response.status === 401 || response.status === 403) fail("auth");
    if (response.status === 405 || response.status === 501) fail("unsupported");
    fail("http");
  }

  async #propfind(start: URL, depth: string, props: string, signal: AbortSignal): Promise<{ url: URL; rows: DavRow[] }> {
    let url = start;
    const body = `<d:propfind ${XMLNS}><d:prop>${props}</d:prop></d:propfind>`;
    for (let redirects = 0; ; redirects++) {
      const response = await this.#request(url, "PROPFIND", { Depth: depth, "Content-Type": "application/xml; charset=utf-8" }, signal, body);
      if (![301, 302, 307, 308].includes(response.status)) {
        this.#expect(response, 207);
        return { url, rows: multistatus(await responseText(response, signal)) };
      }
      const location = response.headers.get("Location");
      discard(response);
      if (!location || redirects >= 2) fail("redirect");
      url = this.#sameOrigin(location, url, "redirect");
    }
  }

  #discoveryHrefs(result: { url: URL; rows: DavRow[] }, property: string): URL[] {
    const rows = result.rows.filter((row) => {
      const href = this.#sameOrigin(row.href, result.url, "invalid-response");
      return href.pathname.replace(/\/$/, "") === result.url.pathname.replace(/\/$/, "");
    });
    if (rows.length !== 1) fail("invalid-response");
    const prop = rows[0].props.get(property);
    if (!prop) fail("unsupported");
    return children(prop, DAV, "href").map((href) => this.#sameOrigin(xmlText(href).trim(), result.url, "invalid-response"));
  }

  async #report(url: URL, body: string, status: number, signal: AbortSignal): Promise<string> {
    const response = await this.#request(url, "REPORT", { Depth: "1", "Content-Type": "application/xml; charset=utf-8" }, signal, body);
    this.#expect(response, status);
    return responseText(response, signal);
  }

  async #read(href: URL, signal: AbortSignal): Promise<{ calendar: Component; etag: string | null } | null> {
    const response = await this.#request(href, "GET", { Accept: "text/calendar" }, signal);
    if (response.status === 404) {
      discard(response);
      return null;
    }
    this.#expect(response, 200);
    const body = await responseText(response, signal);
    return { calendar: calendarData(() => parseCalendar(body)), etag: strongEtag(response.headers.get("ETag")) };
  }

  async #put(
    href: URL, ref: CaldavEventRef, calendar: Component, condition: HeadersInit, signal: AbortSignal,
    matches: (readback: Component) => boolean,
  ): Promise<CaldavWrite> {
    const body = calendar.toString();
    if (ENCODER.encode(body).byteLength > MAX_BYTES) fail("limit");
    const headers = new Headers(condition);
    headers.set("Content-Type", "text/calendar; charset=utf-8");
    checkSignal(signal);
    let response: Response | undefined;
    try {
      response = await this.#request(href, "PUT", headers, signal, body);
    } catch (error) {
      if (!(error instanceof CaldavError) || !["network", "aborted", "timeout", "redirect"].includes(error.code)) throw error;
    }
    if (response) {
      discard(response);
      if ([200, 201, 204].includes(response.status)) {
        return { kind: "applied", ref: { ...ref, etag: strongEtag(response.headers.get("ETag")) }, reconciled: false };
      }
      if (response.status === 404) return { kind: "missing" };
      if (response.status >= 300 && response.status < 500 && ![408, 409, 412].includes(response.status)) fail(
        response.status >= 300 && response.status < 400 ? "redirect" :
          response.status === 401 || response.status === 403 ? "auth" : "http",
      );
    }
    try {
      const stored = await this.#read(href, signal);
      if (stored && calendarData(() => matches(stored.calendar))) {
        return { kind: "applied", ref: { ...ref, etag: stored.etag }, reconciled: true };
      }
      if (response?.status === 409 || response?.status === 412) return { kind: "conflict" };
    } catch (error) {
      if (!(error instanceof CaldavError)) throw error;
    }
    return { kind: "uncertain" };
  }
}
