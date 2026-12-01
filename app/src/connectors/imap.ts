import { Buffer } from "node:buffer";
import { ImapFlow, createSocketsTransport, type FetchMessageObject, type FetchQueryObject, type MessageAddressObject, type MessageStructureObject, type SearchObject } from "imapflow";
import { clipBytes } from "../domain";
import { htmlToText } from "./mail/html";
import {
  beforeAbort, deadline, field, isUsableEndpoint, looksLikeTls, MailFailure, oneLine,
  type MailAddress, type MailEndpoint, type MailFault, type MailLogin, type SocketConnect,
} from "./mail/core";

export type ImapSession = {
  readonly endpoint: MailEndpoint;
  readonly login: MailLogin;
  readonly connect: SocketConnect;
  readonly signal?: AbortSignal;
  /** Connect, sign in, read and log out, all inside this budget. */
  readonly timeoutMs?: number;
};

export const IMAP_LIMITS = {
  timeoutMs: 20_000, page: 20, pageMax: 50, textBytes: 64_000, textBytesMax: 256_000, queryChars: 256,
  addresses: 50, nameChars: 200, subjectChars: 1000, idChars: 998, references: 50, attachments: 20, parts: 200, depth: 8,
} as const;

/** A message is named by all three. A UID means nothing once the mailbox's UIDVALIDITY changes. */
export type MessageLocator = { readonly mailbox: string; readonly uidValidity: number; readonly uid: number };

export type MessageSummary = {
  readonly locator: MessageLocator;
  /** Exactly as in the header, angle brackets included, for In-Reply-To and References on a reply. */
  readonly messageId: string | null;
  readonly inReplyTo: string | null;
  readonly from: readonly MailAddress[];
  readonly replyTo: readonly MailAddress[];
  readonly to: readonly MailAddress[];
  readonly cc: readonly MailAddress[];
  readonly subject: string;
  /** The Date header, epoch ms. */
  readonly sentAt: number | null;
  /** INTERNALDATE, when the server got it, epoch ms. */
  readonly receivedAt: number | null;
  readonly size: number;
  readonly seen: boolean;
  readonly answered: boolean;
  readonly flagged: boolean;
};

export type MailboxPage = {
  readonly mailbox: string;
  readonly uidValidity: number;
  readonly exists: number;
  /** Messages that matched, of which `messages` holds the newest. The whole mailbox for a listing. */
  readonly matched: number;
  /** Newest first. */
  readonly messages: readonly MessageSummary[];
};

/** Every given term must match. `since` and `before` are epoch ms; IMAP compares them by day. */
export type MailQuery = {
  readonly from?: string;
  readonly to?: string;
  readonly subject?: string;
  readonly text?: string;
  readonly since?: number;
  readonly before?: number;
  readonly unseen?: boolean;
};

export type MailAttachment = { readonly filename: string | null; readonly type: string; readonly size: number };

export type OpenedMessage = MessageSummary & {
  readonly references: readonly string[];
  readonly text: string;
  readonly textFrom: "plain" | "html" | null;
  readonly truncated: boolean;
  readonly attachments: readonly MailAttachment[];
};

/** Failures carry a fault and nothing the server or the transport said. */
export type MailRead<T> = { readonly kind: "ok"; readonly value: T } | { readonly kind: "failed"; readonly fault: MailFault };

type OpenBox = { readonly path: string; readonly uidValidity: number; readonly exists: number };

const SUMMARY: FetchQueryObject = { uid: true, envelope: true, flags: true, size: true, internalDate: true };
const CONTROL = /[\u0000-\u001F\u007F]/;
const MAX_UINT32 = 0xffff_ffff;

const isUint32 = (n: number) => Number.isInteger(n) && n >= 1 && n <= MAX_UINT32;
const isMailboxName = (name: string) => name.length > 0 && name.length <= 1000 && !CONTROL.test(name);
const pageSize = (limit: number | undefined) => Math.min(Math.max(Math.trunc(limit ?? IMAP_LIMITS.page), 1), IMAP_LIMITS.pageMax);

