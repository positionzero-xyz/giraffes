import { Buffer } from "node:buffer";
import { z } from "zod";
import type { EpochMs, OutboxId } from "../domain";

export const ATTACHMENT_BYTES = 1_000_000;
export const ATTACHMENT_LIFETIME_MS = 15 * 60_000;
const MIMES = [
  "image/png", "image/jpeg", "application/pdf", "text/csv", "text/plain", "text/html", "application/zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

export const AttachmentWire = z.object({
  fileName: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}\.(png|jpg|pdf|csv|txt|html|zip|xlsx|docx)$/),
  mimeType: z.enum(MIMES),
  data: z.string().min(4).max(Math.ceil(ATTACHMENT_BYTES / 3) * 4).pipe(z.base64()).refine((s) => Buffer.byteLength(s, "base64") <= ATTACHMENT_BYTES),
  caption: z.string().max(1024).optional(),
});
export type AttachmentWire = z.infer<typeof AttachmentWire>;
export type Attachment = Omit<AttachmentWire, "data"> & { readonly bytes: ArrayBuffer };
export type StoredAttachment = Attachment & { readonly expiresAt: EpochMs };
export type DeliveryAttachment = { readonly kind: "upload"; readonly file: Attachment }
  | { readonly kind: "image"; readonly url: string; readonly caption?: string }
  | { readonly kind: "link"; readonly url: string; readonly label: string; readonly caption?: string };

export const isImage = (mime: Attachment["mimeType"]): boolean => mime === "image/png" || mime === "image/jpeg";
export const attachmentBytes = (wire: AttachmentWire): ArrayBuffer => Uint8Array.from(Buffer.from(wire.data, "base64")).buffer;

const TOKEN_SOURCE = "gf_[A-Za-z0-9_-]{1,300}\\.[A-Za-z0-9_-]{43}";
const TOKEN = new RegExp("^(" + TOKEN_SOURCE + ")$");
const TokenFields = z.tuple([z.string().regex(/^[0-9a-f]{64}$/), z.uuid(), z.number().int().positive(), z.enum(["image", "download"])]);
type TokenFields = z.infer<typeof TokenFields>;
const APPROVAL = /^\/download ([0-9a-f-]{36})\.([0-9a-f]{24})$/i;
const NONCE = /^[0-9a-f]{24}$/;
const BEARER = new RegExp("(?:https?://[^\\s<>]+/file(?:/image/|#))?" + TOKEN_SOURCE + "(?![A-Za-z0-9_-])", "g");

export function redactAttachmentSecrets(text: string): string {
  return text.replace(BEARER, "[file link removed]").replace(/\/download [0-9a-f-]{36}\.[0-9a-f]{24}/gi, "[file approval removed]");
}

export function downloadApproval(text: string): { readonly id: OutboxId; readonly nonce: string } | null {
  const m = text.trim().toLowerCase().match(APPROVAL);
  return m && z.uuid().safeParse(m[1]).success ? { id: m[1] as OutboxId, nonce: m[2] } : null;
}

const hmac = (secret: string) =>
  crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

export async function attachmentToken(secret: string, owner: string, id: OutboxId, expiresAt: EpochMs, scope: TokenFields[3]): Promise<string> {
  const payload = "gf_" + Buffer.from(JSON.stringify([owner, id, expiresAt, scope]), "utf8").toString("base64url");
  const signature = await crypto.subtle.sign("HMAC", await hmac(secret), new TextEncoder().encode("send-file:v1:" + payload));
  return payload + "." + Buffer.from(signature).toString("base64url");
}

export async function readAttachmentToken(raw: string, secret: string, scope: TokenFields[3], now: EpochMs): Promise<{ owner: string; id: OutboxId } | null> {
  if (!TOKEN.test(raw)) return null;
  const [payload, signature] = raw.split(".");
  const data = new TextEncoder().encode("send-file:v1:" + payload);
  if (!await crypto.subtle.verify("HMAC", await hmac(secret), Uint8Array.from(Buffer.from(signature, "base64url")), data)) return null;
  const parsed = TokenFields.safeParse(JSON.parse(Buffer.from(payload.slice(3), "base64url").toString("utf8")));
  if (!parsed.success) return null;
  const [owner, id, expiresAt, kind] = parsed.data;
  return kind === scope && now < expiresAt ? { owner, id: id as OutboxId } : null;
}

export const DownloadInput = z.object({ token: z.string().regex(TOKEN), nonce: z.string().regex(NONCE) });

export const FILE_HEADERS = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

export function attachmentResponse(file: StoredAttachment, inline: boolean): Response {
  return new Response(file.bytes, {
    headers: {
      ...FILE_HEADERS,
      "content-type": file.mimeType,
      "content-disposition": (inline ? "inline" : "attachment") + '; filename="' + file.fileName + '"',
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}
