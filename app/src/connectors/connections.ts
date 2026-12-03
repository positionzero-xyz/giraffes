import { z } from "zod";
import type { KeySecrets } from "../access/key";
import type { AgentKey, EpochMs, Language } from "../domain";
import { OAuthKind, OAuthProvider } from "./oauth";

const hostname = z.string().trim().toLowerCase().max(253).regex(/^(?:localhost|(?=.+\.[a-z][a-z0-9-]*$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*)$/);
const tcp = z.strictObject({ host: hostname, port: z.number().int().min(1).max(65535), tls: z.enum(["implicit", "starttls"]) });
const username = z.string().trim().min(1).max(320).refine((value) => !/[\p{Cc}]/u.test(value));
const calendarUrl = z.url().max(500).refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && hostname.safeParse(url.hostname).success && !url.username && !url.password && !url.search && !url.hash;
}).transform((value) => new URL(value).href);

const MailSettings = z.strictObject({
  kind: z.literal("mail"),
  username,
  imap: tcp,
  submission: z.strictObject({
    ...tcp.shape,
    port: tcp.shape.port.refine((port) => port !== 25),
    username,
    from: z.email().max(254),
  }).nullable(),
});

export const ConnectionSettings = z.discriminatedUnion("kind", [
  MailSettings,
  z.strictObject({ kind: z.literal("calendar"), username: username.refine((value) => !value.includes(":")), url: calendarUrl }),
]);
export type ConnectionSettings = z.infer<typeof ConnectionSettings>;
export const ProviderSettings = z.strictObject({
  kind: z.literal("provider"), accountKind: OAuthKind, provider: OAuthProvider, address: z.email().max(254).nullable(),
});
export type ProviderSettings = z.infer<typeof ProviderSettings>;
const StoredSettings = z.union([ProviderSettings, ConnectionSettings]);
type StoredSettings = z.infer<typeof StoredSettings>;

export function isLoopbackSetting(settings: ConnectionSettings): boolean {
  const local = (host: string) => host === "localhost" || host.endsWith(".localhost");
  return settings.kind === "calendar" ? local(new URL(settings.url).hostname)
    : local(settings.imap.host) || (settings.submission !== null && local(settings.submission.host));
}

const Password = z.string().min(1).max(1024).refine((value) => !/[\p{Cc}]/u.test(value));
export const ConnectionForm = z.strictObject({
  label: z.string().trim().min(1).max(40).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value)),
  settings: ConnectionSettings,
  password: Password,
});
export type ConnectionForm = z.infer<typeof ConnectionForm>;
export const ConnectionChange = z.enum(["pause", "resume", "revoke"]);
export const CONNECTED_CHECKINS = "connectedCalendarCheckins";

/** Switching mail and calendar off stops connecting, reading and sending, never removing an account someone already gave us. */
export function connectionChangeAllowed(switchOn: boolean, change: z.infer<typeof ConnectionChange>): boolean {
  return switchOn || change === "revoke";
}

const MAIL_OFF = {
  en: {
    off: "Mail and calendar are off right now. You can still disconnect an account you connected.",
    list: "To remove one, send its line:",
    page: "Or use this page:",
    see: "Send /accounts to see them.",
    note: "Said mail and calendar are off and shared how to disconnect.",
  },
  th: {
    off: "ตอนนี้อีเมลและปฏิทินปิดอยู่ค่ะ แต่ยังยกเลิกการเชื่อมต่อบัญชีที่เชื่อมไว้ได้",
    list: "ส่งบรรทัดของบัญชีที่ต้องการยกเลิกได้เลยค่ะ",
    page: "หรือยกเลิกที่หน้านี้ค่ะ",
    see: "ส่ง /accounts เพื่อดูรายการค่ะ",
    note: "แจ้งว่าอีเมลและปฏิทินปิดอยู่ และบอกวิธียกเลิกการเชื่อมต่อแล้วค่ะ",
  },
} as const;

export function mailOffLine(language: Language): string {
  return `${MAIL_OFF[language].off} ${MAIL_OFF[language].see}`;
}

/** The /accounts answer while mail and calendar are off: every stored account with the command that removes it. */
export function mailOffAccounts(accounts: readonly Connection[], link: string | null, language: Language): { readonly text: string; readonly note: string } {
  const copy = MAIL_OFF[language];
  const lines = [`${copy.off} ${copy.list}`, ...accounts.map(({ id, label }) => `${label}: /accounts revoke ${id}`)];
  if (link !== null) lines.push(copy.page, link);
  return { text: lines.join("\n"), note: copy.note };
}

