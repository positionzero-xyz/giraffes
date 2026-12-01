import type { connect } from "cloudflare:sockets";
import { clip } from "../../domain";

/** The `connect()` of `cloudflare:sockets`. Production passes the real one; tests pass an in-memory one. */
export type SocketConnect = typeof connect;

/** "tls" is implicit TLS from the first byte (993, 465). "starttls" must upgrade before any credential is sent (143, 587). There is no plaintext mode. */
export type MailSecurity = "tls" | "starttls";
export type MailEndpoint = { readonly host: string; readonly port: number; readonly security: MailSecurity };
export type MailLogin = { readonly user: string; readonly pass: string };
/** Exactly as the message or the caller gave it: no case folding, no rewriting. */
export type MailAddress = { readonly name: string; readonly address: string };

export type MailFault =
  /** The endpoint, query or message failed validation before anything was sent. */
  | "invalid"
  | "network"
  | "tls"
  | "auth"
  | "timeout"
  /** The server answered, and refused. */
  | "server"
  /** The server's answer could not be read. */
  | "protocol"
  | "too_large"
  /** The mailbox's UIDVALIDITY changed, so the UID no longer names the same message. */
  | "stale"
  | "missing";

/** Unwinds an adapter to its boundary, where it becomes a typed result. Never carries provider text. */
export class MailFailure extends Error {
  constructor(readonly fault: MailFault) {
    super(`mail ${fault}`);
  }
}

const HOSTNAME = /^(?=.{1,253}$)(?!-)[A-Za-z0-9-]{1,63}(?<!-)(?:\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*$/;

export function isHostname(host: string): boolean {
  return HOSTNAME.test(host);
}

/** Workers refuse port 25, and submission belongs on 465 or 587 anyway. */
export function isUsableEndpoint(e: MailEndpoint): boolean {
  return isHostname(e.host) && Number.isInteger(e.port) && e.port >= 1 && e.port <= 65535 && e.port !== 25 && (e.security === "tls" || e.security === "starttls");
}

export function socketOptions(e: MailEndpoint): SocketOptions {
  return { secureTransport: e.security === "tls" ? "on" : "starttls", allowHalfOpen: false };
}

export type Deadline = { readonly signal: AbortSignal; dispose(): void };

/** One budget for a whole operation; the caller's own signal ends it early. */
export function deadline(ms: number, outer: AbortSignal | undefined): Deadline {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = setTimeout(stop, ms);
  if (outer?.aborted) stop();
  else outer?.addEventListener("abort", stop, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", stop);
    },
  };
}

/** Settles with `work`, or rejects with a timeout as soon as `signal` aborts. The loser's rejection is absorbed. */
export function beforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => {});
  if (signal.aborted) return Promise.reject(new MailFailure("timeout"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new MailFailure("timeout"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Reads one property of a thrown value without trusting its shape. */
export function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && key in value ? Reflect.get(value, key) : undefined;
}

const encoder = new TextEncoder();

export function base64(text: string): string {
  return btoa(Array.from(encoder.encode(text), (b) => String.fromCharCode(b)).join(""));
}

export function looksLikeTls(error: unknown): boolean {
  const code = field(error, "code");
  return typeof code === "string" && /TLS|CERT/i.test(code);
}

/**
 * Server text can echo what it was sent. Every form a secret crossed the wire in is hidden before
 * the text reaches a result.
 */
export function secretScrubber(login: MailLogin): (text: string) => string {
  const forms = [base64(`${login.user}:${login.pass}`), base64(`\0${login.user}\0${login.pass}`),
    JSON.stringify(login.pass).slice(1, -1), login.pass, base64(login.pass)].filter((s) => s.length > 0);
  return (text) => forms.reduce((out, secret) => out.split(secret).join("[hidden]"), text);
}

/** Server or sender text, flattened to one line and capped, for a result a person or the model may read. */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : clip(flat, max);
}
