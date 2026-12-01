import type { DeliveryAttachment } from "./agent/attachment";
declare const brand: unique symbol;
export type Brand<T, B extends string> = T & { readonly [brand]: B };

export type EpochMs = Brand<number, "EpochMs">;
/** Counts the person's forgets. Work started under an older epoch may not send, save or call out under a newer one. */
export type ForgetEpoch = Brand<number, "ForgetEpoch">;
export type MicroUsd = Brand<number, "MicroUsd">;
export type TimeZone = Brand<string, "TimeZone">;
export type LocalDateTime = Brand<string, "LocalDateTime">;
export type LocalDate = Brand<string, "LocalDate">;

export const REPEATS = ["daily", "weekdays", "weekly", "monthly"] as const;
export const REPEAT_DAYS = { min: 2, max: 30 } as const;
export type RepeatDays = Brand<number, "RepeatDays">;
export type MonthlyAnchor = Brand<string, "MonthlyAnchor">;
/** The first local time fixes the cadence. A monthly anchor keeps the requested day even in a shorter month. */
export type Repeat =
  | { readonly every: "monthly"; readonly anchor: LocalDateTime | MonthlyAnchor }
  | { readonly every: Exclude<(typeof REPEATS)[number], "monthly"> | RepeatDays; readonly anchor: LocalDateTime };

export function isRepeatDays(value: number): value is RepeatDays {
  return Number.isInteger(value) && value >= REPEAT_DAYS.min && value <= REPEAT_DAYS.max;
}
export type UtcMonth = Brand<string, "UtcMonth">;
export type TimeOfDay = `${number}:${number}`;

export const CHANNEL_IDS = ["line", "telegram", "dev"] as const;
export type ChannelId = (typeof CHANNEL_IDS)[number];

export const LANGUAGES = ["th", "en"] as const;
export type Language = (typeof LANGUAGES)[number];

/** The language a person's code-written notices start in, until they ask for another. */
export const CHANNEL_LANGUAGE: { readonly [K in ChannelId]: Language } = { line: "th", telegram: "en", dev: "en" };

export type Identity = { readonly channel: ChannelId; readonly channelUserId: string };

export type AgentKey = Brand<string, "AgentKey">;

export function personAgentKey(identity: Identity): AgentKey {
  if (identity.channelUserId.length === 0 || identity.channelUserId.includes(":")) {
    throw new Error(`invalid channel user id: ${JSON.stringify(identity.channelUserId)}`);
  }
  return `p:${identity.channel}:${identity.channelUserId}` as AgentKey;
}

export type EventKey = Brand<string, "EventKey">;
export const eventKey = {
  /** LINE `webhookEventId`. Stable across redeliveries. */
  line: (webhookEventId: string): EventKey => `line:${webhookEventId}` as EventKey,
  /** Telegram `update_id`. Stable across webhook retries. */
  telegram: (updateId: number): EventKey => `tg:${updateId}` as EventKey,
  dev: (clientId: string): EventKey => `dev:${clientId}` as EventKey,
  wakeup: (id: WakeupId): EventKey => `wake:${id}` as EventKey,
  watch: (id: number): EventKey => `watch:${id}` as EventKey,
  checkin: (day: LocalDate): EventKey => `checkin:${day}` as EventKey,
  box: (name: string): EventKey => `box:${name}` as EventKey,
  billing: (what: string): EventKey => `billing:${what}` as EventKey,
  /** A message about the person's model access: a key connected, refused or removed. */
  access: (what: string): EventKey => `access:${what}` as EventKey,
  /** A message /retry queues again; the id makes each retry its own inbox row. */
  retry: (id: string): EventKey => `retry:${id}` as EventKey,
  file: (id: OutboxId): EventKey => `file:${id}` as EventKey,
  prune: (at: EpochMs): EventKey => `prune:${at}` as EventKey,
} as const;

export type WakeupId = Brand<number, "WakeupId">;
export type WakeupKey = Brand<string, "WakeupKey">;
export const WAKEUP_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const CHECKIN_KEY = "daily-checkin" as WakeupKey;

