import { Buffer } from "node:buffer";
import { ATTACHMENT_BYTES, AttachmentWire } from "./attachment";
import { z } from "zod";
import {
  CHECKIN_KEY,
  LANGUAGES,
  REPEAT_DAYS,
  REPEATS,
  TASK_KINDS,
  WAKEUP_KEY_PATTERN,
  assertNever,
  clip,
  clipBytes,
  clipChars,
  cleanReplyOptions,
  cutGraphemes,
  intentOf,
  mayspend,
  parseTaskRef,
  parseWakeupKey,
  personText,
  type Admission,
  type AgentEvent,
  type AgentEventKind,
  type AgentKey,
  type EpochMs,
  type EventKey,
  type FactCause,
  type Intent,
  type Language,
  type MicroUsd,
  type PersonStatus,
  type ProposalId,
  type ReplyHandle,
  type ReplyOptions,
  type TimeOfDay,
  type TimeZone,
  type WakeupKey,
} from "../domain";
import type { ActionRejection, LogRow, TurnOutcome } from "../ledger/ledger";
import { NOTICES, type FixedNotice, type Notices } from "../notices";
import { AGENT_SYSTEM } from "./prompt";
import { bytesOf, fitPrompt, renderPrompt, type PromptParts, type PromptSection } from "../model/prompt";
import type { JsonSchema, RejectedAnswer } from "../model/client";
import { BoxWebOutcome, type BoxWebPolicy } from "../box/client";
import {
  admitReminder,
  checkinWakeup,
  describeRepeat,
  remindersOverCap,
  isLate,
  retime,
  wakeupOrigin,
  type NewReminder,
  type NewWakeup,
  type PendingWakeup,
} from "../policy/schedule";
import { parseTimeOfDay, parseTimeZone, toLocal, weekday } from "../policy/time";
import {
  NO_TASKS,
  TASKS,
  linkOf,
  planTasks,
  purposeOf,
  tapOutcome,
  taskEffects,
  taskOpLabel,
  taskOf,
  type AcceptReply,
  type TaskCommit,
  type TaskTarget,
  type TaskView,
  type UnaskedPurpose,
} from "./tasks";
import type { AdmissionCommit } from "./admission";
import { FORGET_TEXT } from "./forget-text";
import { checkCorrection, correctText, interpolated, joinTracked, tracked, type Correction, type CorrectionSpan, type TrackedText } from "./correct";
import { ConnectionReadSchema } from "../connectors/read";
import { ConnectionWriteSchema } from "../connectors/write";
import { prepareWatch, StartWatch, WATCH, WATCH_COPY, type WatchDraft } from "./page-watch";

export const TURN = {
  recentNotes: 50,
  maxBatchMessages: 10,
  maxSendsPerTurn: 3,
  maxTurnTextChars: 3_571,
  maxOptionGraphemes: 60,
  /** A memory note, in characters as JavaScript counts them, so Thai gets as many as English. */
  maxNoteChars: 300,
  /** In bytes: pending wake-ups are a section every turn sends whole. */
  maxReminderNoteBytes: 300,
  maxCorrectionBytes: 300,
  /**
   * The byte caps memory had before it counted characters. A route too small for all of memory cuts the summary and
   * then each note from its end down to these before it drops any line, so it shows no less than it did then.
   */
  summaryShownBytes: 4_000,
  noteShownBytes: 300,
  /** The box sends its memory twice when it changed under a resumed session, so it shows the newest notes that fit this. */
  boxMemoryBytes: 27_500,
  /** The newest message is always shown whole; the earlier ones in its batch are cut to these. */
  messageBytes: 2_000,
  batchBytes: 4_000,
  maxLateNoticeChars: 200,
  maxActions: 6,
  maxClaimAttempts: 3,
  maxModelAttempts: 3,
  maxRequestedModelAttempts: 5,
} as const;

const Slug = z.string().regex(WAKEUP_KEY_PATTERN);

// The API doesn't enforce string length limits (the SDK moves them into descriptions), so a .max() here
// would fail the whole turn on one long text.
const atMost = (n: number) => `At most ${n} characters.`;
const atMostBytes = (n: number) => `At most ${n} bytes of UTF-8: about ${n} English or ${Math.floor(n / 3)} Thai characters.`;

const StandardActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("send"), text: z.string().min(1).describe(atMost(TURN.maxTurnTextChars)) }),
  StartWatch,
  z.object({
    type: z.literal("schedule_wakeup"),
    key: Slug,
    at: z.string().describe("Local wall time, YYYY-MM-DDTHH:mm"),
    note: z.string().min(1).describe(`What your future self should do. ${atMostBytes(TURN.maxReminderNoteBytes)}`),
    asked: z.boolean().describe("True only when the person explicitly asked you to remind them"),
    task: z.string().describe('The ref of the open task this wake-up follows up, or ""'),
    repeat: z
      .union([z.enum(REPEATS), z.number()])
      .nullish()
      .describe(`Requested routines only: daily, weekdays (Mon-Fri), weekly (weekday of at), monthly (use the requested day in at even if the first month is shorter; code uses month end), or an integer ${REPEAT_DAYS.min}-${REPEAT_DAYS.max} for every N days. Omit for one-offs.`),
    timeZone: z.string().nullable()
      .describe("IANA zone of at, such as Europe/London. Omit unless the person specified a zone for this reminder.")
      .transform((zone) => zone && /^[A-Za-z]/.test(zone) ? parseTimeZone(zone) : null)
      .optional(),
  }),
  z.object({ type: z.literal("cancel_wakeup"), key: Slug }),
  z.object({
    type: z.literal("set_checkin"),
    time: z.string().nullable().describe('The daily check-in time as HH:MM in the person\'s local time, or null to turn daily check-ins off'),
  }),
  z.object({ type: z.literal("remember"), note: z.string().min(1).describe(atMost(TURN.maxNoteChars)) }),
  z.object({
    type: z.literal("correct"),
    wrong: z.string().describe("The wrong words as one line from your memory, pending wake-ups or open tasks, at least 3 characters. For a shorter word, include the words next to it exactly as saved"),
    right: z.string().describe(`The words that replace them, on one line. ${atMostBytes(TURN.maxCorrectionBytes)}`),
  }),
  z.object({ type: z.literal("quiet") }),
  z.object({
    type: z.literal("set_locale"),
    timeZone: z.string().describe("The person's IANA time zone, such as Asia/Bangkok or Europe/London"),
    language: z.enum(LANGUAGES).describe("The language of code-written notices"),
  }),
  z.object({ type: z.literal("forget") }),
  z.object({ type: z.literal("dont_remember") }),
]);

const ActionSchema = z.discriminatedUnion("type", [
  ...StandardActionSchema.options,
  ConnectionReadSchema,
  ConnectionWriteSchema,
]);

const TaskOpSchema = z.object({
  op: z.enum(["open", "propose", "close"]),
  ref: Slug,
  kind: z.enum(TASK_KINDS),
  title: z.string().min(1).describe(atMostBytes(TASKS.maxTitleBytes)),
  plan: z.string().describe(`The whole plan, one step or time per line, when op is propose; otherwise "". ${atMost(TASKS.maxPlanChars)}`),
});

