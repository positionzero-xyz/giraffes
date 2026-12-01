import { isIP } from "node:net";
import { z } from "zod";
import { parseWakeupKey, WAKEUP_KEY_PATTERN, type EpochMs, type Language, type TimeZone, type WakeupKey } from "../domain";
import { fromLocal, parseLocalDateTime } from "../policy/time";

export const WATCH = {
  limit: 5,
  intervalMs: 60 * 60_000,
  timeoutMs: 5_000,
  maxBytes: 1024 * 1024,
  maxFailures: 3,
} as const;

const Target = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("number"), label: z.string().describe("Literal text immediately before the number, including punctuation.") }),
  z.object({ kind: z.literal("text"), match: z.string().describe("Literal text to watch for appearance or disappearance.") }),
]);
const Condition = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("below"), value: z.number() }),
  z.object({ kind: z.literal("above"), value: z.number() }),
  z.object({ kind: z.literal("changed") }),
]);
const Rule = z.object({ read: Target, condition: Condition });
export type WatchRule = z.infer<typeof Rule>;
export const StartWatch = z.object({
  type: z.literal("start_watch"),
  key: z.string().regex(WAKEUP_KEY_PATTERN),
  url: z.string().describe("Exact public link in the person's current message."),
  read: z.enum(["number", "text"]),
  target: z.string().describe("Literal label before the number, or phrase to watch for."),
  condition: z.enum(["below", "above", "changed"]),
  value: z.number().nullable().describe("Threshold, or null for changed."),
  end: z.string().describe("Local YYYY-MM-DDTHH:mm. Use seven days if no deadline was given."),
});

export type WatchDraft = WatchRule & { readonly key: WakeupKey; readonly url: string; readonly endAt: EpochMs };
export type WatchValue = number | boolean;
export type PageWatch = WatchDraft & {
  readonly id: number;
  readonly nextAt: EpochMs;
  readonly checkedAt: EpochMs | null;
  readonly lastValue: WatchValue | null;
  readonly failures: number;
};

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_SUFFIX = /(?:^|\.)(?:localhost|local|internal|lan|home|arpa)$/;

function publicLink(raw: string): URL | null {
  if (raw.length > 2048 || !/^https?:\/\//i.test(raw) || /[\s\\]/u.test(raw)) return null;
  const url = URL.parse(raw);
  if (!url || url.username || url.password || url.port || !url.hostname.includes(".") || isIP(url.hostname) ||
      LOCAL_SUFFIX.test(url.hostname) || !url.hostname.split(".").every((label) => DNS_LABEL.test(label))) return null;
  url.hash = "";
  return url;
}

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();
const linkIn = /https?:\/\/[^\s<>()\[\]"'`]+/gi;

export function prepareWatch(
  action: z.infer<typeof StartWatch>,
  context: { readonly messages: readonly string[]; readonly now: EpochMs; readonly tz: TimeZone },
): { readonly watch: WatchDraft } | { readonly error: "link" | "rule" } {
  const url = publicLink(action.url);
  if (url === null || !context.messages.some((text) =>
    [...text.matchAll(linkIn)].some(([link]) => publicLink(link)?.href === url.href))) {
    return { error: "link" };
  }
  const key = parseWakeupKey(action.key);
  const end = parseLocalDateTime(action.end);
  const endAt = end === null ? null : fromLocal(end, context.tz);
  const target = normalize(action.target);
  if (key === null || endAt === null || endAt <= context.now || target.length === 0 || target.length > 100) return { error: "rule" };
  const read: WatchRule["read"] = action.read === "number" ? { kind: "number", label: target } : { kind: "text", match: target };
  if (action.condition === "changed") return { watch: { key, url: url.href, endAt, read, condition: { kind: "changed" } } };
  if (action.read === "text" || action.value === null) return { error: "rule" };
  return { watch: { key, url: url.href, endAt, read, condition: { kind: action.condition, value: action.value } } };
}

export function storedWatchRule(json: string): WatchRule {
  return Rule.parse(JSON.parse(json));
}

function publicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4: {
      const [a, b, c] = address.split(".").map(Number);
      return a > 0 && a < 224 && a !== 10 && a !== 127 &&
        !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
        !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
        !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113);
    }
    case 6: {
      const url = new URL(`http://[${address}]`);
      const [first, second] = url.hostname.slice(1, -1).split(":");
      return /^[23][0-9a-f]{3}$/.test(first) && first !== "2002" && first !== "3fff" &&
        !(first === "2001" && (second === "db8" || Number.parseInt(second || "0", 16) < 0x200));
    }
    default:
      return false;
  }
}