export function parseWakeupKey(raw: string): WakeupKey | null {
  return WAKEUP_KEY_PATTERN.test(raw) ? (raw as WakeupKey) : null;
}

export type WakeupOrigin = "person" | "agent" | "system";

export type OutboxId = Brand<string, "OutboxId">;

export type ReplyHandle = { readonly token: string; readonly expiresAt: EpochMs };

export type ProviderMessageReference = { readonly id: string; readonly position: number };

/** A message the person pointed at. A reference is resolved to text before the model sees it; an unresolved one is not shown. */
export type MessageQuote =
  | { readonly kind: "reference"; readonly id: string }
  | { readonly kind: "text"; readonly text: string; readonly at: EpochMs; readonly id?: string };

/**
 * A photo or PDF the person sent, kept only as the provider's pointer: a LINE message id or a Telegram file id. The bytes
 * are fetched when its turn runs and never stored. `size` is the provider's own figure, when it gives one.
 */
export type MediaRef = { readonly kind: "photo" | "pdf"; readonly id: string; readonly size?: number };

/** What the person sent that no lane reads; code answers it with a fixed notice. Voice would need speech-to-text first. */
export const UNREADABLE = ["voice", "audio", "video", "sticker", "animation", "file", "location", "contact", "photo_elsewhere", "too_large", "other"] as const;
export type Unreadable = (typeof UNREADABLE)[number];

export type ChannelEvent =
  /** `redacted`: code removed a possible credential, `revoke` one the person should revoke, or withheld the entire message before storage. */
  | {
      readonly kind: "message";
      /** What the person typed; for a photo or file, its caption, or "". */
      readonly text: string;
      readonly reply?: ReplyHandle;
      readonly redacted?: true | "revoke" | "key_only" | "withheld";
      readonly edited?: true;
      readonly messageId?: string;
      readonly quote?: MessageQuote;
      /** Set on Telegram option taps to the forget epoch of the button they came from. */
      readonly optionEpoch?: ForgetEpoch;
      readonly media?: MediaRef;
      readonly unreadable?: Unreadable;
    }
  | {
      readonly kind: "reaction";
      readonly emoji: string;
      /** The provider's id of the message the reaction is on. */
      readonly messageId: string;
      readonly reply?: ReplyHandle;
      /** The kept text of Giraffe's message, filled in from the store when it is still held. */
      readonly messageText?: string;
    }
  | {
      readonly kind: "lifecycle";
      readonly change: "follow" | "block";
      readonly at: EpochMs;
      readonly reply?: ReplyHandle;
      /** The invite code a follow arrived with, such as Telegram's `/start CODE`. */
      readonly code?: InviteCode;
    }
  /** `epoch`: the forget epoch the button was sent in; absent on a button from before buttons carried one, which is epoch 0. */
  | { readonly kind: "choice"; readonly choice: InboundChoice; readonly at: EpochMs; readonly reply?: ReplyHandle; readonly epoch?: ForgetEpoch };

const SENT: Readonly<Record<MediaRef["kind"] | Unreadable, string>> = {
  photo: "photo", pdf: "PDF", voice: "voice message", audio: "audio", video: "video", sticker: "sticker", animation: "GIF",
  file: "file", location: "location", contact: "contact", photo_elsewhere: "photo", too_large: "file", other: "message",
};

/** A message as the chat history and the prompt show it: what was sent, then any caption. */
export function personText(e: Pick<Extract<ChannelEvent, { kind: "message" }>, "text" | "media" | "unreadable">): string {
  const what = e.media?.kind ?? e.unreadable;
  if (what === undefined) return e.text;
  return e.text ? `[${SENT[what]}] ${e.text}` : `[${SENT[what]}]`;
}

export type InboundEnvelope = {
  readonly agent: AgentKey;
  readonly identity: Identity;
  readonly key: EventKey;
  readonly receivedAt: EpochMs;
  readonly event: ChannelEvent;
  readonly initialLanguage?: Language;
};

