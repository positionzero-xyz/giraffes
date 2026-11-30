import type { AgentKey, EpochMs } from "../domain";

/** Discord keeps a reported account's identifiers for up to two years after the account is deleted. */
export const REMOVAL_KEPT_MS = 730 * 24 * 60 * 60_000;

const utf8 = new TextEncoder();

async function hmacHex(secret: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", k, utf8.encode(message))), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The kept record names a chat account only by this hash, under REMOVAL_MARK_SECRET, which never rotates. */
export const removalHash = (secret: string, person: AgentKey): Promise<string> => hmacHex(secret, `beta removal:${person}`);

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

export async function removalKept(db: D1Database, hash: string, now: EpochMs): Promise<boolean> {
  const row = await db.prepare("SELECT 1 AS kept FROM beta_removal WHERE account_hash = ?1 AND kept_until > ?2").bind(hash, now).first();
  return row !== null;
}

export async function clearRemoval(db: D1Database, hash: string): Promise<void> {
  await db.prepare("DELETE FROM beta_removal WHERE account_hash = ?1").bind(hash).run();
}
