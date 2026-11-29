import { diagnostic } from "../diagnostics";
import { z } from "zod";
import { buttonData, eventKey, LANGUAGES, outboundAttachment, parseButton, parseInviteCode, personAgentKey, type ChannelEvent, type EpochMs, type ForgetEpoch, type Identity, type Language, type OutboundMessage } from "../domain";
import { CHANNEL_API_TIMEOUT_MS, CHANNEL_RETRY_MS, disabledChannel, plainText, sameSecret, type ChannelAdapter, type Delivery, type OperatorAlertDelivery, type Received } from "./channel";

const Chat = z.object({ id: z.number().int(), type: z.string() });
const Sender = z.object({ language_code: z.string().optional() }).optional().catch(undefined);
const MessageId = z.number().int().positive();
const QuotedMessage = z.object({
  message_id: MessageId.optional().catch(undefined),
  text: z.string(),
  date: z.number().int().positive().max(Math.floor(Number.MAX_SAFE_INTEGER / 1000)),
}).optional().catch(undefined);
const Message = z.looseObject({
  message_id: MessageId.optional().catch(undefined),
  date: z.number(),
  chat: Chat,
  from: Sender,
  text: z.string().optional(),
  reply_to_message: QuotedMessage,
});
const InlineButton = z.object({ text: z.string(), callback_data: z.string().optional() });
const InlineMarkup = z.object({ inline_keyboard: z.array(z.array(InlineButton)) });
const Update = z.object({
  update_id: z.number().int(),
  message: Message.optional(),
  edited_message: Message.optional(),
  my_chat_member: z
    .object({ date: z.number(), chat: Chat, from: Sender, new_chat_member: z.object({ status: z.string() }) })
    .optional(),
  callback_query: z
    .object({ id: z.string(), from: Sender, message: z.object({ chat: Chat, reply_markup: InlineMarkup.optional() }).optional(), data: z.string().optional() })
    .optional(),
});
type Update = z.infer<typeof Update>;
type TelegramEvent = { readonly chatId: number; readonly at: EpochMs; readonly event: ChannelEvent; readonly languageCode: string | undefined };

const MEDIA = ["photo", "sticker", "voice", "audio", "video", "video_note", "animation", "document", "location", "contact"] as const;

function optionReply(data: string, markup: z.infer<typeof InlineMarkup> | undefined): ChannelEvent | null {
  const m = /^opt:([0-3])(?:@([1-9]\d{0,15}))?$/.exec(data);
  if (!m || !markup) return null;
  const index = Number(m[1]);
  const epoch = Number(m[2] ?? 0);
  if (!Number.isSafeInteger(epoch)) return null;
  const button = markup.inline_keyboard.flat()[index];
  return button?.callback_data === data ? { kind: "message", text: button.text, optionEpoch: epoch as ForgetEpoch } : null;
}

/** A tap carries no time of its own, so `now` stands in for it. */
function toEvent(u: Update, now: EpochMs): TelegramEvent | null {
  const tap = u.callback_query;
  if (tap?.message?.chat.type === "private") {
    const b = tap.data === undefined ? null : parseButton(tap.data);
    if (b) return { chatId: tap.message.chat.id, at: now, event: { kind: "choice", choice: b.choice, at: now, ...(b.epoch === 0 ? {} : { epoch: b.epoch }) }, languageCode: tap.from?.language_code };
    const event = tap.data === undefined ? null : optionReply(tap.data, tap.message.reply_markup);
    return event === null ? null : { chatId: tap.message.chat.id, at: now, event, languageCode: tap.from?.language_code };
  }
  const edited = u.edited_message !== undefined;
  const m = u.message ?? u.edited_message;
  if (m && m.chat.type === "private") {
    const at = (m.date * 1000) as EpochMs;
    const source = { chatId: m.chat.id, at, languageCode: m.from?.language_code };
    if (!edited && (m.text === "/start" || m.text?.startsWith("/start "))) {
      const code = parseInviteCode(m.text.slice("/start".length));
      return { ...source, event: code ? { kind: "lifecycle", change: "follow", at, code } : { kind: "lifecycle", change: "follow", at } };
    }
    const text = m.text ?? `[sent a ${MEDIA.find((k) => k in m) ?? "message"}]`;
    const quoted = m.reply_to_message;
    const quote = quoted && {
      kind: "text" as const, text: quoted.text, at: (quoted.date * 1000) as EpochMs,
      ...(quoted.message_id === undefined ? {} : { id: String(quoted.message_id) }),
    };
    return {
      ...source,
      event: {
        kind: "message", text,
        ...(m.message_id === undefined ? {} : { messageId: String(m.message_id) }),
        ...(edited ? { edited: true } : {}),
        ...(quote ? { quote } : {}),
      },
    };
  }
  const member = u.my_chat_member;
  if (member && member.chat.type === "private") {
    const at = (member.date * 1000) as EpochMs;
    const status = member.new_chat_member.status;
    const source = { chatId: member.chat.id, at, languageCode: member.from?.language_code };
    if (status === "kicked") return { ...source, event: { kind: "lifecycle", change: "block", at } };
    if (status === "member") return { ...source, event: { kind: "lifecycle", change: "follow", at } };
  }
  return null;
}

function supportedLanguage(code: string | undefined): Language | undefined {
  if (code === undefined) return undefined;
  try {
    const language = new Intl.Locale(code).language;
    return LANGUAGES.find((supported) => supported === language);
  } catch {
    return undefined;
  }
}