export type AgentEvent =
  | ChannelEvent
  | {
      readonly kind: "wakeup";
      readonly wakeupId: WakeupId;
      readonly key: WakeupKey;
      readonly origin: Exclude<WakeupOrigin, "system">;
      readonly note: string;
      readonly dueAt: EpochMs;
      readonly firedAt: EpochMs;
      /** The task this wake-up was scheduled to follow up, checked when it was scheduled. */
      readonly task: TaskId | null;
      /** True only for a check code scheduled itself, never the model. */
      readonly bookkeeping: boolean;
      readonly repeat: Repeat | null;
      readonly timeZone?: TimeZone;
    }
  | { readonly kind: "checkin"; readonly day: LocalDate; readonly dueAt: EpochMs; readonly firedAt: EpochMs };

export type AgentEventKind = AgentEvent["kind"];

export type Intent = "reply" | "requested" | "unasked";

export function intentOf(e: AgentEvent): Intent {
  switch (e.kind) {
    case "message":
    case "reaction":
      return "reply";
    case "lifecycle":
    case "choice":
      return "reply";
    case "wakeup":
      return e.origin === "person" ? "requested" : "unasked";
    case "checkin":
      return "unasked";
    default:
      return assertNever(e);
  }
}

export type ReplyOptions =
  | readonly [string, string]
  | readonly [string, string, string]
  | readonly [string, string, string, string];

/**
 * One row because a LINE reply token is single-use and carries up to 5 messages, so a turn's texts
 * must go out in one call.
 */
export type TextSpan = { readonly start: number; readonly length: number };

export type OutboundMessage = {
  readonly id: OutboxId;
  readonly to: Identity;
  readonly texts: readonly [string, ...string[]];
  /** Parallel to `texts`: the spans the model wrote as Markdown. Everything else is code-written and literal. */
  readonly markdown?: readonly (readonly TextSpan[])[];
  readonly intent: Intent;
  readonly document?: { readonly fileName: string; readonly mimeType: string; readonly payload: string };
  readonly file?: DeliveryAttachment;
  readonly reply?: ReplyHandle;
  /** One button under the last text, labelled in the person's language. */
  readonly button?: { readonly label: string; readonly data: string };
  /** Tappable answer options under the last text. A message with an action button shows that button instead. */
  readonly options?: ReplyOptions;
  readonly optionEpoch?: ForgetEpoch;
  /** Never pushed: sent only on the reply token. Set for anyone not admitted, so strangers cost no billed sends. */
  readonly replyOnly?: boolean;
};

export type TaskId = Brand<number, "TaskId">;
/** The model's name for a task, reused across turns; the same slug grammar as wake-up keys. */
export type TaskRef = Brand<string, "TaskRef">;
export const parseTaskRef = (raw: string): TaskRef | null => (WAKEUP_KEY_PATTERN.test(raw) ? (raw as TaskRef) : null);