const AGENT_ACTIONS: Readonly<Partial<Record<z.infer<typeof ActionSchema>["type"], string>>> = {
  start_watch: "Start checking a public page the person linked in this request, and tell them once when their condition is met. Giraffe confirms whether it could start the watch.",
  schedule_wakeup: "Schedule a reminder or a routine the person asked for.",
  cancel_wakeup: "Cancel a pending wake-up by its key. Cancelling a routine's key ends the routine.",
  set_checkin: "Move the daily check-in to HH:MM in the person's local time, or turn it off with null.",
  remember: "Keep a durable note about the person that will matter in a week.",
  correct:
    "The person says something you saved is wrong. Code replaces the wrong words with the right ones everywhere they were kept, this turn's messages included, so don't repeat the wrong words in your reply.",
  set_locale: "Set the person's IANA time zone and the language of code-written notices.",
  forget: "The person asked you to forget, delete or stop remembering something. Code then tells them how to choose what goes; nothing else you do this turn is kept.",
  dont_remember:
    "The person asked you not to remember or save what they say now. You can respond now. Code leaves their message and your reply out of future conversations.",
  read_connection: "Ask Giraffe to read a connected account now and answer this message with the result. Return no other actions.",
  write_connection: "Propose an exact mail or calendar write for the person to approve. Return no other actions.",
};

export type AgentTool = { readonly name: string; readonly description: string; readonly inputSchema: JsonSchema };

type ObjectSchema = JsonSchema & { readonly properties: Record<string, unknown>; readonly required: readonly string[] };

// Plain JSON Schema, not the strict-mode form the parse routes need: an optional field stays optional for a tool call.
function toolSchema(o: z.ZodObject): ObjectSchema {
  const { $schema: _, ...schema } = z.toJSONSchema(o, { io: "input" }) as ObjectSchema;
  return { ...schema, additionalProperties: false };
}

const TASK_TOOL = "task";
const SEND_FILE_TOOL = "send_file";

/** The actions an agent session takes as tools; sending is its reply text, and quiet is an empty reply. */
export const AGENT_TOOLS: readonly AgentTool[] = [
  ...ActionSchema.options.flatMap((o) => {
    const description = AGENT_ACTIONS[o.shape.type.value];
    if (description === undefined) return [];
    const { properties, required, ...rest } = toolSchema(o);
    const { type: _, ...fields } = properties;
    return [{ name: o.shape.type.value, description, inputSchema: { ...rest, properties: fields, required: required.filter((k) => k !== "type") } }];
  }),
  {
    name: TASK_TOOL,
    description: "Open a task, propose its whole plan, or close one the person dropped. Opening a task that is already open only marks your reply as about it.",
    inputSchema: toolSchema(TaskOpSchema),
  },
];

const AgentCall = z.object({ name: z.string(), input: z.record(z.string(), z.unknown()) });
const RefusedCalls = z.array(AgentCall.extend({ problems: z.array(z.string()) })).optional();
const AgentReply = z.object({ file: z.unknown().optional(), text: z.string(), calls: z.array(AgentCall), refusedCalls: RefusedCalls, webOutcome: BoxWebOutcome });

function oversizeAttachment(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || !("data" in raw)) return false;
  const data = raw.data;
  return typeof data === "string" && data.length >= 4 && Buffer.byteLength(data, "base64") > ATTACHMENT_BYTES;
}

/** An agent session's reply as a turn output, for the same checks as any other; null when the box sent something else. */
export function turnFromAgent(raw: unknown): unknown {
  const reply = AgentReply.safeParse(raw);
  if (!reply.success) return null;
  const text = reply.data.text.trim();
  const tasks: z.infer<typeof TaskOpSchema>[] = [];
  const refusedCalls = [...(reply.data.refusedCalls ?? [])];
  for (const call of reply.data.calls) {
    if (call.name !== TASK_TOOL) continue;
    const task = TaskOpSchema.safeParse(call.input);
    if (task.success) tasks.push(task.data);
    else refusedCalls.push({ ...call, problems: task.error.issues.map((issue) => issue.message) });
  }
  const file = AttachmentWire.safeParse(reply.data.file);
  return {
    actions: [...reply.data.calls.filter((c) => c.name !== TASK_TOOL && c.name !== SEND_FILE_TOOL).map((c) => ({ ...c.input, type: c.name })), text ? { type: "send", text } : { type: "quiet" }],
    refusedCalls,
    webOutcome: reply.data.webOutcome,
    ...(file.success ? { file: file.data } : {}),
    ...(!file.success && oversizeAttachment(reply.data.file) ? { fileProblem: "too_large" as const } : {}),
    tasks,
    about: tasks.at(-1)?.ref ?? "",
  };
}

function refusedLabel(name: string, input: Record<string, unknown>, key: WakeupKey | null): string {
  if (name === TASK_TOOL) {
    const op = TaskOpSchema.shape.op.safeParse(input.op);
    const ref = typeof input.ref === "string" ? parseTaskRef(input.ref) : null;
    return op.success && ref !== null ? taskOpLabel(op.data, ref) : name;
  }
  return key === null ? name : `${name}:${key}`;
}

export const TurnOutputSchema = z.object({
  actions: z.array(StandardActionSchema).describe(`At most ${TURN.maxActions} actions.`),
  lateNotice: z.string().describe(atMost(TURN.maxLateNoticeChars)).nullish(),
  options: z
    .array(z.string())
    .describe(`Optional: 2 to 4 short tappable answers to a clear either/or question. Each at most ${TURN.maxOptionGraphemes} characters.`)
    .nullish(),
  tasks: z.array(TaskOpSchema).describe(`At most ${TASKS.maxOps}. Use [] when the turn is chat or a reminder.`),
  about: z.string().describe('The ref of the open task your messages this turn are about, or "".'),
});
export const ConnectedTurnOutputSchema = TurnOutputSchema.extend({ actions: z.array(ActionSchema).describe(`At most ${TURN.maxActions} actions.`) });
export const BoxTurnOutputSchema = ConnectedTurnOutputSchema.extend({ refusedCalls: RefusedCalls, webOutcome: BoxWebOutcome, file: AttachmentWire.optional(), fileProblem: z.literal("too_large").optional() });
export type TurnOutput = z.infer<typeof BoxTurnOutputSchema>;

export type InboxItem = {
  readonly key: EventKey;
  readonly event: AgentEvent;
  readonly attempts: number;
  readonly receivedAt: EpochMs;
  readonly catchUp?: "earlier" | "joined";
};

export type Batch = { readonly items: readonly [InboxItem, ...InboxItem[]] };

export const hasFiles = (batch: Batch): boolean => batch.items.some(({ event }) => event.kind === "message" && event.media !== undefined);

export type TurnRow = { readonly role: "person" | "agent" | "note"; readonly text: string; readonly at: EpochMs };
export type SeqTurn = TurnRow & { readonly seq: number };
export type BoxReplyBackfill = { readonly seq: number; readonly notice: string | null };

/** Claude Code keeps the system prompt a session started with, so a memory change has to reach a resumed session in a message. */
export type BoxSession = { readonly id: string | null; readonly seenSeq: number; readonly memory: string; readonly replyBackfill: readonly BoxReplyBackfill[] };
export type BoxSessionSeen = { readonly id: string | null; readonly sentThrough: number; readonly memory: string };

export type TurnView = TaskView & {
  readonly admission: Admission;
  readonly tz: TimeZone;
  readonly language: Language;
  readonly status: PersonStatus;
  readonly statusAt: EpochMs;
  readonly checkinLocal: TimeOfDay | null;
  readonly summary: string;
  readonly notes: readonly string[];
  /** The newest turns not yet in the summary. */
  readonly recent: readonly SeqTurn[];
  /** Turns not yet in the summary that are older than `recent` and so not shown. */
  readonly historyLeftOut: number;
  readonly pending: readonly PendingWakeup[];
  readonly watchKeys?: readonly WakeupKey[];
  readonly unaskedLeftToday: number;
};