export type Connection = {
  readonly id: string;
  readonly label: string;
  readonly kind: ConnectionSettings["kind"];
  readonly state: "active" | "paused";
  readonly revision: number;
};

type ConnectionRow = Connection & {
  readonly settings: string;
  readonly iv: ArrayBuffer;
  readonly ciphertext: ArrayBuffer;
};

const utf8 = new TextEncoder();
const salt = utf8.encode("giraffes connected account credential v1");
const boundTo = (owner: AgentKey, id: string, settings: string) => utf8.encode(JSON.stringify([owner, id, settings]));

async function credentialKey(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", utf8.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: salt }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function encrypt(secret: string, aad: BufferSource, plain: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, await credentialKey(secret), utf8.encode(plain));
  return { iv: iv.buffer, ciphertext };
}

export function connectionTicketSecrets(secrets: KeySecrets): KeySecrets {
  const scope = (secret: string) => `connection ticket v1:${secret}`;
  return { current: scope(secrets.current), previous: secrets.previous === null ? null : scope(secrets.previous) };
}

export class Connections {
  readonly #inFlight = new Map<string, Set<AbortController>>();

  constructor(private readonly storage: DurableObjectStorage) {}

  issueTicket(nonceHash: string, expires: EpochMs, now: EpochMs): void {
    this.storage.transactionSync(() => {
      this.storage.sql.exec("DELETE FROM connection_ticket WHERE expires <= ?", now);
      this.storage.sql.exec("INSERT INTO connection_ticket(nonce_hash, expires) VALUES (?, ?)", nonceHash, expires);
    });
  }

  hasTicket(nonceHash: string, now: EpochMs): boolean {
    return this.storage.sql.exec("SELECT 1 FROM connection_ticket WHERE nonce_hash = ? AND expires > ?", nonceHash, now)
      .toArray().length === 1;
  }

  consumeTicket(nonceHash: string, now: EpochMs): boolean {
    return this.storage.sql.exec("DELETE FROM connection_ticket WHERE nonce_hash = ? AND expires > ? RETURNING expires", nonceHash, now)
      .toArray().length === 1;
  }

  transferTicket(nonceHash: string, next: string, expires: EpochMs, now: EpochMs): boolean {
    return this.storage.transactionSync(() => {
      if (!this.consumeTicket(nonceHash, now)) return false;
      this.storage.sql.exec("INSERT INTO connection_ticket(nonce_hash, expires) VALUES (?, ?)", next, expires);
      return true;
    });
  }

  async add(input: {
    owner: AgentKey; nonceHash: string; form: { label: string; settings: StoredSettings; password: string };
    secret: string; now: () => EpochMs; allowed: () => boolean;
  }): Promise<boolean> {
    const { owner, nonceHash, form, secret, now, allowed } = input;
    const id = crypto.randomUUID();
    const settings = JSON.stringify(form.settings);
    const { iv, ciphertext } = await encrypt(secret, boundTo(owner, id, settings), form.password);
    const kind = form.settings.kind === "provider" ? form.settings.accountKind : form.settings.kind;
    return this.storage.transactionSync(() => {
      if (!allowed()) return false;
      const count = this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM connection").one().n;
      if (count >= 20) return false;
      if (!this.consumeTicket(nonceHash, now())) return false;
      this.storage.sql.exec(
        "INSERT INTO connection(id,label,kind,state,revision,settings,iv,ciphertext) VALUES (?,?,?,'active',1,?,?,?)",
        id, form.label, kind, settings, iv, ciphertext,
      );
      return true;
    });
  }

  list(): readonly Connection[] {
    return this.storage.sql.exec<Connection>("SELECT id, label, kind, state, revision FROM connection ORDER BY label, id").toArray();
  }

  get(id: string): Connection | null {
    return this.storage.sql.exec<Connection>("SELECT id, label, kind, state, revision FROM connection WHERE id = ?", id).toArray()[0] ?? null;
  }

  fromAddress(id: string): string | null {
    const row = this.storage.sql.exec<{ settings: string }>("SELECT settings FROM connection WHERE id = ? AND kind = 'mail'", id).toArray()[0];
    const settings = row ? StoredSettings.parse(JSON.parse(row.settings)) : null;
    if (settings?.kind === "provider") return settings.address;
    return settings?.kind === "mail" ? settings.submission?.from ?? null : null;
  }

  providerOf(id: string): ProviderSettings["provider"] | null {
    const row = this.storage.sql.exec<{ settings: string }>("SELECT settings FROM connection WHERE id = ?", id).toArray()[0];
    const settings = row ? StoredSettings.parse(JSON.parse(row.settings)) : null;
    return settings?.kind === "provider" ? settings.provider : null;
  }