const Sent = z.object({ result: z.object({ message_id: MessageId }) });
const SendError = z.object({
  description: z.string().optional(),
  parameters: z.object({ retry_after: z.number().optional(), migrate_to_chat_id: z.number().int().negative().optional() }).optional(),
});

export const SEND_MESSAGE_MAX_CHARS = 4096;

export function telegramChannel(secrets: { botToken: string; webhookSecret: string } | null, timeoutMs = CHANNEL_API_TIMEOUT_MS): ChannelAdapter {
  if (!secrets) return disabledChannel("telegram");
  const api = `https://api.telegram.org/bot${secrets.botToken}`;

  /** Stops the button's spinner. A failure is only cosmetic, so the tap is still handled. */
  async function answer(id: string): Promise<void> {
    try {
      const res = await fetch(`${api}/answerCallbackQuery`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ callback_query_id: id }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) diagnostic("telegram_callback_failed", res.status);
    } catch {
      diagnostic("telegram_callback_failed");
    }
  }

  /** Telegram shows typing for 5 seconds, or until the bot's next message. */
  async function typing(to: Identity): Promise<void> {
    try {
      const res = await fetch(`${api}/sendChatAction`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: to.channelUserId, action: "typing" }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) diagnostic("telegram_typing_failed", res.status);
    } catch {
      diagnostic("telegram_typing_failed");
    }
  }

  /**
   * Telegram sends have no idempotency key, so a crash after a send succeeds but before the row is
   * marked sent re-sends it on recovery.
   */
  async function send(msg: OutboundMessage): Promise<OperatorAlertDelivery> {
    const attachment = outboundAttachment(msg);
    const keyboard =
      attachment?.kind === "button"
        ? [[{ text: attachment.button.label, callback_data: attachment.button.data }]]
        : attachment?.kind === "options"
          ? attachment.options.map((text, i) => [{ text, callback_data: buttonData(`opt:${i}`, msg.optionEpoch ?? (0 as ForgetEpoch)) }])
          : null;
    try {
      const text = plainText(msg.texts.join("\n\n"));
      const signal = AbortSignal.timeout(timeoutMs);
      let res: Response;
      if (msg.document) {
        const { fileName, mimeType, payload } = msg.document;
        const form = new FormData();
        form.set("chat_id", msg.to.channelUserId);
        form.set("caption", text);
        form.set("document", new Blob([payload], { type: mimeType }), fileName);
        res = await fetch(`${api}/sendDocument`, { method: "POST", body: form, signal });
      } else {
        res = await fetch(`${api}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: msg.to.channelUserId,
            text,
            link_preview_options: { is_disabled: true },
            ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
          }),
          signal,
        });
      }
      if (res.ok) {
        const sent = Sent.safeParse(await res.json().catch(() => null)).data;
        const providerMessages = sent && [{ id: String(sent.result.message_id), position: 0 }];
        return { kind: "sent", via: "push", ...(providerMessages && { providerMessages }) };
      }
      const body: unknown = await res.json().catch(() => null);
      const detail = `${res.status} ${JSON.stringify(body)}`;
      if (res.status === 403) return { kind: "recipient_gone" };
      const error = SendError.safeParse(body).data;
      if (res.status === 400) {
        const migrated = error?.parameters?.migrate_to_chat_id;
        if (migrated !== undefined) return { kind: "chat_migrated", chatId: String(migrated), detail };
        if (error?.description === "Bad Request: chat not found" || error?.description === "Bad Request: private chat not found") {
          return { kind: "chat_unavailable", detail };
        }
      }
      if (res.status === 429) {
        const retryAfter = error?.parameters?.retry_after;
        return { kind: "retry", afterMs: retryAfter === undefined ? CHANNEL_RETRY_MS : retryAfter * 1000, detail };
      }
      if (res.status >= 500) return { kind: "retry", afterMs: CHANNEL_RETRY_MS, detail };
      return { kind: "failed", detail };
    } catch (err) {
      return { kind: "retry", afterMs: CHANNEL_RETRY_MS, detail: String(err) };
    }
  }

  return {
    async receive(req: Request): Promise<Received> {
      const given = req.headers.get("x-telegram-bot-api-secret-token");
      if (given === null || !sameSecret(given, secrets.webhookSecret)) return { kind: "rejected", status: 401 };
      const update = Update.safeParse(await req.json().catch(() => null));
      const parsed = update.success ? toEvent(update.data, Date.now() as EpochMs) : null;
      if (!update.success || !parsed) return { kind: "accepted", envelopes: [], ignored: 1 };
      if (update.data.callback_query) await answer(update.data.callback_query.id);
      // In a private chat the chat id is the person's user id.
      const identity = { channel: "telegram", channelUserId: String(parsed.chatId) } as const;
      const initialLanguage = supportedLanguage(parsed.languageCode);
      return {
        kind: "accepted",
        envelopes: [
          {
            agent: personAgentKey(identity),
            identity,
            key: eventKey.telegram(update.data.update_id),
            receivedAt: parsed.at,
            event: parsed.event,
            ...(initialLanguage === undefined ? {} : { initialLanguage }),
          },
        ],
        ignored: 0,
      };
    },

    async deliver(msg: OutboundMessage): Promise<Delivery> {
      const result = await send(msg);
      if (result.kind === "chat_migrated" || result.kind === "chat_unavailable") return { kind: "failed", detail: result.detail };
      return result;
    },

    deliverOperatorAlert: send,

    working: { everyMs: 4000, show: typing },
  };
}