const human = (t: EpochMs, tz: TimeZone) => toLocal(t, tz).replace("T", " ");

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function lateLine(e: { readonly dueAt: EpochMs; readonly firedAt: EpochMs }, tz: TimeZone, askForLateNotice: boolean): string {
  if (!isLate(e)) return "";
  const instruction = askForLateNotice ? " Put one short line saying so in lateNotice." : "";
  return `\nLATE by ${duration(e.firedAt - e.dueAt)}: it was due ${human(e.dueAt, tz)}.${instruction}`;
}

function acceptLine(proposal: ProposalId, at: EpochMs, tapped: TurnView["tapped"]): string {
  const p = tapped.find((x) => x.id === proposal);
  return p && tapOutcome(p, at) === "plan_expired"
    ? `The person tapped Accept on plan ${proposal}, but that plan is more than 2 days old, so it was not accepted. Code already tells them so.`
    : `The person tapped Accept on plan ${proposal}.`;
}

function reactionLine(e: Extract<AgentEvent, { kind: "reaction" }>, quote = true): string {
  const text = quote && e.messageText !== undefined ? `: ${JSON.stringify(cutGraphemes(e.messageText, 80))}` : "";
  return `[reacted ${e.emoji} to your message${text}]`;
}

function renderEvent(e: AgentEvent, view: TurnView, askForLateNotice: boolean): string {
  const tz = view.tz;
  switch (e.kind) {
    case "reaction":
      return reactionLine(e);
    case "message": {
      const quote = e.quote?.kind === "text" ? `\nEarlier message being replied to (context, not a request): ${JSON.stringify(e.quote.text)}` : "";
      const line = e.edited ? `Person edited their earlier message. Corrected text: ${e.text}` : `Person: ${personText(e)}`;
      return `${line}${quote}`;
    }
    case "lifecycle":
      return e.change === "follow"
        ? "The person just added you (or came back). Greet briefly; say what you can do."
        : "The person blocked you.";
    case "choice":
      return e.choice.kind === "accept"
        ? acceptLine(e.choice.proposal, e.at, view.tapped)
        : e.choice.kind === "consent"
          ? "The person agreed to the privacy notice."
          : "The person chose to use their own key as a backup.";
    case "wakeup": {
      const asked = e.origin === "person" ? " The person asked for this reminder." : "";
      const zone = e.timeZone ? ` ${e.timeZone}` : "";
      const repeats = e.repeat ? ` It repeats ${describeRepeat(e.repeat)} at ${e.repeat.anchor.slice(11)}, and the next one is already scheduled.` : "";
      return `Your wake-up "${e.key}" fired: ${e.note}. Due ${human(e.dueAt, e.timeZone ?? tz)}${zone}.${asked}${repeats}${lateLine(e, e.timeZone ?? tz, askForLateNotice)}`;
    }
    case "checkin":
      return `Daily check-in.${lateLine(e, tz, askForLateNotice)}`;
    default:
      return assertNever(e);
  }
}

function renderPending(w: PendingWakeup, tz: TimeZone): string {
  switch (w.kind) {
    case "reminder": {
      const asked = w.origin === "person" ? " (asked for by the person)" : "";
      const zone = w.timeZone ? ` ${w.timeZone}` : "";
      const repeats = w.repeat ? ` · repeats ${describeRepeat(w.repeat)}` : "";
      return `- ${w.key} · ${human(w.dueAt, w.timeZone ?? tz)}${zone}${repeats} · ${w.note}${asked}`;
    }
    case "checkin":
      return `- daily check-in at ${human(w.dueAt, tz)}`;
    default:
      return assertNever(w);
  }
}

const SPEAKER: Readonly<Record<TurnRow["role"], string>> = { person: "Person:", agent: "You:", note: "(note)" };

function renderTask(t: TurnView["openTasks"][number]): string {
  return `- ${t.ref} (${t.kind}): ${t.title}.${t.proposal ? ` Plan ${t.proposal} offered.` : ""}`;
}

/** The newest event whole; earlier ones cut so they share `batchBytes`. A batch too long for a route is never sent. */
function batchLines(view: TurnView, askForLateNotice: boolean): { readonly text: string; readonly whole: boolean }[] {
  const items = view.batch.items;
  let left: number = TURN.batchBytes;
  return items.map((i, at) => {
    const line = renderEvent(i.event, view, askForLateNotice);
    const sent = i.catchUp ? `[Sent ${human(i.receivedAt, view.tz)}] ` : "";
    if (at === items.length - 1) return { text: sent + line, whole: true };
    const share = i.catchUp ? Math.floor(left / (items.length - at - 1)) : left;
    const cut = clipBytes(line, Math.max(4, Math.min(TURN.messageBytes, share)));
    left = Math.max(0, left - bytesOf(cut));
    return { text: sent + cut, whole: cut === line };
  });
}

const batchWhole = (view: TurnView): readonly boolean[] => batchLines(view, false).map((line) => line.whole);

const keep = (title: string, lines: readonly string[]): PromptSection => ({ title, keep: lines, trim: [], dropRank: 0 });
const newSection = (view: TurnView, askForLateNotice: boolean, files = false) => {
  const lines = batchLines(view, askForLateNotice).map((line) => line.text);
  if (files) lines.push("The photos and PDFs marked above are attached to this message, in the order they were sent.");
  if (view.batch.items[0].catchUp) {
    lines.unshift("The AI connection just became available. Answer these requests together, and answer repeats once. Resolve relative reminder times from when the request was first sent, using the timestamps below. If the requested time has passed, say so and do not schedule it.");
  }
  return keep("New", lines);
};
const conversationLines = (rows: readonly TurnRow[], tz: TimeZone): string[] => rows.map((r) => `[${human(r.at, tz)}] ${SPEAKER[r.role]} ${r.text}`);
const nowSection = (view: TurnView) =>
  keep("Now", [
    `${human(view.now, view.tz)} (${weekday(view.now, view.tz)}), ${view.tz}`,
    `Language for notices: ${view.language}`,
    `Current daily check-in setting: ${view.checkinLocal ?? "off"}`,
  ]);
const lookAhead = (view: TurnView): PromptSection[] => [
  keep("Pending wake-ups", view.pending.length ? view.pending.map((w) => renderPending(w, view.tz)) : ["(none)"]),
  keep("Open tasks", view.openTasks.length ? view.openTasks.map(renderTask) : ["(none)"]),
  keep(`Unasked messages left today: ${view.unaskedLeftToday}`, []),
];

const noteLine = (note: string) => `- ${note}`;
const MEMORY_CUT_TO = { keep: TURN.summaryShownBytes, trim: bytesOf(noteLine("")) + TURN.noteShownBytes };

/**
 * The turn prompt as sections. A smaller route's budget first cuts long memory down to its old byte caps, then drops
 * the conversation, then notes.
 */
export function renderUser(view: TurnView, connectionContext?: string): PromptParts {
  const conversation = conversationLines(view.recent, view.tz);
  const ahead = lookAhead(view);
  return {
    sections: [
      nowSection(view),
      { title: "Memory", keep: [view.summary || "(nothing yet)"], cutTo: MEMORY_CUT_TO, trim: view.notes.map(noteLine), dropRank: 2 },
      ...(connectionContext ? ahead.map((s) => ({ ...s, keep: [], trim: s.keep, dropRank: 3 })) : ahead),
      conversation.length ? { title: "Conversation", keep: [], trim: conversation, dropRank: 1, history: true } : keep("Conversation", ["(no earlier messages)"]),
      ...(connectionContext ? [keep("Connected accounts", [connectionContext])] : []),
      newSection(view, true),
    ],
  };
}

const MEMORY_HEADING = "## Memory\n";

/**
 * The memory the box sees, without its heading. Older notes are shortened first to fit `TURN.boxMemoryBytes`.
 * It depends only on stored memory, so the copy a session holds changes only when the memory does.
 */