/** The newest messages in INBOX. */
export function listInbox(session: ImapSession, options: { readonly limit?: number } = {}): Promise<MailRead<MailboxPage>> {
  const limit = pageSize(options.limit);
  return readMailbox(session, "INBOX", async (client, box) => {
    const messages = box.exists === 0 ? [] : await client.fetchAll(`${Math.max(1, box.exists - limit + 1)}:*`, SUMMARY);
    return page(box, box.exists, messages, limit);
  });
}

export function searchMailbox(session: ImapSession, request: { readonly mailbox?: string; readonly query: MailQuery; readonly limit?: number }): Promise<MailRead<MailboxPage>> {
  const criteria = searchCriteria(request.query);
  if (!criteria) return Promise.resolve({ kind: "failed", fault: "invalid" });
  const limit = pageSize(request.limit);
  return readMailbox(session, request.mailbox ?? "INBOX", async (client, box) => {
    const found = await client.search(criteria, { uid: true, strict: true });
    if (!found) throw new MailFailure("server");
    const newest = [...found].sort((a, b) => b - a).slice(0, limit);
    const messages = newest.length === 0 ? [] : await client.fetchAll(newest.join(","), SUMMARY, { uid: true });
    return page(box, found.length, messages, limit);
  });
}

/** Reads one message without changing it: the mailbox is opened with EXAMINE and every body fetch is a PEEK. */
export function openMessage(session: ImapSession, locator: MessageLocator, options: { readonly maxTextBytes?: number } = {}): Promise<MailRead<OpenedMessage>> {
  if (!isUint32(locator.uid) || !isUint32(locator.uidValidity)) return Promise.resolve({ kind: "failed", fault: "invalid" });
  const maxBytes = Math.min(Math.max(Math.trunc(options.maxTextBytes ?? IMAP_LIMITS.textBytes), 1), IMAP_LIMITS.textBytesMax);
  return readMailbox(session, locator.mailbox, async (client, box) => {
    if (box.uidValidity !== locator.uidValidity) throw new MailFailure("stale");
    const query: FetchQueryObject = { ...SUMMARY, bodyStructure: true, headers: ["references"] };
    const message = await client.fetchOne(String(locator.uid), query, { uid: true });
    if (!message || message.uid !== locator.uid) throw new MailFailure("missing");
    const parts = message.bodyStructure ? leafParts(message.bodyStructure) : [];
    const body = parts.find((p) => p.type === "text/plain" && !p.attachment) ?? parts.find((p) => p.type === "text/html" && !p.attachment);
    const read = body ? await readText(client, locator.uid, body, maxBytes) : { text: "", truncated: false };
    const attachments = parts
      .filter((p) => p !== body && (p.attachment || p.filename !== null || !p.type.startsWith("text/")))
      .slice(0, IMAP_LIMITS.attachments)
      .map(({ filename, type, size }) => ({ filename, type, size }));
    return {
      ...summary(box, message),
      references: references(message.headers),
      text: read.text,
      textFrom: body ? (body.type === "text/plain" ? "plain" : "html") : null,
      truncated: read.truncated,
      attachments,
    };
  });
}