  rememberItem(connection: Connection, value: unknown, now: EpochMs): string | null {
    if (!this.current(connection)) return null;
    const id = crypto.randomUUID();
    this.storage.sql.exec("DELETE FROM connection_item WHERE expires <= ?", now);
    this.storage.sql.exec("INSERT INTO connection_item(id, account, revision, kind, value, expires) VALUES (?,?,?,?,?,?)",
      id, connection.id, connection.revision, connection.kind, JSON.stringify(value), now + 60 * 60_000);
    this.storage.sql.exec("DELETE FROM connection_item WHERE id NOT IN (SELECT id FROM connection_item ORDER BY rowid DESC LIMIT 100)");
    return id;
  }

  references(now: EpochMs): readonly { id: string; account: string; kind: Connection["kind"] }[] {
    return this.storage.sql.exec<{ id: string; account: string; kind: Connection["kind"] }>(
      `SELECT i.id,i.account,i.kind FROM connection_item i JOIN connection c ON c.id=i.account
       WHERE i.expires > ? AND c.state='active' AND c.revision=i.revision ORDER BY i.rowid DESC LIMIT 8`, now,
    ).toArray();
  }

  item(connection: Connection, id: string, now: EpochMs): unknown {
    const row = this.storage.sql.exec<{ value: string }>(
      "SELECT value FROM connection_item WHERE id=? AND account=? AND revision=? AND expires>?", id, connection.id, connection.revision, now,
    ).toArray()[0];
    return row ? JSON.parse(row.value) : undefined;
  }

  update(id: string, change: "pause" | "resume" | "revoke"): boolean {
    if (change !== "resume") {
      for (const controller of this.#inFlight.get(id) ?? []) controller.abort();
    }
    if (change === "revoke") {
      return this.storage.transactionSync(() => {
        this.storage.sql.exec("DELETE FROM connection_item WHERE account = ?", id);
        return this.storage.sql.exec("DELETE FROM connection WHERE id = ? RETURNING id", id).toArray().length === 1;
      });
    }
    const state = change === "pause" ? "paused" : "active";
    return this.storage.sql.exec("UPDATE connection SET state = ?, revision = revision + 1 WHERE id = ? RETURNING id", state, id).toArray().length === 1;
  }

  current(connection: Connection): boolean {
    return this.storage.sql.exec("SELECT 1 FROM connection WHERE id = ? AND state = 'active' AND revision = ?", connection.id, connection.revision).toArray().length === 1;
  }

  async use<T>(owner: AgentKey, connection: Connection, secrets: KeySecrets, signal: AbortSignal,
    read: (settings: StoredSettings, password: string, signal: AbortSignal, replace: (plain: string) => Promise<boolean>) => Promise<T>): Promise<T | null> {
    const row = this.storage.sql.exec<ConnectionRow>("SELECT * FROM connection WHERE id = ? AND state = 'active' AND revision = ?", connection.id, connection.revision).toArray()[0];
    if (!row) return null;
    const settings = StoredSettings.parse(JSON.parse(row.settings));
    const context = { name: "AES-GCM", iv: row.iv, additionalData: boundTo(owner, row.id, row.settings) };
    for (const secret of [secrets.current, secrets.previous]) {
      if (secret === null) continue;
      const bytes = await crypto.subtle.decrypt(context, await credentialKey(secret), row.ciphertext).catch(() => null);
      if (bytes === null) continue;
      if (!this.current(row) || signal.aborted) return null;
      const controller = new AbortController();
      const calls = this.#inFlight.get(row.id) ?? new Set<AbortController>();
      this.#inFlight.set(row.id, calls);
      calls.add(controller);
      try {
        const liveSignal = AbortSignal.any([signal, controller.signal]);
        const replace = async (plain: string) => {
          const fresh = await encrypt(secrets.current, context.additionalData, plain);
          if (liveSignal.aborted) return false;
          return this.storage.sql.exec(
            "UPDATE connection SET iv=?, ciphertext=? WHERE id=? AND revision=? AND state='active' AND iv=? RETURNING id",
            fresh.iv, fresh.ciphertext, row.id, row.revision, row.iv,
          ).toArray().length === 1;
        };
        const result = await read(settings, new TextDecoder().decode(bytes), liveSignal, replace);
        return this.current(row) && !signal.aborted ? result : null;
      } finally {
        calls.delete(controller);
        if (calls.size === 0) this.#inFlight.delete(row.id);
      }
    }
    return null;
  }
}
