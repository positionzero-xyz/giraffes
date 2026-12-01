import { z } from "zod";
import { boundedRequestBody } from "../body";
import { diagnostic } from "../diagnostics";
import { clipGraphemes, eventKey, outboundAttachment, parseButton, personAgentKey, type ChannelEvent, type EpochMs, type Identity, type InboundEnvelope, type OutboundMessage } from "../domain";
import { CHANNEL_API_TIMEOUT_MS, CHANNEL_RETRY_MS, disabledChannel, sameSecret, type ChannelAdapter, type Delivery, type Received } from "./channel";
import { fetchFile, FILES } from "./files";
import { formatMarkdown, splitAtParagraphs } from "./markdown";

const API = "https://api.line.me/v2/bot/message";
const Quota = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }),
  z.object({ type: z.literal("limited"), value: z.number().int().nonnegative() }),
]);
const Consumption = z.object({ totalUsage: z.number().int().nonnegative() });
const ErrorBody = z.object({
  message: z.string().optional(),
  details: z.array(z.object({ property: z.string().optional() })).optional(),
});
const SentMessageId = z.union([z.string().regex(/^\d+$/), z.number().int().refine(Number.isSafeInteger)]).transform((id) => String(id));
const SentMessages = z.object({ sentMessages: z.array(z.object({ id: SentMessageId })).optional() });
/** LINE says a reply token is good for about one minute. */
const REPLY_TOKEN_TTL_MS = 60_000;
const REPLY_TOKEN_SAFETY_MS = 10_000;
/** A reply or push carries at most 5 message objects; each text at most 5,000 characters. */
const MAX_MESSAGES = 5;
const MAX_TEXT = 5000;
const MAX_WEBHOOK_BYTES = 1024 * 1024;
/** LINE shows the loading animation for this long, or until the next message to the person. */
const LOADING_SECONDS = 20;

const WebhookBody = z.object({ events: z.array(z.unknown()) });
const WebhookEvent = z.object({
  type: z.string(),
  webhookEventId: z.string().min(1),
  timestamp: z.number(),
  source: z.object({ type: z.string(), userId: z.string().regex(/^U[0-9a-f]{32}$/).optional() }),
  replyToken: z.string().optional(),
  message: z.object({
    id: z.string().regex(/^\d+$/).optional().catch(undefined),
    type: z.string(),
    text: z.string().optional(),
    quotedMessageId: z.string().regex(/^\d+$/).optional(),
    fileName: z.string().optional().catch(undefined),
    fileSize: z.number().int().nonnegative().optional().catch(undefined),
    contentProvider: z.object({ type: z.string() }).optional().catch(undefined),
  }).optional(),
  postback: z.object({ data: z.string() }).optional(),
});
type WebhookEvent = z.infer<typeof WebhookEvent>;
type FileFields = Pick<Extract<ChannelEvent, { kind: "message" }>, "media" | "unreadable">;

/** A file LINE keeps for its message: only a photo or a PDF is fetched, and only one LINE itself holds. */
function sentFile(m: NonNullable<WebhookEvent["message"]>): FileFields {
  if (m.id === undefined) return { unreadable: "other" };
  switch (m.type) {
    case "image":
      return m.contentProvider?.type === "external" ? { unreadable: "photo_elsewhere" } : { media: { kind: "photo", id: m.id } };
    case "file": {
      if (!/\.pdf$/i.test(m.fileName ?? "")) return { unreadable: "file" };
      if (m.fileSize !== undefined && m.fileSize > FILES.maxBytes) return { unreadable: "too_large" };
      return { media: { kind: "pdf", id: m.id, ...(m.fileSize === undefined ? {} : { size: m.fileSize }) } };
    }
    case "audio":
      return { unreadable: "voice" };
    case "video":
      return { unreadable: "video" };
    case "sticker":
      return { unreadable: "sticker" };
    case "location":
      return { unreadable: "location" };
    default:
      return { unreadable: "other" };
  }
}

async function signature(secret: string, body: ArrayBuffer): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  return btoa(String.fromCharCode(...mac));
}