export type WatchNetwork = {
  readonly resolve: (hostname: string, signal: AbortSignal) => Promise<readonly string[]>;
  readonly fetch: (url: URL, init: RequestInit) => Promise<Response>;
};

async function readBody(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  if (!body) throw new Error("empty response");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    if (Number(response.headers.get("content-length")) > maxBytes) throw new Error("response too large");
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new Error("response too large");
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

const DnsAnswer = z.object({
  Status: z.literal(0),
  Answer: z.array(z.object({ type: z.number(), data: z.string() })).optional(),
});

export const watchNetwork: WatchNetwork = {
  async resolve(hostname, signal) {
    const addresses = await Promise.all([1, 28].map(async (type) => {
      const query = new URL("https://cloudflare-dns.com/dns-query");
      query.search = new URLSearchParams({ name: hostname, type: String(type) }).toString();
      const response = await fetch(query, { headers: { accept: "application/dns-json" }, signal, redirect: "manual" });
      if (!response.ok) throw new Error("DNS lookup failed");
      const { Answer = [] } = DnsAnswer.parse(JSON.parse(await readBody(response, 16_384)));
      return Answer.filter((answer) => answer.type === type).map((answer) => answer.data);
    }));
    return addresses.flat();
  },
  fetch: (url, init) => fetch(url, init),
};

const WATCH_FIXTURE_URL = "https://watch.example.test/";

export function watchFixtureAt(port: string | undefined): WatchNetwork {
  if (port === undefined || !/^\d{1,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65_535) return watchNetwork;
  return {
    resolve: (hostname, signal) => hostname === new URL(WATCH_FIXTURE_URL).hostname
      ? Promise.resolve(["93.184.216.34"])
      : watchNetwork.resolve(hostname, signal),
    fetch: (url, init) => url.href === WATCH_FIXTURE_URL
      ? fetch(`http://127.0.0.1:${port}/`, init)
      : watchNetwork.fetch(url, init),
  };
}

async function pageText(html: string): Promise<string> {
  const visible = new HTMLRewriter()
    .on("head, script, style, template, noscript, [hidden]", { element: (element) => { element.remove(); } })
    .on("p, div, li, tr, td, h1, h2, h3, br", { element: (element) => { element.before(" "); } })
    .transform(new Response(html));
  let text = "";
  await new HTMLRewriter().onDocument({ text: (part) => { text += part.text; } }).transform(visible).arrayBuffer();
  return text.replace(/&nbsp;|&#160;|&#x[aA]0;/g, " ").replace(/&#3647;|&#x[eE]3[fF];/g, "฿");
}

function extract(rule: WatchRule["read"], page: string): WatchValue | null {
  const text = normalize(page);
  if (rule.kind === "text") return text.includes(rule.match);
  let result: number | null = null;
  for (let i = text.indexOf(rule.label); i !== -1; i = text.indexOf(rule.label, i + rule.label.length)) {
    const after = i + rule.label.length;
    const prefix = /^\s*(?:[฿$€£]|THB|USD|EUR|GBP)?\s*/i.exec(text.slice(after, after + 24))?.[0].length ?? 0;
    const raw = /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\d.,])/.exec(text.slice(after + prefix, after + prefix + 32))?.[0];
    if (raw === undefined || raw.length >= 31) continue;
    const value = Number(raw.replaceAll(",", ""));
    if (result !== null && result !== value) return null;
    result = value;
  }
  return result;
}

export async function readWatch(watch: PageWatch, network: WatchNetwork): Promise<WatchValue | null> {
  try {
    const url = publicLink(watch.url);
    if (!url) return null;
    const signal = AbortSignal.timeout(WATCH.timeoutMs);
    const addresses = await network.resolve(url.hostname, signal);
    if (addresses.length === 0 || !addresses.every(publicAddress)) return null;
    const response = await network.fetch(url, { signal, redirect: "manual", cache: "no-store" });
    const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!response.ok || (mime !== "text/html" && mime !== "text/plain")) {
      await response.body?.cancel();
      return null;
    }
    const body = await readBody(response, WATCH.maxBytes);
    return extract(watch.read, mime === "text/html" ? await pageText(body) : body);
  } catch {
    return null;
  }
}

