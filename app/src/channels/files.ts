import { diagnostic } from "../diagnostics";
import type { MediaRef } from "../domain";

/**
 * One turn's file budget. Telegram's bot API serves files up to 20 MB, but a turn's files sit in the Worker as bytes and
 * again as base64 in one JSON body to the box, which refuses a body past 8 MiB, and other people's turns share the
 * isolate's 128 MB. 5 MiB of files is about 6.7 MiB of base64: room for the turn's prompts under the box's limit, and
 * under the Claude API's 10 MB base64 image limit.
 */
export const FILES = { maxBytes: 5 * 1024 * 1024, maxPerTurn: 4, timeoutMs: 30_000 } as const;

export const FILE_MIMES = ["image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"] as const;
export type FileMime = (typeof FILE_MIMES)[number];

/** A file's bytes, held in memory for one turn. */
export type TurnFile = { readonly kind: MediaRef["kind"]; readonly mime: FileMime; readonly bytes: Uint8Array };

/**
 * No result carries an error's text, because Telegram's file URL holds the bot token. `unreadable`: the bytes are not a
 * photo or a PDF as the message said.
 */
export type FetchedFile =
  | { readonly kind: "ok"; readonly bytes: Uint8Array; readonly mime: FileMime }
  | { readonly kind: "too_large" | "failed" | "unreadable" };

const FAILED = { kind: "failed" } as const;
const TOO_LARGE = { kind: "too_large" } as const;

/** The type the bytes say they are, which wins over what the provider declared. */
export function sniff(b: Uint8Array): FileMime | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, j) => b[i + j] === x);
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(0, 0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  return null;
}

/** Downloads a photo or PDF, reading no more than `maxBytes` of it. */
export async function fetchFile(url: string, init: RequestInit, kind: MediaRef["kind"], maxBytes: number): Promise<FetchedFile> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(FILES.timeoutMs) });
    if (!res.ok || res.body === null) {
      diagnostic("file_fetch_failed", res.status);
      await res.body?.cancel();
      return FAILED;
    }
    if (Number(res.headers.get("content-length")) > maxBytes) {
      await res.body.cancel();
      return TOO_LARGE;
    }
    const bytes = await readCapped(res.body, maxBytes);
    if (bytes === null) return TOO_LARGE;
    const mime = sniff(bytes);
    if (mime === null || (mime === "application/pdf") !== (kind === "pdf")) return { kind: "unreadable" };
    return { kind: "ok", bytes, mime };
  } catch {
    diagnostic("file_fetch_failed");
    return FAILED;
  }
}

/** Null once the body passes `maxBytes`; the rest is never read. */
async function readCapped(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}