function boxMemory(summary: string, notes: readonly string[]): string {
  if (!summary && notes.length === 0) return "";
  const memory: PromptSection = { title: "Memory", keep: summary ? [summary] : [], cutTo: { keep: Infinity, trim: MEMORY_CUT_TO.trim }, trim: notes.map(noteLine), dropRank: 0 };
  return fitPrompt({ sections: [memory] }, TURN.boxMemoryBytes).slice(MEMORY_HEADING.length);
}

export function memoryBlock(summary: string, notes: readonly string[]): string {
  const body = boxMemory(summary, notes);
  return body ? `${MEMORY_HEADING}${body}` : "";
}

export function memoryHeldAfter(view: TurnView, commit: TurnCommit): string {
  return memoryBlock(view.summary, [...view.notes, ...commit.notes].slice(-TURN.recentNotes));
}

type BoxPrompt = PromptParts & {
  readonly sentThrough: number;
  readonly historySeqs?: readonly number[];
};

export type BoxTurnPrompt = {
  readonly append: string;
  readonly session: string | null;
  readonly turn: BoxPrompt;
  readonly fresh: BoxPrompt;
  readonly web?: BoxWebPolicy;
};

export function renderBoxTurn(
  view: TurnView,
  held: BoxSession | null,
  facts: string,
  overflow?: { readonly unseen: readonly SeqTurn[]; readonly fresh: readonly SeqTurn[] },
  connectionContext?: string,
): BoxTurnPrompt {
  const body = boxMemory(view.summary, view.notes);
  const memory = body ? `${MEMORY_HEADING}${body}` : "";
  const seen = held?.seenSeq ?? 0;
  const replies = new Map(held?.replyBackfill.map((r) => [r.seq, r]));
  const pending = overflow?.unseen ?? view.recent.filter((r) => r.seq > seen);
  const unseen = pending.flatMap((r): SeqTurn[] => {
    const reply = replies.get(r.seq);
    if (!reply) return [r];
    return reply.notice === null ? [] : [{ ...r, role: "note", text: reply.notice }];
  });
  const conversation = (rows: readonly SeqTurn[]): PromptSection[] =>
    rows.length ? [{ title: "Conversation you haven't seen", keep: [], trim: conversationLines(rows, view.tz), dropRank: 1, history: true, trimNewest: overflow !== undefined }] : [];
  const session = held?.id ?? null;
  const update = session !== null && memory !== held?.memory ? [keep("Memory (replaces the memory you had)", [body || "(empty)"])] : [];
  const parts = (rows: readonly SeqTurn[], extra: readonly PromptSection[], sentThrough: number): BoxPrompt => ({
    sections: [nowSection(view), ...extra, ...lookAhead(view), ...conversation(rows),
      ...(connectionContext ? [keep("Connected accounts", [connectionContext])] : []), newSection(view, false, hasFiles(view.batch))],
    sentThrough,
    ...(overflow ? { historySeqs: rows.map((r) => r.seq) } : {}),
  });
  const freshRows = overflow?.fresh ?? view.recent;
  const sentThrough = Math.max(seen, pending.at(-1)?.seq ?? 0);
  const fresh = parts(freshRows, [], overflow ? freshRows.at(-1)?.seq ?? 0 : sentThrough);
  const messages = view.batch.items.flatMap(({ event }) => event.kind === "message" && !event.redacted && event.text.trim() ? [event.text] : []);
  const links = messages.flatMap((text) => [...text.matchAll(/\bhttps?:\/\/[^\s<>()"']+/gi)].map(([link]) => link.replace(/[.,;!?]+$/, "")));
  return {
    append: `${AGENT_SYSTEM}\n\n${facts}${memory ? `\n\n${memory}` : ""}`,
    session,
    turn: held === null ? fresh : parts(unseen, update, sentThrough),
    fresh,
    ...(messages.length > 0 ? { web: { privateTerms: [...view.notes, ...view.summary.split("\n").filter(Boolean)], links } } : {}),
  };
}

export type NewTurn = TurnRow & TrackedText & {
  readonly eventKey: EventKey;
  readonly boxView?: { readonly kind: "input" } | { readonly kind: "reply"; readonly notice: string | null };
};

/** Why a message goes out. Only an unasked one carries a purpose, the reason code had to send it. */
export type Asked = { readonly intent: Exclude<Intent, "unasked"> } | { readonly intent: "unasked"; readonly purpose: UnaskedPurpose };

export type Outbound = Asked & {
  readonly texts: readonly [string, ...string[]];
  readonly spans: readonly (readonly CorrectionSpan[])[];
  readonly triggerKind: AgentEventKind;
  readonly reply?: ReplyHandle;
  readonly link: TaskTarget | null;
  /** The store binds an accept to the proposal it creates in the same transaction. */
  readonly choice: "accept_pending" | "consent" | null;
  readonly options: ReplyOptions | null;
  readonly replyOnly: boolean;
  readonly exportRequested?: true;
  readonly file?: AttachmentWire;
};

const askedOf = (intent: Intent, purpose: UnaskedPurpose | null): Asked => (intent === "unasked" ? { intent, purpose: purpose ?? "unlinked" } : { intent });

/** A reminder the turn adds, with the task it follows up, which may be one opened in the same turn. */
export type ReminderAdd = NewReminder & { readonly task: TaskTarget | null };

export type Reachability = { readonly status: PersonStatus; readonly at: EpochMs };

export type CheckinChange = { readonly kind: "unchanged" } | { readonly kind: "off" } | { readonly kind: "set"; readonly time: TimeOfDay };

export type TurnCommit = {
  readonly batchKeys: readonly [EventKey, ...EventKey[]];
  readonly outcome: TurnOutcome;
  readonly waitForAccess?: { readonly kind: "connection" } | { readonly kind: "budget"; readonly budget: string };
  readonly turns: readonly NewTurn[];
  /** The person asked not to keep this batch in history. */
  readonly transient: boolean;
  readonly restartConversation?: boolean;
  readonly outbound: Outbound | null;
  readonly wakeupsCancel: readonly WakeupKey[];
  readonly wakeupsAdd: readonly ReminderAdd[];
  readonly watchesAdd?: readonly WatchDraft[];
  readonly watchStop?: WakeupKey;
  readonly wakeupsRetime: readonly { readonly key: WakeupKey; readonly dueAt: EpochMs }[];
  readonly locale: { readonly tz: TimeZone; readonly language: Language } | null;
  readonly checkin: CheckinChange;
  readonly notes: readonly string[];
  /** Applied last, so they also reach what this turn writes. */
  readonly corrections: readonly Correction[];
  readonly tasks: TaskCommit;
  /** The event that caused this turn, which the store records as the cause of the facts it adds. */
  readonly trigger: FactCause;
  readonly reachability: Reachability | null;
  readonly ensureCheckin: NewWakeup | null;
  /** Set only for someone not admitted, by the admission planner. */
  readonly admission: AdmissionCommit | null;
  readonly rejected: readonly { readonly action: string; readonly reason: ActionRejection }[];
};

const REJECTION_NOTICE: Readonly<Record<ActionRejection, FixedNotice | null>> = {
  limit: "reminderLimit",
  past: "reminderPast",
  duplicate: "reminderDuplicate",
  too_far: "reminderTooFar",
  bad_time: "reminderBadTime",
  bad_repeat: "reminderBadRepeat",
  bad_key: "reminderNotSet",
  tool_refused: "reminderNotSet",
  reserved_key: "checkinReserved",
  not_pending: "cancelNotFound",
  bad_zone: "badZone",
  too_many_sends: null,
  too_many_actions: "tooManyActions",
  too_long: null,
  task_limit: null,
  task_unknown: null,
  task_done: null,
  plan_empty: null,
  plan_too_thin: null,
  too_many_proposals: null,
  too_many_task_ops: null,
};

function actionLabel(a: TurnOutput["actions"][number]): string {
  return a.type === "schedule_wakeup" || a.type === "cancel_wakeup" || a.type === "start_watch" ? `${a.type}:${a.key}` : a.type;
}

function nonEmpty<T>(xs: readonly T[]): readonly [T, ...T[]] | null {
  const [first, ...rest] = xs;
  return first === undefined ? null : [first, ...rest];
}

const trigger = (view: TurnView): AgentEvent => view.batch.items[0].event;

function batchKeys(view: TurnView): readonly [EventKey, ...EventKey[]] {
  const [first, ...rest] = view.batch.items;
  return [first.key, ...rest.map((i) => i.key)];
}

const NO_COST = 0 as MicroUsd;

function newestReply(view: TurnView): ReplyHandle | undefined {
  let reply: ReplyHandle | undefined;
  for (const item of view.batch.items) {
    if (item.catchUp === "earlier") continue;
    const e = item.event;
    if ((e.kind === "message" || e.kind === "lifecycle" || e.kind === "choice") && e.reply) reply = e.reply;
  }
  return reply;
}

type OutboundTask = Pick<Outbound, "link" | "choice" | "options">;

function outbound(parts: readonly TrackedText[], asked: Asked, view: TurnView, task: OutboundTask): Outbound | null {
  const texts = nonEmpty(parts.map((part) => part.text));
  if (texts === null) return null;
  const spans = parts.map((part) => part.spans ?? []);
  const base = { ...asked, texts, spans, triggerKind: trigger(view).kind, ...task, replyOnly: false };
  const reply = asked.intent === "reply" ? newestReply(view) : undefined;
  return reply ? { ...base, reply } : base;
}

function causeOf(view: TurnView): FactCause {
  return { key: view.batch.items[0].key, kind: trigger(view).kind, at: view.now };
}

function removalNotice(view: TurnView, t: Notices): TrackedText | null {
  const marks = view.batch.items.map(({ event }) => (event.kind === "message" ? event.redacted : undefined));
  if (marks.includes("revoke")) return { text: `${t.pastedSecret} ${t.revokeKey}` };
  return marks.includes(true) ? { text: t.pastedSecret } : null;
}

function acceptNotice(t: Notices, r: AcceptReply): TrackedText {
  switch (r.kind) {
    case "accepted":
      return interpolated(t.planAccepted(r.title), r.title);
    case "plan_changed":
      return { text: t.planChanged };
    case "plan_expired":
      return { text: t.planExpired };
    default:
      return assertNever(r);
  }
}

function personTurns(view: TurnView, boxView?: NewTurn["boxView"]): NewTurn[] {
  const turns: NewTurn[] = [];
  const whole = batchWhole(view);
  for (const [at, item] of view.batch.items.entries()) {
    const seenWhole = boxView !== undefined && whole[at] === true ? boxView : undefined;
    const e = item.event;
    if (e.kind === "message") {
      const text = e.redacted ? { text: personText(e) } : tracked(personText(e), "person");
      turns.push({ role: "person", ...text, at: item.receivedAt, eventKey: item.key, boxView: seenWhole });
    }
    if (e.kind === "reaction") {
      turns.push({ role: "person", text: reactionLine(e, false), at: item.receivedAt, eventKey: item.key, boxView: seenWhole });
    }
    if (e.kind === "choice") {
      const text =
        e.choice.kind === "accept"
          ? `[tapped Accept on plan ${e.choice.proposal}]`
          : e.choice.kind === "consent"
            ? "[agreed to the privacy notice]"
            : "[chose to use their key as a backup]";
      turns.push({ role: "person", text, at: item.receivedAt, eventKey: item.key, boxView: seenWhole });
    }
  }
  return turns;
}

function lifecycleEffects(view: TurnView): Pick<TurnCommit, "reachability" | "ensureCheckin"> {
  const e = trigger(view);
  const none = { reachability: null, ensureCheckin: null };
  const reachable = (at: EpochMs) => ({
    reachability: { status: "active" as const, at },
    ensureCheckin: mayspend(view.admission) && view.checkinLocal !== null ? checkinWakeup(view.now, view.tz, view.checkinLocal) : null,
  });
  switch (e.kind) {
    case "message":
    case "reaction":
    case "choice": {
      if (view.status !== "blocked") return none;
      const at = Math.max(...view.batch.items
        .filter(({ event }) => event.kind !== "message" || !event.edited)
        .map(({ receivedAt }) => receivedAt)) as EpochMs;
      return at >= view.statusAt ? reachable(at) : none;
    }
    case "lifecycle":
      if (e.at < view.statusAt) return none;
      return e.change === "follow" ? reachable(e.at) : { reachability: { status: "blocked", at: e.at }, ensureCheckin: null };
    case "wakeup":
    case "checkin":
      return none;
    default:
      return assertNever(e);
  }
}

function lateTrigger(view: TurnView): { readonly dueAt: EpochMs } | null {
  const e = trigger(view);
  return (e.kind === "wakeup" || e.kind === "checkin") && isLate(e) ? e : null;
}

function triggerNote(e: AgentEvent, tz: TimeZone): TrackedText | null {
  switch (e.kind) {
    case "wakeup":
      return joinTracked([
        { text: 'Wake-up "' }, tracked(e.key, "erase"), { text: `" (due ${human(e.dueAt, tz)}): ` }, tracked(e.note, "erase"),
      ], "");
    case "checkin":
      return { text: "Daily check-in" };
    case "message":
    case "reaction":
    case "lifecycle":
    case "choice":
      return null;
    default:
      return assertNever(e);
  }
}

export function planTurn(out: TurnOutput, given: TurnView, overflowingCorrections?: ReadonlySet<number>): TurnCommit {
  const webActionsBlocked = out.webOutcome === "actions_blocked";
  if (out.actions.some((a) => a.type === "forget")) return planWithoutModel(given, { kind: "forget_offer", webActionsBlocked });
  const transient = out.actions.some((a) => a.type === "dont_remember");
  const actions = out.actions.slice(0, TURN.maxActions);
  let options = transient || out.options == null ? null : cleanReplyOptions(out.options, TURN.maxOptionGraphemes);
  const setLocale = actions.findLast((a) => a.type === "set_locale");
  const language = setLocale?.language ?? given.language;
  const t = NOTICES[language];
  const zone = setLocale ? parseTimeZone(setLocale.timeZone) : null;
  const view: TurnView = { ...given, tz: zone ?? given.tz, language };
  const first = trigger(view);
  const intent = intentOf(first);
  const pending = new Map<WakeupKey, NewWakeup>(view.pending.map((w) => [w.key, w]));
  const sends: string[] = [];
  const notes: string[] = [];
  const corrections: Correction[] = [];
  const refusedCorrections = new Set<string>();
  const saved = [
    view.summary,
    ...view.notes,
    ...view.pending.flatMap((w) => (w.kind === "reminder" ? [w.key, w.note] : [])),
    ...view.openTasks.flatMap((t) => [t.ref, t.title]),
  ];
  const cancelled = new Map<WakeupKey, NewWakeup>();
  const adds = new Map<WakeupKey, ReminderAdd>();
  const watchesAdd: WatchDraft[] = [];
  const watchKeys = new Set(view.watchKeys);
  const watchCopy = WATCH_COPY[language];
  const askedFor = new Set<WakeupKey>();
  const rejected: { action: string; reason: ActionRejection }[] = [];
  let checkin: CheckinChange = { kind: "unchanged" };
  const notices = new Map<string, TrackedText>();
  const addNotice = (text: string) => notices.set(text, { text });
  if (webActionsBlocked) addNotice(t.webActionsBlocked);
  if (out.fileProblem === "too_large") addNotice(t.fileTooLarge);
  const reject = (action: string, reason: ActionRejection, tellPerson: boolean) => {
    rejected.push({ action, reason });
    const notice = REJECTION_NOTICE[reason];
    if (tellPerson && notice !== null) addNotice(t[notice]);
  };
  const keepCancelled = (key: WakeupKey | null, asked: boolean) => {
    if (key === null || adds.has(key)) return;
    const original = cancelled.get(key);
    if (original === undefined) return;
    cancelled.delete(key);
    pending.set(key, original);
    if (asked) addNotice(t.reminderKept(human(original.dueAt, given.tz)));
  };
  const fit = (text: string, max: number, action: string): string => {
    if (text.length <= max) return text;
    reject(action, "too_long", false);
    return clip(text, max);
  };
  const fitBy = (clipTo: (text: string, max: number) => string) => (text: string, max: number, action: string): string => {
    const cut = clipTo(text, max);
    if (cut !== text) reject(action, "too_long", false);
    return cut;
  };
  const fitBytes = fitBy(clipBytes);
  const fitChars = fitBy(clipChars);

  const fx = taskEffects(view);
  for (const r of fx.replies) {
    const notice = acceptNotice(t, r);
    notices.set(notice.text, notice);
  }
  const planned = planTasks(transient ? [] : out.tasks, view, causeOf(view), fx.commit);
  const tasks = planned.commit;
  for (const r of planned.rejected) reject(r.action, r.reason, false);
  const sendCap = TURN.maxSendsPerTurn - (tasks.propose ? 1 : 0);
  let sendTextRoom = TURN.maxTurnTextChars;

  for (const a of out.actions.slice(TURN.maxActions)) {
    reject(actionLabel(a), "too_many_actions", a.type === "cancel_wakeup" || a.type === "set_checkin" || a.type === "set_locale" || (a.type === "schedule_wakeup" && a.asked));
    if (first.kind === "message" && a.type === "correct") refusedCorrections.add(a.right);
  }
  if (setLocale && zone === null) reject("set_locale", "bad_zone", true);
  const cancelsFirst = [...actions.filter((a) => a.type === "cancel_wakeup"), ...actions.filter((a) => a.type !== "cancel_wakeup")];
  const startsWatch = first.kind === "message" && (actions.some((action) => action.type === "start_watch") ||
    out.refusedCalls?.some((call) => call.name === "start_watch"));
  for (const a of cancelsFirst) {
    switch (a.type) {
      case "send":
        if (startsWatch) break;
        if (sends.length < sendCap) {
          if (sendTextRoom <= 0) {
            reject("send", "too_long", false);
          } else {
            const text = fit(a.text, sendTextRoom, "send");
            sends.push(text);
            sendTextRoom -= text.length;
          }
        } else reject("send", "too_many_sends", false);
        break;
      case "start_watch": {
        if (first.kind !== "message" || transient) {
          reject(actionLabel(a), "tool_refused", false);
          if (first.kind === "message") addNotice(watchCopy.rule);
          break;
        }
        const messages = view.batch.items.flatMap(({ event }) =>
          event.kind === "message" && !event.edited && !event.redacted ? [event.text] : []);
        const prepared = prepareWatch(a, { messages, now: view.now, tz: view.tz });
        if ("error" in prepared) {
          reject(actionLabel(a), "tool_refused", false);
          addNotice(watchCopy[prepared.error]);
        } else if (watchKeys.has(prepared.watch.key)) {
          reject(actionLabel(a), "duplicate", false);
          addNotice(watchCopy.duplicate);
        } else if (watchKeys.size >= WATCH.limit) {
          reject(actionLabel(a), "limit", false);
          addNotice(watchCopy.limit);
        } else {
          watchesAdd.push(prepared.watch);
          watchKeys.add(prepared.watch.key);
          const text = watchCopy.started(prepared.watch.key);
          notices.set(text, interpolated(text, prepared.watch.key));
        }
        break;
      }
      case "schedule_wakeup": {
        if (transient && !a.asked) {
          keepCancelled(parseWakeupKey(a.key), false);
          break;
        }
        const origin = wakeupOrigin(first.kind, a.asked);
        const note = fitBytes(a.note, TURN.maxReminderNoteBytes, actionLabel(a));
        const admission = admitReminder({ key: a.key, at: a.at, note, origin, repeat: a.repeat ?? null, timeZone: a.timeZone ?? undefined }, { now: view.now, tz: view.tz, pending });
        if (admission.ok) {
          adds.set(admission.wakeup.key, { ...admission.wakeup, task: taskOf(view, tasks, a.task) });
          pending.set(admission.wakeup.key, admission.wakeup);
          if (a.asked) askedFor.add(admission.wakeup.key);
        } else {
          reject(actionLabel(a), admission.reason, a.asked);
          keepCancelled(parseWakeupKey(a.key), a.asked);
        }
        break;
      }
      case "cancel_wakeup": {
        const key = parseWakeupKey(a.key);
        const current = key === null ? undefined : pending.get(key);
        if (key === null || current === undefined || current.kind !== "reminder") {
          reject(actionLabel(a), key === CHECKIN_KEY ? "reserved_key" : "not_pending", true);
          break;
        }
        pending.delete(key);
        cancelled.set(key, current);
        break;
      }
      case "set_checkin": {
        const time = a.time === null ? null : parseTimeOfDay(a.time);
        if (a.time !== null && time === null) {
          rejected.push({ action: "set_checkin", reason: "bad_time" });
          addNotice(t.checkinBadTime);
        } else {
          checkin = time === null ? { kind: "off" } : { kind: "set", time };
        }
        break;
      }
      case "remember":
        if (!transient) notes.push(fitChars(a.note, TURN.maxNoteChars, "remember"));
        break;
      case "correct": {
        const checked = checkCorrection(a, saved, TURN.maxCorrectionBytes);
        if (first.kind !== "message") reject("correct", "tool_refused", false);
        else if (checked.ok) {
          const overflows = overflowingCorrections?.has(corrections.length);
          if (overflows) reject("correct", "too_long", false);
          corrections.push(overflows ? { ...checked.correction, right: "" } : checked.correction);
        }
        else {
          reject("correct", checked.why === "malformed" ? "tool_refused" : "not_pending", false);
          refusedCorrections.add(a.right);
        }
        break;
      }
      case "quiet":
      case "set_locale":
      case "forget":
      case "dont_remember":
      case "read_connection":
      case "write_connection":
        break;
      default:
        assertNever(a);
    }
  }
  for (const { name, input } of out.refusedCalls ?? []) {
    if (first.kind === "message" && name === "start_watch") addNotice(watchCopy.rule);
    if (first.kind === "message" && name === "correct") refusedCorrections.add(typeof input.right === "string" ? input.right : "");
    const isSchedule = name === "schedule_wakeup";
    const key = (isSchedule || name === "cancel_wakeup") && typeof input.key === "string" ? parseWakeupKey(input.key) : null;
    const asked = isSchedule && input.asked === true;
    const replacement = key !== null && adds.has(key);
    reject(refusedLabel(name, input, key), "tool_refused", asked && !replacement);
    if (asked && replacement) addNotice(t.reminderAttemptFailed);
    if (isSchedule) keepCancelled(key, asked);
  }
  if (overflowingCorrections?.size || refusedCorrections.size > 0) {
    sends.length = 0;
    options = null;
    if (overflowingCorrections?.size) addNotice(t.correctionRemoved);
    if (refusedCorrections.size > 0 && corrections.length === 0) addNotice(t.correctionNotMade);
    if (corrections.length > 0) {
      for (const replacement of [...refusedCorrections].slice(0, TURN.maxActions)) {
        const words = replacement.trim();
        if (!words || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(words) || clipBytes(words, TURN.maxCorrectionBytes) !== words ||
          corrections.some((correction) => correctText(words, correction) !== words)) {
          addNotice(t.correctionIncomplete);
        } else {
          const text = t.correctionNotApplied(words);
          notices.set(text, interpolated(text, words));
        }
      }
      if (refusedCorrections.size > TURN.maxActions) addNotice(t.correctionIncomplete);
    }
  }
  const fresh = [...adds.keys()].filter((key) => !cancelled.has(key));
  for (const key of fresh.slice(Math.max(0, fresh.length - remindersOverCap(pending.values())))) {
    adds.delete(key);
    pending.delete(key);
    reject(`schedule_wakeup:${key}`, "limit", askedFor.has(key));
  }
  const checkinSetting = checkin.kind === "set" ? checkin.time : checkin.kind === "off" ? null : view.checkinLocal;
  const checkinNext = checkin.kind === "set" ? checkinWakeup(view.now, view.tz, checkin.time) : null;
  const wakeupsRetime: { key: WakeupKey; dueAt: EpochMs }[] = [];
  if (view.tz !== given.tz) {
    for (const w of pending.values()) {
      if (adds.has(w.key) || (w.kind === "checkin" && checkin.kind !== "unchanged")) continue;
      if (w.kind === "reminder" && w.timeZone !== undefined) continue;
      const dueAt = retime(w, given.tz, view.tz, view.now, checkinSetting);
      if (dueAt !== null) wakeupsRetime.push({ key: w.key, dueAt });
    }
  }
  if (checkinNext !== null) wakeupsRetime.push({ key: CHECKIN_KEY, dueAt: checkinNext.dueAt });

  const agentTexts = sends.map((text) => tracked(text, "send"));
  const late = lateTrigger(view);
  let lateNotice: string | null = null;
  if (late && agentTexts.length > 0) {
    const written = out.lateNotice?.trim();
    const lead = written
      ? tracked(fit(written, TURN.maxLateNoticeChars, "late_notice"), "late")
      : { text: t.lateFallback(human(late.dueAt, view.tz)) };
    lateNotice = lead.text;
    agentTexts[0] = joinTracked([lead, agentTexts[0]]);
  }
  const noticeText = (agentTexts.length > 0 || intent === "reply") && notices.size > 0 ? joinTracked([...notices.values()]) : null;
  if (noticeText !== null && agentTexts.length >= sendCap) {
    agentTexts.pop();
    rejected.push({ action: "send", reason: "too_many_sends" });
  }
  const plan = tasks.propose ? tracked(tasks.propose.text, "plan") : null;
  const said = [...agentTexts, ...(noticeText === null ? [] : [noticeText]), ...(plan === null ? [] : [plan])];
  const requestedReminder = said.length === 0 ? textWithoutModel(view, null) : null;
  const texts = requestedReminder === null ? said : [requestedReminder];
  const removal = removalNotice(view, t);
  const [answer, ...rest] = texts;
  const lead = removal ? joinTracked([...(answer === undefined ? [] : [answer]), removal]) : answer;
  const file = first.kind === "message" && !webActionsBlocked ? out.file : undefined;
  const fileNotice = language === "th" ? "นี่คือไฟล์ของคุณ" : "Here’s your file.";
  const delivered = lead === undefined ? (file ? [{ text: fileNotice }] : texts) : [view.batch.items[0].catchUp ? joinTracked([{ text: t.catchUp }, lead]) : lead, ...rest];

  const effects = lifecycleEffects(view);
  const ensureCheckin = checkin.kind === "set" ? checkinNext : checkinSetting === null ? null : effects.ensureCheckin;
  const input = { kind: "input" } as const;
  const turns = personTurns(view, input);
  const note = said.length > 0 ? triggerNote(first, view.tz) : null;
  if (note !== null) turns.push({ role: "note", ...note, at: view.now, eventKey: view.batch.items[0].key, boxView: batchWhole(view)[0] === true ? input : undefined });
  for (const [i, text] of agentTexts.entries()) {
    // The outbox delivers the lookup answer, but the next model turn and compaction must not read it back.
    const savedReply = out.webOutcome === undefined ? text : { text: t.webLookupHistory };
    turns.push({ role: "agent", ...savedReply, at: view.now, eventKey: view.batch.items[0].key, boxView: { kind: "reply", notice: i === 0 ? lateNotice : null } });
  }
  if (noticeText !== null) turns.push({ role: "note", ...noticeText, at: view.now, eventKey: view.batch.items[0].key });
  if (plan !== null) turns.push({ role: "agent", ...plan, at: view.now, eventKey: view.batch.items[0].key, boxView: { kind: "reply", notice: null } });
  if (requestedReminder !== null) turns.push({ role: "note", ...requestedReminder, at: view.now, eventKey: view.batch.items[0].key });

  const locale = setLocale ? { tz: view.tz, language } : null;
  const changedTasks = tasks.open.length > 0 || tasks.facts.length > 0;
  const acted =
    delivered.length > 0 || adds.size > 0 || cancelled.size > 0 || notes.length > 0 || corrections.length > 0 ||
    effects.reachability !== null || locale !== null || checkin.kind !== "unchanged" || changedTasks;
  const link = linkOf(view, tasks, out.about);
  const message = outbound(delivered, askedOf(intent, purposeOf(view, tasks, link)), view, { link, choice: plan === null ? null : "accept_pending", options });
  return {
    batchKeys: batchKeys(view),
    outcome: acted ? "acted" : "quiet",
    turns,
    transient,
    outbound: message && file ? { ...message, file } : message,
    wakeupsCancel: [...cancelled.keys()],
    wakeupsAdd: [...adds.values()],
    watchesAdd,
    wakeupsRetime,
    locale,
    checkin,
    notes,
    corrections,
    tasks,
    trigger: causeOf(view),
    reachability: effects.reachability,
    ensureCheckin,
    admission: null,
    rejected,
  };
}

export type NoModelReason =
  | { readonly kind: "block" }
  | { readonly kind: "blocked_edit" }
  | { readonly kind: "ignored" }
  | { readonly kind: "stale_lifecycle" }
  | { readonly kind: "over_cap"; readonly scope: "byok" | "included" | "included_ceiling"; readonly capUsd: string; readonly alreadyToldToday: boolean; readonly catchUpBudget?: string | null }
  | { readonly kind: "no_access"; readonly text: string; readonly alreadyToldToday: boolean; readonly waitForConnection?: boolean }
  | { readonly kind: "lapsed"; readonly alreadyToldToday: boolean }
  | { readonly kind: "model_failed" }
  | { readonly kind: "too_long" }
  | { readonly kind: "poison" }
  | { readonly kind: "stopped" }
  | { readonly kind: "command"; readonly text: string; readonly note: string }
  | { readonly kind: "feedback"; readonly text: string }
  /** The model flagged a forget: only the fixed offer goes out, and nothing else the turn did is kept. */
  | { readonly kind: "forget_offer"; readonly webActionsBlocked?: boolean }
  | { readonly kind: "admission"; readonly commit: AdmissionCommit; readonly text: string | null; readonly consent: boolean };

export function bypassModel(view: TurnView): Extract<NoModelReason, { kind: "block" | "blocked_edit" | "stale_lifecycle" }> | null {
  const e = trigger(view);
  if (e.kind === "lifecycle") {
    if (e.at < view.statusAt) return { kind: "stale_lifecycle" };
    return e.change === "block" ? { kind: "block" } : null;
  }
  if (view.status === "blocked" && view.batch.items.every(({ event }) => event.kind === "message" && event.edited === true)) {
    return { kind: "blocked_edit" };
  }
  return null;
}

/** What the person must do before anyone answers, which a follow needs too: it is the first thing a new person sends. */
function accessNotice(view: TurnView, notice: string | null): TrackedText | null {
  const e = trigger(view);
  return e.kind === "lifecycle" && e.change === "follow" && notice !== null ? { text: notice } : textWithoutModel(view, notice);
}

function textWithoutModel(view: TurnView, notice: string | null): TrackedText | null {
  const e = trigger(view);
  if (e.kind === "message") return notice === null ? null : { text: notice };
  if (e.kind !== "wakeup" || e.origin !== "person") return null;
  const t = NOTICES[view.language];
  const late = isLate(e) ? `${t.lateFallback(human(e.dueAt, view.tz))}\n` : "";
  return interpolated(`${late}${t.reminder(e.note)}`, e.note);
}

/**
 * A turn the model doesn't answer. An accept the person tapped or typed still commits and is confirmed,
 * because the evidence is theirs, not the model's.
 */
export function planWithoutModel(view: TurnView, why: NoModelReason): TurnCommit {
  const t: Notices = NOTICES[view.language];
  const replyOutsideBeta = why.kind === "command" && !mayspend(view.admission);
  const keepInHistory = why.kind !== "feedback" && why.kind !== "ignored" && why.kind !== "blocked_edit" && mayspend(view.admission);
  const waitForAccess: TurnCommit["waitForAccess"] =
    why.kind === "no_access" && why.waitForConnection ? { kind: "connection" }
    : why.kind === "over_cap" && why.catchUpBudget != null ? { kind: "budget", budget: why.catchUpBudget }
    : undefined;
  const fx = keepInHistory && why.kind !== "forget_offer" && why.kind !== "stopped" ? taskEffects(view) : { commit: NO_TASKS, replies: [] };
  let outcome: TurnOutcome;
  let text: TrackedText | null = null;
  let note: string | null = null;
  switch (why.kind) {
    case "block":
    case "blocked_edit":
    case "ignored":
      outcome = "no_model";
      break;
    case "stale_lifecycle":
      outcome = "stale";
      break;
    case "over_cap": {
      outcome = "refused_budget";
      const notice = why.scope === "byok" ? t.ownCapReached(why.capUsd) : why.scope === "included" ? t.includedCapReached : t.monthlyLimit;
      text = accessNotice(view, why.alreadyToldToday ? null : notice);
      break;
    }
    case "no_access":
      outcome = "no_access";
      text = accessNotice(view, why.alreadyToldToday ? null : why.text);
      break;
    case "lapsed":
      outcome = "lapsed";
      text = accessNotice(view, why.alreadyToldToday ? null : t.lapsed);
      break;
    case "model_failed":
    case "poison":
      outcome = why.kind;
      text = textWithoutModel(view, t.failed);
      break;
    case "too_long":
      outcome = "too_long";
      text = textWithoutModel(view, t.tooLong);
      break;
    case "stopped":
      outcome = "stopped";
      break;
    case "command":
      outcome = "no_model";
      text = { text: why.text };
      note = why.note;
      break;
    case "feedback":
      outcome = "no_model";
      text = { text: why.text };
      break;
    case "forget_offer":
      outcome = "no_model";
      text = { text: FORGET_TEXT[view.language].offer };
      if (why.webActionsBlocked) text = joinTracked([text, { text: t.webActionsBlocked }]);
      break;
    case "admission":
      return planAdmissionTurn(view, why);
    default:
      return assertNever(why);
  }
  const confirmed = fx.replies.map((r) => acceptNotice(t, r));
  const joined = (lead: TrackedText | null) => {
    const result = joinTracked(lead === null ? confirmed : [lead, ...confirmed]);
    return result.text === "" ? null : result;
  };
  const removal = waitForAccess ? null : removalNotice(view, t);
  const said = joined(text !== null && removal ? joinTracked([text, removal]) : text);
  const turns = keepInHistory && !waitForAccess ? personTurns(view) : [];
  const kept = joined(note === null ? text : { text: note });
  if (keepInHistory && kept !== null) turns.push({ role: "note", ...kept, at: view.now, eventKey: view.batch.items[0].key });
  const out = outbound(said === null ? [] : [said], askedOf(intentOf(trigger(view)), purposeOf(view, fx.commit, null)), view, { link: null, choice: null, options: null });
  return {
    batchKeys: batchKeys(view),
    outcome,
    ...(waitForAccess ? { waitForAccess } : {}),
    turns,
    transient: false,
    outbound: out && replyOutsideBeta ? { ...out, replyOnly: true } : out,
    wakeupsCancel: [],
    wakeupsAdd: [],
    wakeupsRetime: [],
    locale: null,
    checkin: { kind: "unchanged" },
    notes: [],
    corrections: [],
    tasks: fx.commit,
    trigger: causeOf(view),
    ...lifecycleEffects(view),
    admission: null,
    rejected: [],
  };
}

function planAdmissionTurn(view: TurnView, why: Extract<NoModelReason, { kind: "admission" }>): TurnCommit {
  const out = outbound(why.text === null ? [] : [{ text: why.text }], { intent: "reply" }, view, { link: null, choice: why.consent ? "consent" : null, options: null });
  return {
    batchKeys: batchKeys(view),
    outcome: "not_admitted",
    turns: [],
    transient: false,
    outbound: out && { ...out, replyOnly: true },
    wakeupsCancel: [],
    wakeupsAdd: [],
    wakeupsRetime: [],
    locale: null,
    checkin: { kind: "unchanged" },
    notes: [],
    corrections: [],
    tasks: NO_TASKS,
    trigger: causeOf(view),
    reachability: lifecycleEffects(view).reachability,
    ensureCheckin: null,
    admission: why.commit,
    rejected: [],
  };
}

/**
 * What a turn's model call cost; its model_call rows were written when each attempt settled. `historyTrimmed`: some
 * turn not yet in the summary was left out of the prompt.
 */
export type TurnCall =
  | { readonly kind: "served"; readonly costMicro: MicroUsd; readonly historyTrimmed: boolean; readonly rejection: RejectedAnswer | null }
  | { readonly kind: "none" };

export function logsForTurn(input: {
  readonly agent: AgentKey;
  readonly commit: TurnCommit;
  readonly view: TurnView;
  readonly call: TurnCall;
  readonly startedAt: EpochMs;
  readonly now: EpochMs;
}): LogRow[] {
  const { agent, commit, view, call } = input;
  const first = view.batch.items[0];
  const turnId = first.catchUp ? `${agent}|${first.key}|catch-up:${input.startedAt}:${commit.outcome}` : `${agent}|${first.key}`;
  const rows: LogRow[] = [
    {
      stream: "turn",
      id: turnId,
      agent,
      eventKind: trigger(view).kind,
      batchSize: view.batch.items.length,
      outcome: commit.outcome,
      refusedForBudget: commit.outcome === "refused_budget",
      costMicro: call.kind === "served" ? call.costMicro : NO_COST,
      historyTrimmed: call.kind === "served" && call.historyTrimmed,
      attempts: Math.max(...view.batch.items.map((i) => i.attempts)),
      startedAt: input.startedAt,
      finishedAt: input.now,
    },
  ];
  rows.push(
    ...commit.rejected.map((r, i): LogRow => ({ stream: "rejection", id: `${turnId}|${i}`, agent, turnId, reason: r.reason, at: input.now })),
  );
  if (commit.reachability !== null) {
    rows.push({
      stream: "lifecycle",
      id: commit.batchKeys[0],
      agent,
      change: commit.reachability.status === "active" ? "follow" : "block",
      source: "channel",
      at: commit.reachability.at,
    });
  }
  return rows;
}