function toEvent(e: WebhookEvent): ChannelEvent | null {
  const at = e.timestamp as EpochMs;
  const reply = e.replyToken ? { token: e.replyToken, expiresAt: (e.timestamp + REPLY_TOKEN_TTL_MS) as EpochMs } : undefined;
  switch (e.type) {
    case "message": {
      if (!e.message) return null;
      const sent = e.message.type === "text" ? { text: e.message.text ?? "" } : { text: "", ...sentFile(e.message) };
      const messageId = e.message.id;
      const quote = e.message.quotedMessageId === undefined ? undefined : { kind: "reference" as const, id: e.message.quotedMessageId };
      const message = { kind: "message" as const, ...sent, ...(messageId === undefined ? {} : { messageId }), ...(quote ? { quote } : {}) };
      return reply ? { ...message, reply } : message;
    }
    case "follow":
      return reply ? { kind: "lifecycle", change: "follow", at, reply } : { kind: "lifecycle", change: "follow", at };
    case "unfollow": // on LINE, unfollowing is blocking
      return { kind: "lifecycle", change: "block", at };
    case "postback": {
      const b = e.postback ? parseButton(e.postback.data) : null;
      if (!b) return null;
      const tap = { kind: "choice", choice: b.choice, at, ...(b.epoch === 0 ? {} : { epoch: b.epoch }) } as const;
      return reply ? { ...tap, reply } : tap;
    }
    default:
      return null;
  }
}

async function sent(res: Response, via: "reply" | "push", messageCount: number): Promise<Delivery> {
  const parsed = SentMessages.safeParse(await res.json().catch(() => null));
  const ids = parsed.success ? parsed.data.sentMessages : undefined;
  if (!ids || ids.length !== messageCount) return { kind: "sent", via };
  return { kind: "sent", via, providerMessages: ids.map((m, position) => ({ id: m.id, position })) };
}

export function lineChannel(
  secrets: { channelSecret: string; accessToken: string } | null,
  recordReply?: (at: EpochMs) => Promise<void>,
  timeoutMs = CHANNEL_API_TIMEOUT_MS,
): ChannelAdapter {
  if (!secrets) return disabledChannel("line");
  const auth = { authorization: `Bearer ${secrets.accessToken}`, "content-type": "application/json" };

  async function reply(token: string, messages: readonly object[]): Promise<Delivery | null> {
    try {
      const res = await fetch(`${API}/reply`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ replyToken: token, messages }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return sent(res, "reply", messages.length);
      // LINE answers 400 to an invalid or already used reply token.
      if (res.status === 400) return null;
      const body = await res.text();
      // A 5xx can come after LINE accepted the reply and spent the token.
      if (res.status >= 500) return { kind: "in_doubt", afterMs: CHANNEL_RETRY_MS, detail: `${res.status} ${body}` };
      return classify(res.status, body);
    } catch (err) {
      return { kind: "in_doubt", afterMs: CHANNEL_RETRY_MS, detail: String(err) };
    }
  }

  async function push(msg: OutboundMessage, messages: readonly object[], operatorAlert = false): Promise<Delivery> {
    try {
      // LINE dedupes pushes on X-Line-Retry-Key and answers 409 to a repeat, so a resend after a crash isn't
      // delivered twice.
      const res = await fetch(`${API}/push`, {
        method: "POST",
        headers: { ...auth, "x-line-retry-key": msg.id },
        body: JSON.stringify({ to: msg.to.channelUserId, messages }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok || res.status === 409) return sent(res, "push", messages.length);
      const body = await res.text();
      if (operatorAlert && res.status === 400 && invalidPushRecipient(body)) return { kind: "recipient_gone" };
      return classify(res.status, body);
    } catch (err) {
      return { kind: "retry", afterMs: CHANNEL_RETRY_MS, detail: String(err) };
    }
  }

  async function loading(to: Identity): Promise<void> {
    try {
      const res = await fetch("https://api.line.me/v2/bot/chat/loading/start", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ chatId: to.channelUserId, loadingSeconds: LOADING_SECONDS }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) diagnostic("line_loading_failed", res.status);
    } catch {
      diagnostic("line_loading_failed");
    }
  }

  return {
    async receive(req: Request): Promise<Received> {
      const given = req.headers.get("x-line-signature");
      if (given === null) return { kind: "rejected", status: 401 };
      const raw = await boundedRequestBody(req, MAX_WEBHOOK_BYTES);
      if (raw === null) return { kind: "rejected", status: 413 };
      if (!sameSecret(given, await signature(secrets.channelSecret, raw.buffer))) return { kind: "rejected", status: 401 };

      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return { kind: "accepted", envelopes: [], ignored: 1 };
      }
      const body = WebhookBody.safeParse(json);
      if (!body.success) return { kind: "accepted", envelopes: [], ignored: 1 };

      const envelopes: InboundEnvelope[] = [];
      for (const item of body.data.events) {
        const e = WebhookEvent.safeParse(item);
        if (!e.success || e.data.source.type !== "user" || !e.data.source.userId) continue;
        const event = toEvent(e.data);
        if (!event) continue;
        const identity = { channel: "line", channelUserId: e.data.source.userId } as const;
        envelopes.push({
          agent: personAgentKey(identity),
          identity,
          key: eventKey.line(e.data.webhookEventId),
          receivedAt: e.data.timestamp as EpochMs,
          event,
        });
      }
      return { kind: "accepted", envelopes, ignored: body.data.events.length - envelopes.length };
    },

    deliverOperatorAlert: (msg) => push(msg, toMessages(msg), true),

    working: { everyMs: (LOADING_SECONDS - 5) * 1000, show: loading },

    fetchMedia: (ref, maxBytes) =>
      fetchFile(`https://api-data.line.me/v2/bot/message/${encodeURIComponent(ref.id)}/content`, { headers: { authorization: auth.authorization } }, ref.kind, maxBytes),

    async deliver(msg: OutboundMessage, now: EpochMs, live: () => boolean = () => true): Promise<Delivery> {
      const messages = toMessages(msg);
      if (msg.file) return push(msg, messages);
      if (msg.reply && now < msg.reply.expiresAt - REPLY_TOKEN_SAFETY_MS) {
        const replied = await reply(msg.reply.token, messages);
        if (replied !== null) {
          if (replied.kind === "sent" && recordReply) {
            try {
              await recordReply(now);
            } catch {
              // A counter failure must not cause the outbox to resend an accepted reply.
              diagnostic("line_reply_usage_write_failed");
            }
          }
          return replied;
        }
        if (msg.replyOnly) return { kind: "failed", detail: "reply_only: the reply token was refused" };
        if (!live()) return { kind: "fenced" };
        const pushed = await push(msg, messages);
        return pushed.kind === "retry" ? { ...pushed, kind: "in_doubt" } : pushed;
      }
      if (msg.replyOnly) return { kind: "failed", detail: "reply_only: no fresh reply token" };
      return push(msg, messages);
    },
  };
}

