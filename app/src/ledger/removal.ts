import type { KeysConfig } from "../access/access";
import type { AgentKey, EpochMs } from "../domain";

/** Discord keeps a reported account's identifiers for up to two years after the account is deleted. */
export const REMOVAL_KEPT_MS = 730 * 24 * 60 * 60_000;

// A live deploy refuses to start without KEY_SECRET, so only a dev run hashes under this.
const DEV_SECRET = "giraffes dev beta removal";

const utf8 = new TextEncoder();

async function hmacHex(secret: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", k, utf8.encode(message))), (b) => b.toString(16).padStart(2, "0")).join("");
}

const current = (keys: KeysConfig) => (keys.on ? keys.secrets.current : DEV_SECRET);

/** The kept record names a chat account only by this keyed hash. */
export const removalHash = (keys: KeysConfig, person: AgentKey): Promise<string> => hmacHex(current(keys), `beta removal:${person}`);

/** Also under the secret a rotation is replacing, so a record kept before the rotation still counts. */
export function removalHashes(keys: KeysConfig, person: AgentKey): Promise<string[]> {
  const previous = keys.on && keys.secrets.previous !== null ? [keys.secrets.previous] : [];
  return Promise.all([current(keys), ...previous].map((secret) => hmacHex(secret, `beta removal:${person}`)));
}

export type KeptRemoval = { readonly hash: string; readonly at: EpochMs };

export function keepRemoval(db: D1Database, kept: KeptRemoval): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO beta_removal (account_hash, kept_until) VALUES (?1, ?2)
     ON CONFLICT (account_hash) DO UPDATE SET kept_until = MAX(kept_until, excluded.kept_until)`,
  ).bind(kept.hash, kept.at + REMOVAL_KEPT_MS);
}

/** The hourly cron deletes each record within the hour after its end; until then the lookup already ignores it. */
export async function pruneRemovals(db: D1Database, now: EpochMs): Promise<void> {
  await db.prepare("DELETE FROM beta_removal WHERE kept_until <= ?1").bind(now).run();
}

const list = (hashes: readonly string[], from: number) => hashes.map((_, i) => `?${i + from}`).join(", ");

export async function removalKept(db: D1Database, hashes: readonly string[], now: EpochMs): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 AS kept FROM beta_removal WHERE kept_until > ?1 AND account_hash IN (${list(hashes, 2)}) LIMIT 1`)
    .bind(now, ...hashes).first();
  return row !== null;
}

export async function clearRemoval(db: D1Database, hashes: readonly string[]): Promise<void> {
  await db.prepare(`DELETE FROM beta_removal WHERE account_hash IN (${list(hashes, 1)})`).bind(...hashes).run();
}
