import { z } from "zod";
import { eventKey, LANGUAGES, parseButton, personAgentKey, type ChannelEvent, type EpochMs, type Identity, type OutboundMessage } from "../domain";
import { disabledChannel, type ChannelAdapter, type Delivery, type Received } from "./channel";
import { fetchFile } from "./files";

const REPLY_TTL_MS = 60_000;
export const DEV_BLOCK_COMMAND = "/block";

const DevUser = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** Dev runs stand a local file server in for LINE's or Telegram's file store. */
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const DevFile = z.object({ kind: z.enum(["photo", "pdf"]), url: z.url().refine((u) => LOOPBACK.has(new URL(u).hostname)) });
const DevBody = z.object({
  user: DevUser,
  text: z.string().max(4000),
  id: z.string().min(1).max(100),
  at: z.number().int().positive().optional(),
  quote: z.object({ kind: z.literal("text"), text: z.string().min(1).max(4000), at: z.number().int().positive() }).optional(),
  language: z.enum(LANGUAGES).optional(),
  file: DevFile.optional(),
}).refine((b) => b.text.length > 0 || b.file !== undefined);

export function devIdentity(user: string): Identity | null {
  return DevUser.safeParse(user).success ? { channel: "dev", channelUserId: user } : null;
}

export function devChannel(devMode: boolean): ChannelAdapter {
  if (!devMode) return disabledChannel("dev");
  return {
    async receive(req: Request): Promise<Received> {
      const parsed = DevBody.safeParse(await req.json().catch(() => null));
      if (!parsed.success) return { kind: "accepted", envelopes: [], ignored: 1 };
      const { user, text, id, quote, language, file } = parsed.data;
      const at = (parsed.data.at ?? Date.now()) as EpochMs;
      const reply = { token: `dev:${id}`, expiresAt: (at + REPLY_TTL_MS) as EpochMs };
      const tap = file === undefined && text.startsWith("/tap ");
      const b = tap ? parseButton(text.slice("/tap ".length).trim()) : null;
      if (tap && !b) return { kind: "accepted", envelopes: [], ignored: 1 };
      const event: ChannelEvent =
        file === undefined && text === DEV_BLOCK_COMMAND
          ? { kind: "lifecycle", change: "block", at }
          : file === undefined && text === "/follow"
            ? { kind: "lifecycle", change: "follow", at, reply }
            : b
              ? { kind: "choice", choice: b.choice, at, reply, ...(b.epoch === 0 ? {} : { epoch: b.epoch }) }
              : { kind: "message", text, reply, ...(file ? { media: { kind: file.kind, id: file.url } } : {}), ...(quote ? { quote: { ...quote, at: quote.at as EpochMs } } : {}) };
      const identity: Identity = { channel: "dev", channelUserId: user };
      return {
        kind: "accepted",
        envelopes: [{ agent: personAgentKey(identity), identity, key: eventKey.dev(id), receivedAt: at, event, initialLanguage: language }],
        ignored: 0,
      };
    },
    async deliver(msg: OutboundMessage, now: EpochMs): Promise<Delivery> {
      const fresh = msg.reply !== undefined && now < msg.reply.expiresAt;
      return { kind: "sent", via: fresh ? "reply" : "push" };
    },
    async fetchMedia(ref, maxBytes) {
      const url = URL.parse(ref.id);
      return url && LOOPBACK.has(url.hostname) ? fetchFile(url.href, {}, ref.kind, maxBytes) : { kind: "failed" };
    },
  };
}
