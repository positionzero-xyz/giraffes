import { connect } from "cloudflare:sockets";
import { listInbox, openMessage, searchMailbox, type ImapSession, type MessageLocator } from "./imap";
import { secretScrubber, type MailEndpoint } from "./mail/core";
import { submitMail } from "./smtp";
import type { ConnectionSettings } from "./connections";
import type { ConnectionRead } from "./read";
import { isAddress, isMessageId } from "./mail/compose";
import { z } from "zod";

type Settings = Extract<ConnectionSettings, { kind: "mail" }>;
const endpoint = (value: Settings["imap"]): MailEndpoint => ({ host: value.host, port: value.port, security: value.tls === "implicit" ? "tls" : "starttls" });
export const MailItem = z.strictObject({
  mailbox: z.string().max(1000),
  uid: z.number().int().positive(),
  uidValidity: z.number().int().positive(),
});

export async function readMailAccount(settings: Settings, password: string, request: ConnectionRead, signal: AbortSignal,
  items: { find: (id: string) => unknown; bind: (locator: MessageLocator) => string | null }): Promise<string | null> {
  const login = { user: settings.username, pass: password };
  const session: ImapSession = { endpoint: endpoint(settings.imap), login, connect, signal };
  const scrub = secretScrubber(login);
  if (request.operation === "mail_open") {
    const locator = MailItem.safeParse(items.find(request.query));
    if (!locator.success) return null;
    const result = await openMessage(session, locator.data, { maxTextBytes: 4500 });
    if (result.kind !== "ok") return null;
    const { from, subject, text, truncated } = result.value;
    return scrub(JSON.stringify({ from, subject, text, truncated }));
  }
  if (request.operation !== "mail_search") return null;
  const query = request.query.trim();
  const result = query === "" || query === "latest"
    ? await listInbox(session, { limit: 12 })
    : await searchMailbox(session, { query: query === "unread" ? { unseen: true } : { text: query }, limit: 12 });
  if (result.kind !== "ok") return null;
  const { messages, matched } = result.value;
  return scrub(JSON.stringify({ matched, messages: messages.map((message) => ({
    ref: items.bind(message.locator),
    subject: message.subject, from: message.from, unread: !message.seen, receivedAt: message.receivedAt,
  })) }));
}

export async function sendMailAccount(input: {
  settings: Settings; password: string; sender: string; to: string; subject: string; body: string;
  operationId: string; date: number; signal: AbortSignal;
  mailThread?: { id: string; references: readonly string[] };
}) {
  const { settings, sender, to, subject, body, operationId, date, signal } = input;
  if (!settings.submission || settings.submission.from !== sender) return { kind: "rejected", reason: "invalid" } as const;
  const { username, from } = settings.submission;
  return submitMail({ endpoint: endpoint(settings.submission), login: { user: username, pass: input.password }, connect, signal }, {
    from: { name: "", address: from }, to: [{ name: "", address: to }], subject, text: body,
    messageId: `<${operationId}@${from.split("@").at(-1)}>`, date,
    ...(input.mailThread ? { inReplyTo: input.mailThread.id, references: input.mailThread.references } : {}),
  });
}

export async function replyTarget(settings: Settings, password: string, item: unknown, signal: AbortSignal) {
  const ref = MailItem.safeParse(item);
  if (!ref.success || settings.submission === null) return null;
  const login = { user: settings.username, pass: password };
  const session: ImapSession = { endpoint: endpoint(settings.imap), login, connect, signal };
  const reply = await openMessage(session, ref.data, { maxTextBytes: 1 });
  if (reply.kind !== "ok") return null;
  const { messageId, references, subject, replyTo, from } = reply.value;
  const targets = replyTo.length > 0 ? replyTo : from;
  const to = targets.length === 1 ? targets[0].address : null;
  if (!to || !messageId || !isMessageId(messageId) || !isAddress(to)) return null;
  const chain = Array.from(new Set([...references.filter(isMessageId), messageId])).slice(-50);
  const result = { to, subject: /^re:\s/i.test(subject) ? subject : `Re: ${subject || "(no subject)"}`, mailThread: { id: messageId, references: chain } };
  const raw = JSON.stringify(result);
  return secretScrubber(login)(raw) === raw ? result : null;
}