async function readMailbox<T>(session: ImapSession, mailbox: string, work: (client: ImapFlow, box: OpenBox) => Promise<T>): Promise<MailRead<T>> {
  if (!isUsableEndpoint(session.endpoint) || !isMailboxName(mailbox)) return { kind: "failed", fault: "invalid" };
  const budget = session.timeoutMs ?? IMAP_LIMITS.timeoutMs;
  const limit = deadline(budget, session.signal);
  const client = new ImapFlow({
    host: session.endpoint.host,
    port: session.endpoint.port,
    secure: session.endpoint.security === "tls",
    doSTARTTLS: session.endpoint.security === "starttls",
    auth: { user: session.login.user, pass: session.login.pass },
    transport: createSocketsTransport((address, options) => session.connect(address, {
      secureTransport: options?.secureTransport ?? "off", allowHalfOpen: options?.allowHalfOpen ?? false,
    })),
    logger: false,
    emitLogs: false,
    disableAutoIdle: true,
    disableCompression: true,
    connectionTimeout: budget,
    greetingTimeout: budget,
    socketTimeout: budget,
    maxLineLength: 1_000_000,
    maxLiteralSize: 4_000_000,
    maxResponseSize: 8_000_000,
    maxResponseTokens: 200_000,
  });
  // An unheard 'error' event would throw out of the emitter; every failure is read from the rejected call instead.
  client.on("error", () => {});
  limit.signal.addEventListener("abort", () => client.close(), { once: true });
  try {
    await beforeAbort(client.connect(), limit.signal);
    const opened = await beforeAbort(client.mailboxOpen(mailbox, { readOnly: true }), limit.signal);
    const box = { path: opened.path, uidValidity: uidValidity(opened.uidValidity), exists: opened.exists };
    const value = await beforeAbort(work(client, box), limit.signal);
    await beforeAbort(client.logout(), limit.signal).catch(() => {});
    return { kind: "ok", value };
  } catch (err) {
    return { kind: "failed", fault: err instanceof MailFailure ? err.fault : limit.signal.aborted ? "timeout" : imapFault(err) };
  } finally {
    client.close();
    limit.dispose();
  }
}

function uidValidity(value: bigint | undefined): number {
  const n = Number(value ?? 0);
  if (!isUint32(n)) throw new MailFailure("protocol");
  return n;
}

const FAULT_BY_CODE: Readonly<Record<string, MailFault>> = {
  CONNECT_TIMEOUT: "timeout", GREETING_TIMEOUT: "timeout", UPGRADE_TIMEOUT: "timeout", ETIMEOUT: "timeout",
  NoConnection: "network", EConnectionClosed: "network", ClosedAfterConnectText: "network", ClosedAfterConnectTLS: "network",
  ECONNRESET: "network", ECONNREFUSED: "network", EPIPE: "network", ENOTFOUND: "network",
  STARTTLS_INJECTION: "tls", UnsupportedTransportOption: "invalid",
  LineTooLarge: "too_large", LiteralTooLarge: "too_large", ResponseTooLarge: "too_large", TooManyTokens: "too_large",
  BodyStructureTooLarge: "too_large", TooManyResponses: "too_large", DownloadOverflow: "too_large",
};

function imapFault(err: unknown): MailFault {
  if (field(err, "authenticationFailed") === true) return "auth";
  if (field(err, "tlsFailed") === true) return "tls";
  const code = field(err, "code");
  if (typeof code === "string" && Object.hasOwn(FAULT_BY_CODE, code)) return FAULT_BY_CODE[code];
  if (field(err, "serverResponseCode") === "NONEXISTENT") return "missing";
  const status = field(err, "responseStatus");
  if (status === "NO" || status === "BAD") return "server";
  return looksLikeTls(err) ? "tls" : "protocol";
}

function page(box: OpenBox, matched: number, messages: readonly FetchMessageObject[], limit: number): MailboxPage {
  const newest = [...messages].sort((a, b) => b.uid - a.uid).slice(0, limit);
  return { mailbox: box.path, uidValidity: box.uidValidity, exists: box.exists, matched, messages: newest.map((m) => summary(box, m)) };
}

function summary(box: OpenBox, m: FetchMessageObject): MessageSummary {
  const env = m.envelope ?? {};
  return {
    locator: { mailbox: box.path, uidValidity: box.uidValidity, uid: m.uid },
    messageId: headerId(env.messageId),
    inReplyTo: headerId(env.inReplyTo),
    from: addresses(env.from),
    replyTo: addresses(env.replyTo),
    to: addresses(env.to),
    cc: addresses(env.cc),
    subject: oneLine(env.subject ?? "", IMAP_LIMITS.subjectChars),
    sentAt: epoch(env.date),
    receivedAt: epoch(m.internalDate),
    size: m.size ?? 0,
    seen: m.flags?.has("\\Seen") ?? false,
    answered: m.flags?.has("\\Answered") ?? false,
    flagged: m.flags?.has("\\Flagged") ?? false,
  };
}

