import { Buffer } from "node:buffer";
import { isHostname, type MailAddress } from "./core";

/** Everything that goes out, fixed before sending, so an approved payload and the sent one can't differ. */
export type OutgoingMail = {
  readonly from: MailAddress;
  readonly to: readonly MailAddress[];
  readonly cc?: readonly MailAddress[];
  readonly bcc?: readonly MailAddress[];
  readonly replyTo?: readonly MailAddress[];
  readonly subject: string;
  readonly text: string;
  /** Chosen by the caller and stored with the write, so a later check of the Sent folder can find it. */
  readonly messageId: string;
  readonly inReplyTo?: string;
  readonly references?: readonly string[];
  /** Epoch ms for the Date header. */
  readonly date: number;
};

export const COMPOSE_LIMITS = { recipients: 100, references: 50, nameChars: 200, subjectChars: 500, textBytes: 512_000 } as const;

export type ComposeProblem = "address" | "name" | "subject" | "text" | "message_id" | "date" | "no_recipients" | "too_many_recipients";

/** `data` is the message with CRLF line ends and not yet dot-stuffed. `recipients` is the SMTP envelope, Bcc included. */
export type ComposedMail = { readonly sender: string; readonly recipients: readonly string[]; readonly data: string };

const LOCAL_PART = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const MESSAGE_ID = /^<[\x21-\x3B\x3D\x3F\x41-\x7E]+@[\x21-\x3B\x3D\x3F\x41-\x7E]+>$/;
const CONTROL = /[\u0000-\u001F\u007F]/;
const ATOM_PHRASE = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+(?: [A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/;
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;

/** A plain ASCII addr-spec. Quoted local parts and non-ASCII addresses are refused rather than guessed at. */
export function isAddress(address: string): boolean {
  const at = address.lastIndexOf("@");
  if (at < 1 || address.length > 254) return false;
  const local = address.slice(0, at);
  return local.length <= 64 && LOCAL_PART.test(local) && isHostname(address.slice(at + 1));
}

export function isMessageId(id: string): boolean {
  return id.length <= 250 && MESSAGE_ID.test(id);
}

/** A fresh Message-ID under the sender's own domain. */
export function newMessageId(from: MailAddress): string {
  return `<${crypto.randomUUID()}@${from.address.slice(from.address.lastIndexOf("@") + 1)}>`;
}

/** RFC 2047 B-words of at most 75 characters, split between code points so no UTF-8 sequence is cut. */
function encodedWords(text: string): string[] {
  const words: string[] = [];
  let chunk = "";
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch, "utf8") > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`);
}

function phrase(name: string): string[] {
  if (ATOM_PHRASE.test(name) && !name.includes("=?")) return [name];
  if (PRINTABLE_ASCII.test(name) && !name.includes("=?")) return [`"${name.replace(/(["\\])/g, "\\$1")}"`];
  return encodedWords(name);
}

function mailbox(a: MailAddress): string[] {
  return a.name ? [...phrase(a.name), `<${a.address}>`] : [a.address];
}

/** Joins tokens with spaces and folds between them so no line passes 78 characters where a break is possible. */
function header(name: string, tokens: readonly string[]): string {
  let line = `${name}:`;
  const lines: string[] = [];
  for (const token of tokens) {
    if (line.length + 1 + token.length > 78 && line.trim() !== `${name}:`) {
      lines.push(line);
      line = "";
    }
    line += ` ${token}`;
  }
  lines.push(line);
  return lines.join("\r\n");
}

function addressHeader(name: string, list: readonly MailAddress[]): string {
  return header(name, list.flatMap((a, i) => {
    const tokens = mailbox(a);
    return i < list.length - 1 ? [...tokens.slice(0, -1), `${tokens.at(-1)},`] : tokens;
  }));
}

function subjectTokens(subject: string): string[] {
  return PRINTABLE_ASCII.test(subject) && !subject.includes("=?") && subject.length <= 68 ? [subject] : encodedWords(subject);
}

function dateHeader(ms: number): string {
  return new Date(ms).toUTCString().replace(/GMT$/, "+0000");
}

function base64Body(text: string): string {
  const lines = Buffer.from(text.replace(/\r\n|\r|\n/g, "\r\n"), "utf8").toString("base64").match(/.{1,76}/g) ?? [];
  return lines.join("\r\n");
}

function problemOf(m: OutgoingMail): ComposeProblem | null {
  const all = [m.from, ...m.to, ...(m.cc ?? []), ...(m.bcc ?? []), ...(m.replyTo ?? [])];
  if (all.some((a) => !isAddress(a.address))) return "address";
  if (all.some((a) => a.name.length > COMPOSE_LIMITS.nameChars || CONTROL.test(a.name))) return "name";
  if (m.subject.length > COMPOSE_LIMITS.subjectChars || CONTROL.test(m.subject)) return "subject";
  if (Buffer.byteLength(m.text, "utf8") > COMPOSE_LIMITS.textBytes || m.text.includes("\0")) return "text";
  const ids = [m.messageId, ...(m.inReplyTo === undefined ? [] : [m.inReplyTo]), ...(m.references ?? [])];
  if (ids.some((id) => !isMessageId(id)) || (m.references?.length ?? 0) > COMPOSE_LIMITS.references) return "message_id";
  if (!Number.isFinite(m.date) || Number.isNaN(new Date(m.date).getTime())) return "date";
  return null;
}

/** Pure. Refuses anything it would have to rewrite to send, so what goes out is exactly what was given. */
export function composeMail(m: OutgoingMail): ComposedMail | { readonly problem: ComposeProblem } {
  const problem = problemOf(m);
  if (problem) return { problem };
  const recipients = [...new Set([...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])].map((a) => a.address))];
  if (recipients.length === 0) return { problem: "no_recipients" };
  if (recipients.length > COMPOSE_LIMITS.recipients) return { problem: "too_many_recipients" };
  const headers = [
    `Date: ${dateHeader(m.date)}`,
    addressHeader("From", [m.from]),
    ...(m.replyTo?.length ? [addressHeader("Reply-To", m.replyTo)] : []),
    ...(m.to.length ? [addressHeader("To", m.to)] : []),
    ...(m.cc?.length ? [addressHeader("Cc", m.cc)] : []),
    header("Subject", subjectTokens(m.subject)),
    `Message-ID: ${m.messageId}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`] : []),
    ...(m.references?.length ? [header("References", m.references)] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ];
  return { sender: m.from.address, recipients, data: `${headers.join("\r\n")}\r\n\r\n${base64Body(m.text)}\r\n` };
}
