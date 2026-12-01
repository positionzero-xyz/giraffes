import { isImage } from "../agent/attachment";
import { browserCommand } from "../agent/browser-takeover";
import { diagnostic } from "../diagnostics";
import { z } from "zod";
import { buttonData, eventKey, LANGUAGES, outboundAttachment, parseButton, parseInviteCode, personAgentKey, type ChannelEvent, type EpochMs, type ForgetEpoch, type Identity, type Language, type OutboundMessage, type TextSpan, type Unreadable } from "../domain";
import { CHANNEL_API_TIMEOUT_MS, CHANNEL_RETRY_MS, disabledChannel, sameSecret, type ChannelAdapter, type Delivery, type DeliveryProgress, type OperatorAlertDelivery, type Received } from "./channel";
import { fetchFile, FILES, type FetchedFile } from "./files";
import { formatMarkdown, splitAtParagraphs } from "./markdown";

const Chat = z.object({ id: z.number().int(), type: z.string() });
const Sender = z.object({ id: z.number().int().optional().catch(undefined), language_code: z.string().optional() }).optional().catch(undefined);
const MessageId = z.number().int().positive();
const QuotedMessage = z.object({
  message_id: MessageId.optional().catch(undefined),
  text: z.string(),
  date: z.number().int().positive().max(Math.floor(Number.MAX_SAFE_INTEGER / 1000)),
}).optional().catch(undefined);
const FileSize = z.number().int().nonnegative().optional().catch(undefined);
const PhotoSize = z.object({ file_id: z.string().min(1), file_size: FileSize });
const Document = z.object({ file_id: z.string().min(1), mime_type: z.string().optional().catch(undefined), file_size: FileSize });
const Message = z.looseObject({
  message_id: MessageId.optional().catch(undefined),
  date: z.number(),
  chat: Chat,
  from: Sender,
  text: z.string().optional(),
  caption: z.string().optional().catch(undefined),
  photo: z.array(PhotoSize).optional().catch(undefined),
  document: Document.optional().catch(undefined),
  reply_to_message: QuotedMessage,
});
type Message = z.infer<typeof Message>;
const ReactionType = z.looseObject({ type: z.string(), emoji: z.string().optional().catch(undefined) });
const MessageReaction = z.object({
  message_id: MessageId,
  date: z.number().int().positive().max(Math.floor(Number.MAX_SAFE_INTEGER / 1000)),
  chat: Chat,
  user: Sender,
  old_reaction: z.array(ReactionType),
  new_reaction: z.array(ReactionType),
});
const TelegramFile = z.object({ ok: z.literal(true), result: z.object({ file_path: z.string().regex(/^[\w./-]+$/).refine((p) => !p.includes("..")).optional(), file_size: FileSize }) });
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
  message_reaction: MessageReaction.optional(),
});
type Update = z.infer<typeof Update>;
type TelegramEvent = { readonly chatId: number; readonly at: EpochMs; readonly event: ChannelEvent; readonly languageCode: string | undefined };

/** Telegram sends a GIF as both an animation and a document, so the animation is read first. */
const UNREAD: readonly (readonly [string, Unreadable])[] = [
  ["animation", "animation"], ["sticker", "sticker"], ["voice", "voice"], ["audio", "audio"], ["video", "video"], ["video_note", "video"],
  ["location", "location"], ["venue", "location"], ["contact", "contact"],
];
const IMAGE_DOCUMENTS: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/** Null for a plain text message. A photo is fetched at its largest size that fits the cap; Telegram lists sizes smallest first. */
function sentFile(m: Message): Pick<Extract<ChannelEvent, { kind: "message" }>, "media" | "unreadable"> | null {
  const size = (n: number | undefined) => (n === undefined ? {} : { size: n });
  if (m.photo !== undefined && m.photo.length > 0) {
    const fits = m.photo.filter((p) => (p.file_size ?? 0) <= FILES.maxBytes).at(-1);
    return fits ? { media: { kind: "photo", id: fits.file_id, ...size(fits.file_size) } } : { unreadable: "too_large" };
  }
  const unread = UNREAD.find(([key]) => key in m);
  if (unread) return { unreadable: unread[1] };
  if (m.document !== undefined) {
    const d = m.document;
    const kind = d.mime_type === "application/pdf" ? "pdf" : d.mime_type !== undefined && IMAGE_DOCUMENTS.has(d.mime_type) ? "photo" : null;
    if (kind === null) return { unreadable: "file" };
    if (d.file_size !== undefined && d.file_size > FILES.maxBytes) return { unreadable: "too_large" };
    return { media: { kind, id: d.file_id, ...size(d.file_size) } };
  }
  return m.text === undefined ? { unreadable: "other" } : null;
}