/** LINE caps a quick reply's label at 20 characters; a button rides on the last text. */
const MAX_LABEL = 20;

function toMessages(msg: OutboundMessage): object[] {
  const file = msg.file;
  const files: object[] = [];
  if (file?.kind === "image") {
    if (file.caption) files.push({ type: "text", text: file.caption });
    files.push({ type: "image", originalContentUrl: file.url, previewImageUrl: file.url });
  }
  if (file?.kind === "link") files.push({ type: "text", text: [file.caption, file.label, file.url].filter(Boolean).join("\n") });
  const texts = msg.texts.flatMap((text, i) => splitAtParagraphs(formatMarkdown(text, msg.markdown?.[i] ?? []).plain, MAX_TEXT)).slice(0, MAX_MESSAGES - files.length);
  const attachment = outboundAttachment(msg);
  const messages = [...texts.map((text) => ({ type: "text", text })), ...files];
  return messages.map((message, i) => {
    if (!attachment || i !== messages.length - 1) return message;
    if (attachment.kind === "button") {
      const label = clipGraphemes(attachment.button.label, MAX_LABEL);
      return { ...message, quickReply: { items: [{ type: "action", action: { type: "postback", label, data: attachment.button.data, displayText: attachment.button.label } }] } };
    }
    const items = attachment.options.map((option) => ({
      type: "action",
      action: { type: "message", label: clipGraphemes(option, MAX_LABEL), text: option },
    }));
    return { ...message, quickReply: { items } };
  });
}

function classify(status: number, body: string): Delivery {
  // A 429 is either the per-second rate limit (try again) or the month's message quota (it won't clear).
  if (status === 429 && body.includes("monthly limit")) return { kind: "failed", detail: `quota: ${body}` };
  if (status === 429 || status >= 500) return { kind: "retry", afterMs: CHANNEL_RETRY_MS, detail: `${status} ${body}` };
  return { kind: "failed", detail: `${status} ${body}` };
}

function invalidPushRecipient(body: string): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return false;
  }
  const error = ErrorBody.safeParse(raw).data;
  return error?.details?.some(({ property }) => property === "to") === true
    || error?.message?.startsWith("The property, 'to', in the request body is invalid (") === true;
}

/** This month's message limit (null when the account has none) and the messages sent so far, which count pushes and not replies. */
export async function lineQuota(accessToken: string, timeoutMs = CHANNEL_API_TIMEOUT_MS): Promise<{ readonly limit: number | null; readonly used: number }> {
  const get = async (path: string): Promise<unknown> => {
    const res = await fetch(`${API}/${path}`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`LINE ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  const [quota, consumption] = await Promise.all([get("quota").then((j) => Quota.parse(j)), get("quota/consumption").then((j) => Consumption.parse(j))]);
  return { limit: quota.type === "limited" ? quota.value : null, used: consumption.totalUsage };
}