/** Kept exactly; an address that isn't a plain one-line addr-spec is dropped rather than repaired. */
function addresses(list: readonly MessageAddressObject[] | undefined): MailAddress[] {
  return (list ?? [])
    .filter((a): a is MessageAddressObject & { address: string } => typeof a.address === "string" && /^[^\s@]+@[^\s@]+$/.test(a.address) && a.address.length <= 320)
    .slice(0, IMAP_LIMITS.addresses)
    .map((a) => ({ name: oneLine(a.name ?? "", IMAP_LIMITS.nameChars), address: a.address }));
}

function headerId(value: string | undefined): string | null {
  return value && value.length <= IMAP_LIMITS.idChars && !CONTROL.test(value) ? value : null;
}

function epoch(value: Date | string | undefined): number | null {
  const ms = value === undefined ? NaN : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** The first and the newest ids survive a cut, as RFC 5322 section 3.6.4 suggests for a long thread. */
function references(raw: Buffer | undefined): string[] {
  if (!raw) return [];
  const unfolded = raw.toString("latin1").replace(/\r?\n[ \t]+/g, " ");
  const ids = /^references:(.*)$/im.exec(unfolded)?.[1].match(/<[^<>\s]+>/g) ?? [];
  const max = IMAP_LIMITS.references;
  return ids.length <= max ? ids : [...ids.slice(0, 1), ...ids.slice(ids.length - max + 1)];
}

type Leaf = { readonly part: string; readonly type: string; readonly size: number; readonly attachment: boolean; readonly filename: string | null };

/** Bounded walk of BODYSTRUCTURE. An attached message counts as one attachment; its insides aren't read. */
function leafParts(root: MessageStructureObject): Leaf[] {
  const out: Leaf[] = [];
  let walked = 0;
  const walk = (node: MessageStructureObject, depth: number) => {
    if (++walked > IMAP_LIMITS.parts || depth > IMAP_LIMITS.depth) return;
    const type = node.type.toLowerCase();
    if (type.startsWith("multipart/")) {
      for (const child of node.childNodes ?? []) walk(child, depth + 1);
      return;
    }
    const name = node.dispositionParameters?.filename ?? node.parameters?.name;
    out.push({
      part: node.part ?? "1",
      type,
      size: node.size ?? 0,
      attachment: node.disposition?.toLowerCase() === "attachment",
      filename: name ? oneLine(name, IMAP_LIMITS.nameChars) : null,
    });
  };
  walk(root, 0);
  return out;
}

/** `download()` removes the transfer encoding and converts the charset to UTF-8, and stops one byte past the cap so a cut is known. */
async function readText(client: ImapFlow, uid: number, leaf: Leaf, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const { content } = await client.download(String(uid), leaf.part, { uid: true, maxBytes: maxBytes + 1 });
  if (!content) throw new MailFailure("missing");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of content) {
    chunks.push(Buffer.from(chunk));
    size += chunk.length;
    if (size > maxBytes) break;
  }
  const cut = size > maxBytes;
  const decoded = new TextDecoder().decode(Buffer.concat(chunks).subarray(0, maxBytes));
  const raw = cut ? decoded.replace(/\uFFFD$/, "") : decoded;
  const text = leaf.type === "text/html" ? htmlToText(raw) : raw.replace(/\r\n?/g, "\n");
  const clipped = clipBytes(text, maxBytes);
  return { text: clipped, truncated: cut || clipped !== text };
}

function searchCriteria(q: MailQuery): SearchObject | null {
  const criteria: SearchObject = {};
  for (const key of ["from", "to", "subject", "text"] as const) {
    const term = q[key];
    if (term === undefined) continue;
    if (term.trim().length === 0 || term.length > IMAP_LIMITS.queryChars || CONTROL.test(term)) return null;
    criteria[key] = term;
  }
  for (const key of ["since", "before"] as const) {
    const at = q[key];
    if (at === undefined) continue;
    if (!Number.isFinite(at) || Number.isNaN(new Date(at).getTime())) return null;
    criteria[key] = new Date(at);
  }
  if (q.unseen) criteria.seen = false;
  return Object.keys(criteria).length > 0 ? criteria : null;
}