export function watchMatched(watch: PageWatch, value: WatchValue): boolean {
  switch (watch.condition.kind) {
    case "changed": return watch.lastValue !== null && watch.lastValue !== value;
    case "above": return typeof value === "number" && value > watch.condition.value;
    case "below": return typeof value === "number" && value < watch.condition.value;
  }
}

export const WATCH_COPY = {
  en: {
    link: "Send me the public page link you want me to watch.",
    rule: "I couldn't start that watch. I need what to check, when to tell you, and an end time.",
    limit: `You can have up to ${WATCH.limit} watches. Use /watch to see them and /watch stop <name> to stop one.`,
    duplicate: "That watch name is already in use. Use /watch to see your watches.",
    started: (key: string) => `I'll check ${key} now and then once an hour. Use /watch to see your watches.`,
    missed: (key: string) => `I stopped watching ${key} after three checks failed.`,
    matched: (key: string, value: WatchValue) => typeof value === "number"
      ? `${key} reached ${value.toLocaleString("en", { maximumFractionDigits: 12 })}. Your watch is complete.`
      : `${key} changed. Your watch is complete.`,
    none: "You have no active watches.",
    list: "Use /watch stop <name> to stop a watch.",
    stopped: (key: string) => `Stopped watching ${key}.`,
    missing: "I couldn't find that watch. Use /watch to see your watches.",
  },
  th: {
    link: "ส่งลิงก์หน้าสาธารณะที่อยากให้ติดตามมาได้เลยค่ะ",
    rule: "ยังเริ่มติดตามไม่ได้ค่ะ ขอสิ่งที่ให้ตรวจ เงื่อนไขที่ให้แจ้ง และเวลาสิ้นสุดด้วยนะคะ",
    limit: `ติดตามได้สูงสุด ${WATCH.limit} รายการค่ะ ส่ง /watch เพื่อดูรายการ หรือ /watch stop <ชื่อ> เพื่อหยุดติดตาม`,
    duplicate: "ชื่อนี้มีอยู่แล้วค่ะ ส่ง /watch เพื่อดูรายการที่ติดตาม",
    started: (key: string) => `จะตรวจ ${key} ตอนนี้ แล้วตรวจทุกชั่วโมงค่ะ ส่ง /watch เพื่อดูรายการที่ติดตาม`,
    missed: (key: string) => `หยุดติดตาม ${key} แล้วค่ะ เพราะตรวจไม่สำเร็จ 3 ครั้งติดกัน`,
    matched: (key: string, value: WatchValue) => typeof value === "number"
      ? `${key} ถึง ${value.toLocaleString("th", { maximumFractionDigits: 12 })} แล้วค่ะ จบการติดตามรายการนี้แล้ว`
      : `${key} เปลี่ยนแล้วค่ะ จบการติดตามรายการนี้แล้ว`,
    none: "ไม่มีรายการที่กำลังติดตามค่ะ",
    list: "ส่ง /watch stop <ชื่อ> เพื่อหยุดติดตามค่ะ",
    stopped: (key: string) => `หยุดติดตาม ${key} แล้วค่ะ`,
    missing: "ไม่เจอรายการนี้ค่ะ ส่ง /watch เพื่อดูรายการที่ติดตาม",
  },
} satisfies Readonly<Record<Language, unknown>>;