function optionReply(data: string, markup: z.infer<typeof InlineMarkup> | undefined): ChannelEvent | null {
  const m = /^opt:([0-3])(?:@([1-9]\d{0,15}))?$/.exec(data);
  if (!m || !markup) return null;
  const index = Number(m[1]);
  const epoch = Number(m[2] ?? 0);
  if (!Number.isSafeInteger(epoch)) return null;
  const button = markup.inline_keyboard.flat()[index];
  return button?.callback_data === data ? { kind: "message", text: button.text, optionEpoch: epoch as ForgetEpoch } : null;
}

function addedEmoji(oldReaction: readonly z.infer<typeof ReactionType>[], newReaction: readonly z.infer<typeof ReactionType>[]): string | null {
  const before = new Set(oldReaction.flatMap((r) => (r.type === "emoji" && r.emoji !== undefined ? [r.emoji] : [])));
  return newReaction.find((r) => r.type === "emoji" && r.emoji !== undefined && !before.has(r.emoji))?.emoji ?? null;
}

/** A tap carries no time of its own, so `now` stands in for it. */
function toEvent(u: Update, now: EpochMs): TelegramEvent | null {
  const reaction = u.message_reaction;
  if (reaction?.chat.type === "private") {
    const emoji = addedEmoji(reaction.old_reaction, reaction.new_reaction);
    if (emoji === null) return null;
    const at = (reaction.date * 1000) as EpochMs;
    return {
      chatId: reaction.chat.id,
      at,
      event: { kind: "reaction", emoji, messageId: String(reaction.message_id) },
      languageCode: reaction.user?.language_code,
    };
  }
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
    const text = m.text ?? m.caption ?? "";
    if (browserCommand(text) && (edited || m.text === undefined || m.from?.id !== m.chat.id)) return null;
    // An edit changes only the caption, so the file is not fetched again.
    const file = sentFile(m);
    if (edited && file !== null && text === "") return null;
    const quoted = m.reply_to_message;
    const quote = quoted && {
      kind: "text" as const, text: quoted.text, at: (quoted.date * 1000) as EpochMs,
      ...(quoted.message_id === undefined ? {} : { id: String(quoted.message_id) }),
    };
    return {
      ...source,
      event: {
        kind: "message", text,
        ...(edited || file === null ? {} : file),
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

  type ApiResult = { readonly ok: boolean; readonly status: number; readonly json: unknown };
  type InlineKeyboard = readonly (readonly { readonly text: string; readonly callback_data: string }[])[];

  async function postJson(path: string, payload: Readonly<Record<string, unknown>>): Promise<ApiResult> {
    const res = await fetch(`${api}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
  }

  async function postForm(path: string, form: FormData): Promise<ApiResult> {
    const res = await fetch(`${api}/${path}`, { method: "POST", body: form, signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
  }

  function deliveryOf(result: ApiResult, position: number): OperatorAlertDelivery {
    if (result.ok) {
      const sent = Sent.safeParse(result.json).data;
      const providerMessages = sent && [{ id: String(sent.result.message_id), position }];
      return { kind: "sent", via: "push", ...(providerMessages && { providerMessages }) };
    }
    const detail = `${result.status} ${JSON.stringify(result.json)}`;
    if (result.status === 403) return { kind: "recipient_gone" };
    const error = SendError.safeParse(result.json).data;
    if (result.status === 400) {
      const migrated = error?.parameters?.migrate_to_chat_id;
      if (migrated !== undefined) return { kind: "chat_migrated", chatId: String(migrated), detail };
      if (error?.description === "Bad Request: chat not found" || error?.description === "Bad Request: private chat not found") {
        return { kind: "chat_unavailable", detail };
      }
    }
    if (result.status === 429) {
      const retryAfter = error?.parameters?.retry_after;
      return { kind: "retry", afterMs: retryAfter === undefined ? CHANNEL_RETRY_MS : retryAfter * 1000, detail };
    }
    if (result.status >= 500) return { kind: "retry", afterMs: CHANNEL_RETRY_MS, detail };
    return { kind: "failed", detail };
  }

  function cantParseEntities(result: ApiResult): boolean {
    if (result.status !== 400) return false;
    const description = SendError.safeParse(result.json).data?.description?.toLowerCase().replace(/’/g, "'");
    return description?.includes("can't parse entities") === true;
  }

  function joinedMarkdown(msg: OutboundMessage): readonly TextSpan[] {
    const spans: TextSpan[] = [];
    let offset = 0;
    for (const [i, text] of msg.texts.entries()) {
      for (const span of msg.markdown?.[i] ?? []) spans.push({ start: span.start + offset, length: span.length });
      offset += text.length + 2;
    }
    return spans;
  }

  function partMarkdown(spans: readonly TextSpan[], start: number, length: number): readonly TextSpan[] {
    const end = start + length;
    return spans.flatMap((span) => {
      const from = Math.max(span.start, start);
      const to = Math.min(span.start + span.length, end);
      return to > from ? [{ start: from - start, length: to - from }] : [];
    });
  }

  async function sendTextPart(part: string, keyboard: InlineKeyboard | null, position: number, chatId: string, markdown: readonly TextSpan[]): Promise<OperatorAlertDelivery> {
    const formatted = formatMarkdown(part, markdown);
    const base = {
      chat_id: chatId,
      link_preview_options: { is_disabled: true },
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    };
    let result = await postJson("sendMessage", { ...base, text: formatted.html, parse_mode: "HTML" });
    if (cantParseEntities(result)) result = await postJson("sendMessage", { ...base, text: formatted.plain });
    return deliveryOf(result, position);
  }

  async function sendDocument(msg: OutboundMessage, document: NonNullable<OutboundMessage["document"]>, text: string): Promise<OperatorAlertDelivery> {
    const { fileName, mimeType, payload } = document;
    const formatted = formatMarkdown(text, []);
    const post = (caption: string, html: boolean) => {
      const form = new FormData();
      form.set("chat_id", msg.to.channelUserId);
      form.set("caption", caption);
      if (html) form.set("parse_mode", "HTML");
      form.set("document", new Blob([payload], { type: mimeType }), fileName);
      return postForm("sendDocument", form);
    };
    let result = await post(formatted.html, true);
    if (cantParseEntities(result)) result = await post(formatted.plain, false);
    return deliveryOf(result, 0);
  }

  async function sendFile(msg: OutboundMessage, file: Extract<NonNullable<OutboundMessage["file"]>, { kind: "upload" }>["file"],
    live: () => boolean, progress?: DeliveryProgress): Promise<OperatorAlertDelivery> {
    const photo = isImage(file.mimeType);
    const form = new FormData();
    form.set("chat_id", msg.to.channelUserId);
    if (file.caption) form.set("caption", file.caption);
    form.set(photo ? "photo" : "document", new Blob([file.bytes], { type: file.mimeType }), file.fileName);
    if (!live()) return { kind: "fenced" };
    // Telegram has no upload retry key. A crash or timeout after this write leaves an ambiguous delivery.
    if (progress?.startFile && !await progress.startFile()) return { kind: "failed", detail: "file upload already attempted or expired", file: true };
    try {
      const result = await postForm(photo ? "sendPhoto" : "sendDocument", form);
      if (result.status === 429) progress?.retryFile?.();
      if (result.status >= 500) return { kind: "failed", detail: "file upload outcome unknown", file: true };
      const delivery = deliveryOf(result, 0);
      return delivery.kind === "retry" || delivery.kind === "in_doubt" || delivery.kind === "failed" ? { ...delivery, file: true } : delivery;
    } catch {
      return { kind: "failed", detail: "file upload outcome unknown", file: true };
    }
  }

  /** Positions checkpoint accepted text parts. File uploads have a separate durable send marker. */
  async function send(msg: OutboundMessage, live: () => boolean = () => true, progress?: DeliveryProgress): Promise<OperatorAlertDelivery> {
    const attachment = outboundAttachment(msg);
    const keyboard: InlineKeyboard | null =
      attachment?.kind === "button"
        ? [[{ text: attachment.button.label, callback_data: attachment.button.data }]]
        : attachment?.kind === "options"
          ? attachment.options.map((text, i) => [{ text, callback_data: buttonData(`opt:${i}`, msg.optionEpoch ?? (0 as ForgetEpoch)) }])
          : null;
    try {
      const text = msg.texts.join("\n\n");
      if (msg.document) return await sendDocument(msg, msg.document, text);
      const parts = splitAtParagraphs(text, SEND_MESSAGE_MAX_CHARS);
      const markdown = joinedMarkdown(msg);
      const providerMessages: { id: string; position: number }[] = [];
      const startPart = progress?.startPart ?? 0;
      let search = 0;
      for (const [position, part] of parts.entries()) {
        const at = text.indexOf(part, search);
        search = (at === -1 ? search : at) + part.length;
        if (position < startPart) continue;
        if (position > 0 && !live()) return { kind: "fenced" };
        const result = await sendTextPart(
          part,
          position === parts.length - 1 ? keyboard : null,
          position,
          msg.to.channelUserId,
          at === -1 ? [] : partMarkdown(markdown, at, part.length),
        );
        if (result.kind !== "sent") return result;
        await progress?.sent(position, result.providerMessages?.[0]?.id ?? null);
        if (result.providerMessages) providerMessages.push(...result.providerMessages);
      }
      if (msg.file?.kind === "upload") {
        const file = await sendFile(msg, msg.file.file, live, progress);
        if (file.kind !== "sent") return file;
      }
      return providerMessages.length > 0 ? { kind: "sent", via: "push", providerMessages } : { kind: "sent", via: "push" };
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

    async deliver(msg: OutboundMessage, _now: EpochMs, live?: () => boolean, progress?: DeliveryProgress): Promise<Delivery> {
      const result = await send(msg, live, progress);
      if (result.kind === "chat_migrated" || result.kind === "chat_unavailable") return { kind: "failed", detail: result.detail };
      return result;
    },

    deliverOperatorAlert: (msg) => send(msg),

    working: { everyMs: 4000, show: typing },

    async fetchMedia(ref, maxBytes): Promise<FetchedFile> {
      try {
        const res = await fetch(`${api}/getFile`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ file_id: ref.id }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const file = TelegramFile.safeParse(await res.json().catch(() => null)).data?.result;
        if (!res.ok || file?.file_path === undefined) {
          diagnostic("file_fetch_failed", res.status);
          return { kind: "failed" };
        }
        if (file.file_size !== undefined && file.file_size > maxBytes) return { kind: "too_large" };
        return await fetchFile(`https://api.telegram.org/file/bot${secrets.botToken}/${file.file_path}`, {}, ref.kind, maxBytes);
      } catch {
        diagnostic("file_fetch_failed");
        return { kind: "failed" };
      }
    },
  };
}