/** Descriptive only: no gate decides anything by kind. Chat and reminders are not tasks. */
export const TASK_KINDS = ["plan", "booking", "site", "group", "other"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const TASK_STATUSES = ["open", "completed", "closed", "expired"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

type FactRule = { readonly completes: boolean; readonly decision: boolean };
/**
 * Everything code knows happened to a task, and the one list of what completes a task or counts as the
 * person's own decision. A new kind of evidence is a new entry here; no table or view keeps a copy.
 */
export const FACTS = {
  opened: { completes: false, decision: false },
  proposed: { completes: false, decision: false },
  plan_accepted: { completes: true, decision: true },
  closed: { completes: false, decision: false },
  expired: { completes: false, decision: false },
} as const satisfies Record<string, FactRule>;
export type FactKind = keyof typeof FACTS;

/** The event that caused a fact, or the drain's prune for a task code expired. */
export type FactCause = { readonly key: EventKey; readonly kind: AgentEventKind | "prune"; readonly at: EpochMs };
export type TaskFact = {
  readonly kind: FactKind;
  /** A proposal id, job id or outbox id; "" when the fact has none, so UNIQUE(task_id, kind, ref) dedupes. */
  readonly ref: string;
  readonly detail: Readonly<Record<string, string | number | boolean>>;
  readonly cause: FactCause;
};
const isPersonEvent = (k: FactCause["kind"]): boolean => k === "message" || k === "choice";
export const personDecision = (f: TaskFact): boolean => FACTS[f.kind].decision && isPersonEvent(f.cause.kind);

/** `<task id>.<version>`, such as "7.1". */
export type ProposalId = Brand<string, "ProposalId">;
export const proposalId = (task: TaskId, version: number): ProposalId => `${task}.${version}` as ProposalId;

/**
 * `backup`: yes to the person's own key backing up their Claude plan. It names the key revision it was asked about;
 * null is a button from before buttons carried one.
 */
export type Choice =
  | { readonly kind: "accept"; readonly proposal: ProposalId }
  | { readonly kind: "consent"; readonly version: typeof CONSENT_VERSION; readonly invite?: InviteCode }
  | { readonly kind: "backup"; readonly revision: number | null }
  | { readonly kind: "connection_write"; readonly approval: string }
  | { readonly kind: "erase" | "start"; readonly challenge: string };

type InboundChoice = Choice | { readonly kind: "obsolete_consent" };

/**
 * Raised only for a material change to the consent message (what is collected, who receives it, why, or the person's
 * rights). A wording fix keeps it. Raising it asks every admitted person to agree again before their next answer, and a
 * button from an older message cannot grant consent.
 */
export const CONSENT_VERSION = 2;

/** "a:7.1", "c2" or "b:3": short enough for Telegram's 64-byte callback_data and a LINE postback. */
export function choiceToken(c: Choice): string {
  switch (c.kind) {
    case "accept":
      return `a:${c.proposal}`;
    case "consent":
      return `c${CONSENT_VERSION}`;
    case "backup":
      return c.revision === null ? "b" : `b:${c.revision}`;
    case "connection_write":
      return `w:${c.approval}`;
    case "erase":
      return `${c.kind}:${c.challenge}`;
    case "start":
      return `s${CONSENT_VERSION}:${c.challenge}`;
  }
}

export function parseChoice(token: string): Choice | null {
  const write = /^w:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(token);
  if (write) return { kind: "connection_write", approval: write[1] };
  const account = /^(erase|s\d+):([a-f0-9]{32})$/.exec(token);
  if (account && account[1] !== "erase" && account[1] !== `s${CONSENT_VERSION}`) return null;
  if (account) return { kind: account[1] === "erase" ? "erase" : "start", challenge: account[2] };
  if (token === `c${CONSENT_VERSION}`) return { kind: "consent", version: CONSENT_VERSION };
  if (token === "b") return { kind: "backup", revision: null };
  const backup = /^b:(\d{1,9})$/.exec(token);
  if (backup) return { kind: "backup", revision: Number(backup[1]) };
  const m = /^a:([1-9]\d{0,9}\.[1-9]\d{0,5})$/.exec(token);
  return m ? { kind: "accept", proposal: m[1] as ProposalId } : null;
}

/** A button's data: its choice token, and after a forget the epoch it was sent in, so a tap on an older button can be refused. */
export const buttonData = (token: string, epoch: ForgetEpoch): string => (epoch === 0 ? token : `${token}@${epoch}`);

export function parseButton(data: string): { readonly choice: InboundChoice; readonly epoch: ForgetEpoch } | null {
  const m = /^([^@]+)(?:@([1-9]\d{0,15}))?$/.exec(data);
  if (!m) return null;
  const epoch = Number(m[2] ?? 0);
  if (!Number.isSafeInteger(epoch)) return null;
  const choice: InboundChoice | null = parseChoice(m[1]) ??
    (/^(?:c|start:[a-f0-9]{32})$/.test(m[1]) ? { kind: "obsolete_consent" } : null);
  return choice && { choice, epoch: epoch as ForgetEpoch };
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function graphemes(text: string): string[] {
  return [...graphemeSegmenter.segment(text)].map((part) => part.segment);
}

/** Cuts to at most `max` grapheme clusters, with no marker added. */
export function cutGraphemes(text: string, max: number): string {
  const parts = graphemes(text);
  return parts.length <= max ? text : parts.slice(0, max).join("");
}

/** Cuts to at most `max` grapheme clusters, ending in an ellipsis when text was dropped. */
export function clipGraphemes(text: string, max: number): string {
  const parts = graphemes(text);
  return parts.length <= max ? text : `${parts.slice(0, max - 1).join("")}…`;
}

/** The model proposes raw options; this is the list code allows through. */
export function cleanReplyOptions(given: readonly string[], maxGraphemes: number): ReplyOptions | null {
  if (given.length < 2 || given.length > 4) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of given) {
    const option = cutGraphemes(raw.trim(), maxGraphemes);
    if (option.length === 0 || seen.has(option)) continue;
    seen.add(option);
    out.push(option);
  }
  return out.length < 2 ? null : (out as unknown as ReplyOptions);
}

export function parseReplyOptions(raw: unknown, maxGraphemes: number): ReplyOptions | null {
  return Array.isArray(raw) && raw.every((x) => typeof x === "string") ? cleanReplyOptions(raw, maxGraphemes) : null;
}

export type OutboundAttachment =
  | { readonly kind: "button"; readonly button: NonNullable<OutboundMessage["button"]> }
  | { readonly kind: "options"; readonly options: ReplyOptions };

/** The action button wins because it is code's confirmation of consent, a key backup or a plan. */
export function outboundAttachment(msg: Pick<OutboundMessage, "button" | "options">): OutboundAttachment | null {
  if (msg.button) return { kind: "button", button: msg.button };
  if (msg.options) return { kind: "options", options: msg.options };
  return null;
}

export type InviteCode = Brand<string, "InviteCode">;
export const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const INVITE_CODE = new RegExp(`^[${INVITE_ALPHABET}]{6,8}$`);

export function newInviteCode(): InviteCode {
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => INVITE_ALPHABET[b % INVITE_ALPHABET.length]).join("") as InviteCode;
}

export function parseInviteCode(raw: string): InviteCode | null {
  const code = raw.trim().toUpperCase();
  return INVITE_CODE.test(code) ? (code as InviteCode) : null;
}

export const COHORTS = ["recruit", "joiner", "staff"] as const;
export type Cohort = (typeof COHORTS)[number];
/** Set by recruiting, through the code, never by the channel a person writes on. */
export const HALVES = ["th_line", "intl_telegram"] as const;
export type Half = (typeof HALVES)[number];

export type Seat = { readonly cohort: Cohort; readonly half: Half | null; readonly code: InviteCode | null; readonly inviter: AgentKey | null };

export const WAITLIST_REASONS = ["no_code", "bad_code", "used", "full"] as const;
export type WaitlistReason = (typeof WAITLIST_REASONS)[number];

export type Admission =
  | { readonly state: "stranger" }
  | { readonly state: "waitlisted"; readonly reason: WaitlistReason; readonly toldOn: LocalDate | null }
  | { readonly state: "consenting"; readonly code: InviteCode; readonly at: EpochMs }
  | { readonly state: "admitted"; readonly seat: Seat; readonly at: EpochMs }
  | { readonly state: "removed"; readonly at: EpochMs };

export const mayspend = (a: Admission): a is Extract<Admission, { state: "admitted" }> => a.state === "admitted";

export type PersonStatus = "active" | "blocked";

export function clip(text: string, max: number): string {
  const cut = text.slice(0, max - 1);
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

const utf8 = new TextEncoder();
const utf8Bytes = (s: string) => utf8.encode(s).length;
const units = (s: string) => s.length;

/** Cuts `text` to at most `max` by `size`, ending in "…", between grapheme clusters, so a Thai vowel or tone mark stays with its letter. */
function clipBy(text: string, max: number, size: (s: string) => number): string {
  if (size(text) <= max) return text;
  let used = size("…");
  let out = "";
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const n = size(segment);
    if (used + n > max) break;
    used += n;
    out += segment;
  }
  return `${out}…`;
}

export const clipBytes = (text: string, maxBytes: number): string => clipBy(text, maxBytes, utf8Bytes);

/** Characters as JavaScript counts them, so a Thai letter, vowel or tone mark is one, like an English letter, and none is more than 3 bytes. */
export const clipChars = (text: string, maxChars: number): string => clipBy(text, maxChars, units);

export function assertNever(x: never): never {
  throw new Error(`unreachable: ${JSON.stringify(x)}`);
}
