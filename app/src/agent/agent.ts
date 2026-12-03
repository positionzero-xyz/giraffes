import { diagnostic, modelAnswerRejected, operatorAlertChatMigrated, type Diagnostic, type DrainPhase } from "../diagnostics";
import { DurableObject } from "cloudflare:workers";
import { draftKey, issueTicket, seal, type KeyFields } from "../access/key";
import { advanceOutsideWrite, prepareOutsideWrite, type NewOutsideApproval, type NewOutsideWrite, type OutsideProvider } from "../action/writes";
import {
  accessOf,
  devLane,
  DEV_URL_SCRIPTED,
  ModelAccess,
  type BoxAnswer,
  type BoxLane,
  type CallRecord,
  type IncludedConfig,
  type KeysConfig,
  type Served,
} from "../access/access";
import { NO_STANDING, planAllowsBox, planOf, trialEnd, type PaidPlan, type Plan, type Standing, type SubscriptionId } from "../billing/plan";
import { INVITE_FOR_MS, MANAGE_NOTE, planChanged, planChoices, planStatus, type Links } from "../billing/say";
import { d1Billing, type BillingStore } from "../billing/store";
import { offeredPlans, parseSubscription, stripeApi, type BillingEvent, type StripeApi, type StripeErasure } from "../billing/stripe";
import { boxClient, type BoxAgentRequest, type BoxBrowserObserver, type BoxAt, type BoxClient, type BoxReply } from "../box/client";
import { isRecord, TAKEOVER_JPEG_MAX, takeoverOperation, type TakeoverOperation } from "../../../box/src/takeover-wire.ts";
import { readBody } from "../body";
import { flyHost } from "../box/fly";
import { staticHost, type BoxHost, type BoxHostKind, type Fetch, type FlyBoxRetirement } from "../box/host";
import {
  afterEnsure,
  afterProbe,
  beginStep,
  BOX,
  boxMessage,
  goneMessage,
  needsEnsure,
  needsLink,
  newBox,
  onCommand,
  onConnected,
  onPlan,
  onRemove,
  onSignedOut,
  reclaimBackoff,
  type Box,
  type BoxSay,
  type BoxState,
  type EnsureStep,
  type Probe,
  type ProbeStep,
} from "../box/machine";
import { boxSessionOwner, boxToken, newBoxSetup, signinTicket, signinUrl, type BoxName, type BoxToken } from "../box/names";
import { CHANNEL_RETRY_MS, makeChannels, whileWorking, type ChannelRegistry } from "../channels/channel";
import { FILES, type FetchedFile, type TurnFile } from "../channels/files";
import { CHAT_COMMANDS, commandOf, commandText, type Command } from "./commands";
import { loadConfig, OWN_CAP_RANGE_USD, type BillingConfig, type BoxConfig, type Env, type OperatorChat } from "../config";
import {
  assertNever,
  buttonData,
  CHANNEL_LANGUAGE,
  choiceToken,
  eventKey,
  intentOf,
  mayspend,
  CONSENT_VERSION,
  newInviteCode,
  type Admission,
  type AgentEvent,
  type AgentEventKind,
  type AgentKey,
  type EpochMs,
  type EventKey,
  type ForgetEpoch,
  type Identity,
  type InboundEnvelope,
  type InviteCode,
  type Language,
  type MicroUsd,
  type OutboundMessage,
  type OutboxId,
  type PersonStatus,
  type TimeZone,
  type WakeupKey,
} from "../domain";
import { erasePersonLedger, prepareLedgerErasure } from "../ledger/erase";
import { clearRemoval, removalHash, removalKept } from "../ledger/removal";
import { d1Ledger, modelCallRow, type Ledger, type LogRow, type OnboardingRoute, type OnboardingStep, type UnaskedStatus } from "../ledger/ledger";
import { NOTICES, type KeyPageError } from "../notices";
import { scripted, scriptedConnect, type ScriptedModel, type ScriptStep } from "../model/scripted";
import { connect, type Connect } from "../model/client";
import { PROVIDERS } from "../model/providers";
import { routeFor, type CallPurpose } from "../model/routes";
import { CONNECTION_ANSWER_SYSTEM, connectionAnswerPrompt, connectionAnswerText, type ConnectionEvidence, type ConnectionRead } from "../connectors/read";
import { CONNECTED_CHECKINS, ConnectionChange, connectionChangeAllowed, ConnectionForm, Connections, connectionTicketSecrets, isLoopbackSetting, mailOffAccounts, mailOffLine, type Connection } from "../connectors/connections";
import { readMailAccount, replyTarget, sendMailAccount } from "../connectors/mail-account";
import { CalendarItem, onlyCalendar, readCalendarAccount, writeCalendarAccount } from "../connectors/calendar-account";
import { authorizationUrl, OAuthKind, OAuthProvider, oauthConfig, oauthMailAddress, oauthTicketSecrets, oauthToken, oauthVerifier } from "../connectors/oauth";
import { ProviderEventItem, providerSession, readProviderAccount, writeProviderAccount } from "../connectors/provider-account";
import { ConnectionEffectSchema, ConnectionWriteArgs, writePreview } from "../connectors/write";
import { estimate, fits } from "../policy/spend";
import { admitUnasked, OUTREACH, quietUntil, type UnaskedVerdict } from "../policy/outreach";
import { inLineReserve, type QuotaReading } from "../policy/quota";
import { checkinWakeup, fireAt, nextAlarm, planFiring, SCHEDULE, type PendingWakeup } from "../policy/schedule";
import { DEFAULT_TIME_ZONE, localDate, startOfLocalDay, utcMonth } from "../policy/time";
import { ADMISSION, consentIn, inviteIn, planAdmission, planOpenAdmission, planReconsent, STAFF, type AdmissionAnswer, type AdmissionMode, type AdmissionStep } from "./admission";
import { COMPACTION, compactionCommit, planCompaction, type CompactionTrigger } from "./compaction";
import { CorrectionOverflow } from "./correct";
import { attachmentToken, isImage, type StoredAttachment } from "./attachment";
import { EXPORT_LIFETIME_MS, EXPORT_LINK_REMOVED, exportTokenHash, newExportToken, type ExportFile } from "./export";
import { withoutSecrets } from "./inbound";
import { BROWSER_COOKIE, BROWSER_HEADERS, BrowserTakeover, browserOrigin, browserSecret, type BrowserCommand } from "./browser-takeover";
import { COMPACTION_SYSTEM, TURN_SYSTEM } from "./prompt";
import { productFacts } from "./product-facts";
import {
  ACCOUNT_COPY, ACCOUNT_RECEIPT_MS, ACCOUNT_RETRY_MS, ACCOUNT_WIPE_GRACE_MS, ACCOUNT_WIPE_RETRY_MAX_MS, CONSENT_CHALLENGE_MS, ERASE_CHALLENGE, ERASE_DIAGNOSTIC_MS, ERASE_JOB, START_CHALLENGE,
  digestChallenge, newAccountChallenge, type AccountChallenge, type EraseBilling, type EraseBox,
  type EraseBoxReference, type EraseBoxTarget, type Erasure, type StartChallenge,
} from "./account";
import { coveredByForget, forgetCommandOf, providerOrder, startConsentOrder, type Claim, type ProviderOrder } from "./forget";
import { backupsWithin, HOST_BACKUP_DAYS } from "./backups";
import type { Backups } from "./forget-text";
import { migrate } from "./schema";
import { readWatch, WATCH_COPY, watchFixtureAt, watchNetwork, type WatchNetwork } from "./page-watch";
import {
  AgentStore,
  type BillingAlertSettlement,
  globalTaskId,
  type AgentRow,
  type NoteMessage,
  type NoticeTrigger,
  type OutboxRow,
  type OutboxView,
  type TaskSnapshot,
} from "./store";
import {
  bypassModel,
  hasFiles,
  logsForTurn,
  memoryHeldAfter,
  planTurn,
  planWithoutModel,
  renderBoxTurn,
  renderUser,
  TURN,
  type Batch,
  type BoxSessionSeen,
  type BoxTurnPrompt,
  type TurnCall,
  type TurnCommit,
  type TurnOutput,
  type TurnRow,
  type TurnView,
} from "./turn";

const DRAIN_BUDGET_MS = 60_000;
const MAX_DELIVERY_ATTEMPTS = 5;
const DELIVERY_BATCH = 20;
const LOG_BATCH = 100;
const LOG_BATCHES_PER_DRAIN = 10;
const MODEL_RETRY_BASE_MS = 30_000;
const NO_COST = 0 as MicroUsd;
const BOX_STEPS_PER_DRAIN = 3;
const BOX_RETIREMENT = "box:retirement";
const FAILED_SETUP_MAX_WIPE_ATTEMPTS = 3;
const KEY_TICKET_MS = 15 * 60_000;
const KEY_LINK_NOTE = "<key link>";
const BILLING_ALERT_REFUSED_MS = 300_000;
const BILLING_ALERT_MAX_BACKOFF_MS = 3_600_000;
const BILLING_ALERT_UNAVAILABLE_MS = 86_400_000;

function withBoxFile(commit: TurnCommit, out: Pick<TurnOutput, "file" | "fileProblem" | "webOutcome">, language: Language): TurnCommit {
  if (!commit.outbound || out.webOutcome === "actions_blocked") return commit;
  if (out.file) return { ...commit, outbound: { ...commit.outbound, file: out.file } };
  if (out.fileProblem === "too_large") {
    return { ...commit, outbound: { ...commit.outbound, texts: [...commit.outbound.texts, NOTICES[language].fileTooLarge], spans: [...commit.outbound.spans, []] } };
  }
  return commit;
}

export type Clock = { now(): EpochMs };

export type BoxDeps = {
  readonly host: BoxHost;
  readonly client: BoxClient;
  readonly secret: string;
  readonly maxBoxes: number;
  /** The one person the shared static box serves; null serves everyone. */
  readonly onlyFor: AgentKey | null;
};

const boxServes = (deps: BoxDeps | null, agent: AgentKey): deps is BoxDeps => deps !== null && (deps.onlyFor === null || deps.onlyFor === agent);

export type AgentDeps = {
  readonly connect: Connect;
  readonly watchNetwork: WatchNetwork;
  readonly keys: KeysConfig;
  readonly removalSecret: string | null;
  readonly included: IncludedConfig;
  readonly ledger: Ledger;
  readonly channels: ChannelRegistry;
  readonly clock: Clock;
  readonly box: BoxDeps | null;
  readonly billing: BillingDeps;
  readonly operatorChat: OperatorChat | null;
  readonly admission: AdmissionMode;
  readonly firstContactConsent: boolean;
  readonly publicUrl: string | null;
  readonly privacyUrl: string;
  readonly readConnection?: ConnectionReader;
};

type ConnectionReader = (input: {
  readonly request: ConnectionRead;
  readonly identity: Identity;
  readonly tz: TimeZone;
  readonly signal: AbortSignal;
}) => Promise<ConnectionEvidence>;

export type BillingDeps = {
  readonly config: BillingConfig;
  readonly store: BillingStore;
  readonly stripe: (StripeApi & Partial<StripeErasure>) | null;
};

function onboardingRow(input: {
  readonly id: string;
  readonly agent: AgentKey;
  readonly route: OnboardingRoute;
  readonly step: OnboardingStep;
  readonly language: Language;
  readonly outcome: string;
  readonly at: EpochMs;
}): LogRow {
  return { stream: "onboarding", ...input };
}

export type ConnectResult = { readonly ok: true; readonly provider: string; readonly model: string } | { readonly ok: false; readonly error: KeyPageError };

type CatchUpAccess = { readonly plan: Plan; readonly budget: string };

export type AccessView = {
  readonly lanes: readonly ("box" | "key" | "included")[];
  readonly key: {
    readonly provider: string;
    readonly model: string;
    readonly hint: string;
    readonly mode: "strict" | "loose";
    readonly sealedBytes: number;
    readonly capMicro: MicroUsd;
    readonly backup: boolean;
    readonly health: string;
  } | null;
  readonly spentMicro: { readonly byok: MicroUsd; readonly included: MicroUsd };
};

type ActiveBrowser = {
  readonly session: BrowserTakeover;
  readonly live: () => boolean;
  readonly send: (op: TakeoverOperation) => Promise<Response>;
};

type RunningTurn = {
  batch: Batch;
  view: TurnView | null;
  readonly abort: AbortController;
  stopped: boolean;
};

/**
 * /stop stops only the person's own messages, reactions and /compact. A reminder, check-in, tap or other command runs to
 * the end: stopping it would drop what it owes them, or leave an account change half done with no word of it.
 */
function stoppable(batch: Batch): boolean {
  return batch.items.every(({ event }) => {
    if (event.kind === "reaction") return true;
    if (event.kind !== "message") return false;
    const command = commandOf(event);
    return command === null || command.kind === "compact";
  });
}

export type AgentSnapshot = {
  readonly agent: { readonly key: AgentKey; readonly status: PersonStatus; readonly tz: TimeZone; readonly language: Language } | null;
  readonly turns: readonly TurnRow[];
  readonly outbox: readonly OutboxView[];
  readonly pendingWakeups: readonly PendingWakeup[];
  readonly pendingWatches: readonly { readonly key: WakeupKey }[];
  /** Newest first. */
  readonly memoryNotes: readonly string[];
  readonly unaskedSentToday: number;
  readonly spendThisMonthMicro: MicroUsd;
  readonly box: { readonly host: BoxHostKind; readonly state: BoxState } | null;
  readonly plan: Plan;
  readonly tasks: readonly TaskSnapshot[];
  readonly admission: Admission;
  readonly access: AccessView;
  readonly accountNotice?: { readonly texts: readonly string[]; readonly button?: OutboundMessage["button"] };
  readonly browserNotice?: { readonly text: string; readonly url?: string };
};

export class Agent extends DurableObject<Env> {
  readonly #store: AgentStore;
  readonly #connections: Connections;
  #deps: AgentDeps;
  // A DO interleaves requests during `await fetch`. The guard is in memory on purpose: there is one live
  // instance per DO, and if it dies the drain dies with it, so the guard never outlives the work it protects.
  #drain: Promise<void> | null = null;
  // Each event re-reads the subscription from Stripe; handling them one at a time keeps a slower, older read
  // from landing after a newer one. Like #drain, it lives and dies with this instance.
  #billing: Promise<unknown> = Promise.resolve();
  #billingAlertSettlement: BillingAlertSettlement | null = null;
  #billingAlertStorageRetryAt = 0;
  #eraseRun: Promise<void> | null = null;
  #accountVersion = 0;
  readonly #accountRpcWork = new Set<Promise<unknown>>();
  /** In memory on purpose: losing it on a restart costs one more try of a box that may still be wedged. */
  #skipBoxUntil = 0;
  /** The turn this live object is working on; a restart drops it with the drain, and recovery requeues it. */
  #runningTurn: RunningTurn | null = null;
  readonly #instance = crypto.randomUUID();
  readonly #devDeliveryTexts = new Map<OutboxId, { readonly text?: string; readonly attachment?: "image" | "document"; readonly expiresAt: EpochMs | null }>();
  #devModel: ScriptedModel | null = null;
  #browser: ActiveBrowser | null = null;
  #devBrowserNotice: AgentSnapshot["browserNotice"];
  #devAccountNotice: Pick<OutboundMessage, "texts" | "button"> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#store = new AgentStore(ctx.storage);
    this.#connections = new Connections(ctx.storage);
    this.#deps = defaultDeps(env);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage);
      const billingAlertAt = this.#billingAlertAt();
      if (billingAlertAt !== null) await this.#armNoLaterThan(billingAlertAt);
    });
  }

  /**
   * "stale": a privacy rule covers this event, so nothing of it was stored. "unavailable": nothing was stored because a
   * new chat account's removal record could not be checked, and the channel should deliver the event again.
   */
  async enqueue(given: InboundEnvelope): Promise<"queued" | "duplicate" | "stale" | "unavailable"> {
    const now = this.#deps.clock.now();
    if (!this.#erasure() && this.#store.agent() === null) {
      const secret = this.#deps.removalSecret;
      const kept = secret === null ? null : await removalKept(this.env.LEDGER, await removalHash(secret, given.agent), now).catch(() => null);
      if (kept === null) {
        diagnostic(secret === null ? "removal_secret_missing" : "removal_check_failed");
        return "unavailable";
      }
      if (kept) {
        await this.#tellRemoved(given, now);
        return "stale";
      }
    }
    if (given.event.kind === "choice" && given.event.choice.kind === "obsolete_consent") return "stale";
    const control = await this.#accountControl(given, now);
    if (control === "handled") return "stale";
    if (this.#erasure()) return "stale";
    const e = given.event;
    const starting = typeof control === "object";
    if (starting && this.ctx.storage.kv.get<StartChallenge>(START_CHALLENGE)?.digest !== control.digest) return "stale";
    const envelope = starting
      ? { ...given, initialLanguage: control.language, event: { kind: "choice", choice: { kind: "consent", version: CONSENT_VERSION, invite: control.invite }, at: now, epoch: control.epoch, reply: e.reply } as const }
      : withoutSecrets(given);
    const first = {
      tz: DEFAULT_TIME_ZONE,
      language: envelope.initialLanguage ?? CHANNEL_LANGUAGE[envelope.identity.channel],
      checkinLocal: SCHEDULE.defaultCheckinLocal,
      checkin: checkinWakeup(now, DEFAULT_TIME_ZONE, SCHEDULE.defaultCheckinLocal),
      trialEndsAt: this.#deps.billing.config.on ? trialEnd(now, this.#deps.billing.config.rules) : null,
      admit: envelope.identity.channel === "dev" && !this.#deps.firstContactConsent ? STAFF : null,
      startBoundary: starting ? startConsentOrder(given, now) : undefined,
    };
    const m = envelope.event;
    const before = this.#store.admission();
    const outdated = this.#consentOutdated(before, envelope.identity.channel);
    const awaitingConsent = outdated || (this.#deps.admission === "open" && !first.admit && before.state !== "removed" && !mayspend(before));
    const input = commandText(m);
    const privacy = input !== null && (!awaitingConsent || this.#store.agent()) ? forgetCommandOf(input) : null;
    const safe = m.kind === "message" && (privacy || awaitingConsent)
      ? { ...envelope, event: { ...m, text: privacy ? "/forget" : "", quote: undefined, media: undefined, unreadable: undefined } }
      : outdated && m.kind === "lifecycle" && m.code ? { ...envelope, event: { ...m, code: undefined } } : envelope;
    const command = commandOf(safe.event);
    if (command?.kind === "connection_change" && connectionChangeAllowed(this.env.CONNECTED_ACCOUNTS === "1", command.change) && !awaitingConsent &&
      this.#store.agent()?.key === given.agent && !coveredByForget(given, this.#store.forget())) {
      const updated = this.#connections.update(command.id, command.change);
      const thai = this.#store.agent()?.language === "th";
      const text = !updated ? (thai ? "ไม่พบการเชื่อมต่อนี้ค่ะ" : "That connection is unavailable.")
        : command.change === "revoke" ? (thai ? "ยกเลิกการเชื่อมต่อแล้วค่ะ" : "Account disconnected.")
        : command.change === "pause" ? (thai ? "พักการเชื่อมต่อแล้วค่ะ" : "Account paused.")
        : (thai ? "เปิดการเชื่อมต่ออีกครั้งแล้วค่ะ" : "Account resumed.");
      await this.#deliverAccountNotice({
        id: crypto.randomUUID() as OutboxId, to: given.identity, texts: [text], intent: "reply",
        reply: given.event.reply, replyOnly: given.identity.channel === "line",
      }, now);
      return "stale";
    }
    const stored = this.#store.enqueue(safe, first, now, privacy);
    if (stored !== "inserted") return stored;
    if (commandOf(m)?.kind === "stop") {
      const work = this.#stopCommand(envelope.key).catch(() => diagnostic("stop_failed"));
      this.ctx.waitUntil(work);
    }
    if (privacy?.kind === "start" || privacy?.kind === "all") this.#devDeliveryTexts.clear();
    await this.#armNoLaterThan(now);
    this.ctx.waitUntil(this.alarm());
    return "queued";
  }

  /** A control reply outside the ordinary queue: the command itself still commits through the usual turn record. */
  async #stopCommand(key: EventKey): Promise<void> {
    const item = this.#store.claimEvent(key);
    if (!item) return;
    const stopped = this.#stopRunningTurn() || (this.#runningTurn === null && this.#stopUnstartedPlainMessages());
    const a = this.#agent();
    const batch: Batch = { items: [item] };
    const view = this.#view(batch, a);
    const text = stopped ? NOTICES[view.language].stopped : NOTICES[view.language].nothingRunning;
    this.#commit(planWithoutModel(view, { kind: "command", text, note: text }), view, a.key, { kind: "none" });
    await this.#deliverReady();
  }

  /** Finalise the in-flight batch before aborting it, so its late answer is dropped rather than retried. */
  #stopRunningTurn(): boolean {
    const running = this.#runningTurn;
    if (!running || running.stopped || !stoppable(running.batch)) return false;
    running.stopped = true;
    const a = this.#agent();
    const view = running.view ?? this.#view(running.batch, a);
    this.#commit(planWithoutModel(view, { kind: "stopped" }), view, a.key, { kind: "none" });
    running.abort.abort();
    return true;
  }

  #stopUnstartedPlainMessages(): boolean {
    const batch = this.#store.claimUnstartedPlainMessages();
    if (!batch) return false;
    const a = this.#agent();
    const view = this.#view(batch, a);
    this.#commit(planWithoutModel(view, { kind: "stopped" }), view, a.key, { kind: "none" });
    return true;
  }

  billingEvent(e: BillingEvent): Promise<"applied" | "duplicate" | "ignored" | "failed"> {
    const run = this.#runBilling(() => this.#billingEvent(e)).catch(() => {
      diagnostic("stripe_event_failed");
      return "failed" as const;
    });
    this.#billing = run;
    return run;
  }

  #runBilling<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#billing.then(work);
    this.#billing = run.catch(() => undefined);
    return run;
  }

  async #billingEvent(e: BillingEvent): Promise<"applied" | "duplicate" | "ignored"> {
    if (this.#erasure()) return "ignored";
    if (this.#store.billingEventSeen(e.id)) return "duplicate";
    if (this.#deps.firstContactConsent) {
      if (!this.#store.agent()) return "ignored";
      const checkout = e.checkout && this.#store.openCheckouts().some(({ id }) => id === e.checkout);
      if (!checkout) {
        const known = await this.env.LEDGER.prepare(
          "SELECT 1 FROM billing_subscription WHERE id = ? AND owner_key = ?",
        ).bind(e.subscription, e.owner).first();
        if (!known || this.#erasure()) return "ignored";
      }
    }
    const { config, store, stripe } = this.#deps.billing;
    if (!config.on || !stripe) throw new Error("a Stripe event reached a DO with billing off");
    const fetched = await stripe.subscription(e.subscription);
    if (this.#erasure()) return "ignored";
    if (!fetched.ok) throw new Error("subscription read failed");
    const read = parseSubscription(fetched.value, config.rules);
    if (read.kind === "invalid") throw new Error("subscription unreadable");
    if (read.kind === "not_ours" || read.subscription.owner !== e.owner) {
      diagnostic("stripe_event_ignored");
      this.#store.billingEventDone(e.id, this.#deps.clock.now());
      return "ignored";
    }
    const sub = read.subscription;
    await store.applySubscription(sub, this.#deps.clock.now());
    if (this.#erasure()) return "ignored";
    if (e.checkout) this.#store.checkoutClosed(e.checkout);
    if (!(await this.refreshPlan(sub.owner))) throw new Error("owner refresh failed");
    for (const member of await store.members(sub.id)) {
      if (this.#erasure()) return "ignored";
      if (!(await this.env.AGENT.get(this.env.AGENT.idFromName(member)).refreshPlan(member))) throw new Error("member refresh failed");
    }
    if (this.#erasure()) return "ignored";
    await this.#flagDuplicate(sub.owner);
    if (this.#erasure()) return "ignored";
    this.#store.billingEventDone(e.id, this.#deps.clock.now());
    return "applied";
  }

  async #flagDuplicate(owner: AgentKey): Promise<void> {
    const { store } = this.#deps.billing;
    const now = this.#deps.clock.now();
    const owned = await store.owned(owner, now);
    if (this.#erasure() || owned.length < 2) return;
    const ids = owned.join(" ");
    diagnostic("stripe_duplicate_subscription");
    await store.recordDuplicate(owner, owned, now);
    await this.#armNoLaterThan(now);
    if (this.#erasure()) return;
    this.#store.queueBillingAlert(ids, now);
    await this.#deliverBillingAlert();
    this.ctx.waitUntil(this.alarm());
  }

  async #deliverBillingAlert(): Promise<void> {
    const { clock, operatorChat } = this.#deps;
    if (operatorChat === null || this.#store.held() || clock.now() < this.#billingAlertStorageRetryAt) return;
    try {
      this.#billingAlertSettlement ??= await this.#attemptBillingAlert(operatorChat);
      if (this.#billingAlertSettlement === null) return;
      this.#store.finishBillingAlertAttempt(this.#billingAlertSettlement, clock.now());
      this.#billingAlertSettlement = null;
    } catch {
      this.#billingAlertStorageRetryAt = clock.now() + CHANNEL_RETRY_MS;
      diagnostic("drain_billing_alert_failed");
    }
  }

  async #attemptBillingAlert(to: OperatorChat): Promise<BillingAlertSettlement | null> {
    const { billing, channels, clock } = this.#deps;
    const now = clock.now();
    const route = `${to.channel}:${to.channelUserId}`;
    const alert = this.#store.nextBillingAlert(route, now);
    if (alert === null || alert.ready_at > now) return null;
    const person = this.#store.agent();
    const notices = person ? NOTICES[person.language] : null;
    const backoffMs = Math.min(BILLING_ALERT_MAX_BACKOFF_MS, CHANNEL_RETRY_MS * 2 ** alert.attempts);
    this.#store.startBillingAlertAttempt(alert.subscription_ids, (now + backoffMs) as EpochMs, route);
    const destination = alert.telegram_redirect === null ? to : { ...to, channelUserId: alert.telegram_redirect };
    const migrationNote = alert.telegram_redirect === null ? "" : `\nTelegram moved this group. Update OPERATOR_CHAT to telegram:${alert.telegram_redirect}.`;
    const ownerKey = person?.key ?? this.ctx.id.name;
    const detectedAt = ownerKey === undefined ? null : await billing.store.duplicateDetectedAt(ownerKey, alert.subscription_ids).catch(() => {
      diagnostic("operator_alert_date_lookup_failed");
      return null;
    });
    const detectedDate = new Date(typeof detectedAt === "number" ? detectedAt : NaN);
    const dateLine = Number.isNaN(detectedDate.getTime()) ? "Detection date unavailable." : `Detected at: ${detectedDate.toISOString()}`;
    const message = {
      id: alert.delivery_id,
      to: destination,
      texts: [`Duplicate paid plans\n${dateLine}\nSubscriptions: ${alert.subscription_ids}\nReview the subscriptions and any extra charges.${migrationNote}`],
      intent: "requested",
    } as const;
    const channel = channels[to.channel];
    const result = await (channel.deliverOperatorAlert?.(message, now) ?? channel.deliver(message, now))
      .catch(() => ({ kind: "in_doubt", afterMs: CHANNEL_RETRY_MS } as const));
    const settlement = { subscriptionIds: alert.subscription_ids };
    if (result.kind === "sent") return { ...settlement, kind: "sent", text: notices?.duplicateAlerted };
    if (result.kind === "fenced") {
      return { ...settlement, kind: "retry", delayMs: backoffMs, text: undefined };
    }
    if (result.kind === "chat_migrated" && alert.telegram_redirect === null && result.chatId !== to.channelUserId) {
      operatorAlertChatMigrated(to.channelUserId, result.chatId);
      return { ...settlement, kind: "migrated", chatId: result.chatId, text: undefined };
    }
    if (result.kind === "recipient_gone" || result.kind === "chat_unavailable" || result.kind === "chat_migrated") {
      diagnostic("operator_alert_destination_unavailable");
      return { ...settlement, kind: "unavailable", delayMs: BILLING_ALERT_UNAVAILABLE_MS,
        text: alert.notified < 2 ? notices?.duplicateAlertDelayed : undefined };
    }

    const outcome = result.kind === "failed" ? "refused" : result.kind;
    diagnostic(outcome === "in_doubt" ? "operator_alert_unconfirmed" : "operator_alert_failed");
    const waitMs = Math.max(backoffMs, "afterMs" in result ? result.afterMs : BILLING_ALERT_REFUSED_MS);
    return {
      ...settlement,
      kind: "retry",
      delayMs: waitMs,
      text: alert.notified === 0 ? notices?.duplicateRetrying(outcome, Math.ceil(waitMs / 1000)) : undefined,
    };
  }

  #billingAlertAt(): EpochMs | null {
    const { clock, operatorChat } = this.#deps;
    if (operatorChat === null || this.#store.held()) return null;
    if (this.#billingAlertSettlement !== null) return this.#billingAlertStorageRetryAt as EpochMs;
    const next = this.#store.nextBillingAlert(`${operatorChat.channel}:${operatorChat.channelUserId}`, clock.now());
    return next && Math.max(next.ready_at, this.#billingAlertStorageRetryAt) as EpochMs;
  }

  async refreshPlan(agent: AgentKey): Promise<boolean> {
    if (this.#erasure()) return true;
    const version = this.#accountVersion;
    try {
      const { config, store } = this.#deps.billing;
      const now = this.#deps.clock.now();
      const standing = await store.standing(agent, now);
      if (version !== this.#accountVersion) return true;
      const before = this.#plan(now);
      const after = planOf({ trialEndsAt: this.#store.plan()?.trialEndsAt ?? null, ...standing }, now, config.on, config.rules);
      const a = this.#store.agent();
      const text = config.on && a ? planChanged(before, after, now, a.language) : null;
      const message = text ? { key: eventKey.billing("plan"), message: { texts: [text] as const, note: text } } : null;
      this.#store.applyStanding(standing, message, now, "background");
      if (message) {
        await this.#armNoLaterThan(now);
        this.ctx.waitUntil(this.alarm());
      }
      return true;
    } catch {
      diagnostic("stripe_refresh_failed");
      return false;
    }
  }

  #plan(now: EpochMs): Plan {
    const { config } = this.#deps.billing;
    return planOf(this.#store.plan(), now, config.on, config.rules);
  }

  #erasure(): Erasure | undefined {
    return this.ctx.storage.kv.get<Erasure>(ERASE_JOB);
  }

  async #accountControl(envelope: InboundEnvelope, now: EpochMs): Promise<"continue" | "handled" | {
    readonly invite?: InviteCode;
    readonly language: Language;
    readonly epoch: ForgetEpoch;
    readonly digest: string;
  }> {
    const { event, identity } = envelope;
    const remove = commandText(event)?.trim().toLowerCase() === CHAT_COMMANDS.erase;
    const erasing = this.#erasure();
    if (erasing) {
      if (remove) await this.#deliverAccountNotice({
        id: crypto.randomUUID() as OutboxId, to: identity, texts: [ACCOUNT_COPY[erasing.language].pending],
        intent: "reply", reply: event.reply, replyOnly: identity.channel === "line",
      }, now);
      return "handled";
    }
    const current = this.#store.agent();
    const language = current?.language ?? envelope.initialLanguage ?? CHANNEL_LANGUAGE[identity.channel];
    const copy = ACCOUNT_COPY[language];
    const state = this.#store.forget();
    const choice = event.kind === "choice" ? event.choice : null;
    const firstContact = this.#deps.firstContactConsent && !current;

    if (choice?.kind === "start" || choice?.kind === "erase") {
      const key = choice.kind === "erase" ? ERASE_CHALLENGE : START_CHALLENGE;
      const digest = await digestChallenge(choice.challenge);
      const challenge = this.ctx.storage.kv.get<StartChallenge>(key);
      if (this.#erasure() || !challenge || challenge.digest !== digest || challenge.expiresAt <= now ||
          challenge.epoch !== this.#store.forget().epoch || coveredByForget(envelope, this.#store.forget())) return "handled";
      if (choice.kind === "start") {
        return firstContact && this.#store.agent() === null
          ? { invite: challenge.invite, language: challenge.language ?? language, epoch: state.epoch, digest }
          : "handled";
      }
      this.ctx.storage.kv.delete(key);
      const trigger = providerOrder(envelope) ?? { at: now, seq: null };
      this.ctx.storage.transactionSync(() => {
        const { epoch } = this.#store.beginForget(trigger, now);
        const job: Erasure = {
          kind: "starting", id: crypto.randomUUID() as OutboxId, person: envelope.agent, to: identity,
          language, epoch, reply: event.reply,
        };
        this.ctx.storage.kv.delete(START_CHALLENGE);
        this.ctx.storage.kv.put(ERASE_JOB, job);
      });
      this.#devDeliveryTexts.clear();
      this.#accountVersion++;
      await this.ctx.storage.setAlarm(now);
      this.ctx.waitUntil(this.alarm());
      return "handled";
    }

    if (!remove && !firstContact) return "continue";
    if (event.kind === "choice" || (event.kind === "lifecycle" && event.change === "block") || coveredByForget(envelope, state)) return "handled";
    const order = providerOrder(envelope);
    if (order && now - order.at > ACCOUNT_RECEIPT_MS) return "handled";
    const t = NOTICES[language];
    const invite = !remove && this.#deps.admission === "beta" ? inviteIn(event) : null;
    if (!remove && this.#deps.admission === "beta" && !invite) {
      const text = commandOf(event)?.kind === "claude_remove" ? boxMessage("removed", language, null).text : t.waitlist.no_code;
      await this.#deliverAccountNotice({
        id: crypto.randomUUID() as OutboxId, to: identity, texts: [text],
        intent: "reply", reply: event.reply, replyOnly: identity.channel === "line",
      }, now);
      return "handled";
    }
    const { raw, record } = await newAccountChallenge(state.epoch, now, remove ? undefined : CONSENT_CHALLENGE_MS);
    if (this.#erasure() || state.epoch !== this.#store.forget().epoch || (!remove && this.#store.agent())) return "handled";
    const action = remove ? "erase" : "start";
    this.ctx.storage.kv.put(remove ? ERASE_CHALLENGE : START_CHALLENGE, remove ? record : { ...record, language, invite: invite ?? undefined });
    await this.#armNoLaterThan(record.expiresAt);
    if (this.#erasure() || state.epoch !== this.#store.forget().epoch) return "handled";
    await this.#deliverAccountNotice({
      id: crypto.randomUUID() as OutboxId,
      to: identity,
      texts: [remove ? copy.confirm : t.privacy(this.#deps.privacyUrl)],
      intent: "reply",
      reply: event.reply,
      replyOnly: identity.channel === "line" && !mayspend(this.#store.admission()),
      button: {
        data: buttonData(choiceToken({ kind: action, challenge: raw }), state.epoch),
        label: remove ? copy.confirmButton : t.consentButton,
      },
    }, now);
    return "handled";
  }

  /** Someone the operator removed erased their account and wrote again: they get the fixed reply, and nothing is stored. */
  async #tellRemoved({ event, identity, initialLanguage }: InboundEnvelope, now: EpochMs): Promise<void> {
    if (event.kind === "lifecycle" && event.change === "block") return;
    await this.#deliverAccountNotice({
      id: crypto.randomUUID() as OutboxId, to: identity, texts: [NOTICES[initialLanguage ?? CHANNEL_LANGUAGE[identity.channel]].removed],
      intent: "reply", reply: event.reply, replyOnly: identity.channel === "line",
    }, now);
  }

  async #runErasure(started: Erasure): Promise<void> {
    try {
      if (started.kind === "receipt") return await this.#sendErasureReceipt(started);
      await this.#drain;
      await this.#billing;
      await Promise.allSettled(this.#accountRpcWork);
      let current = this.#erasure();
      if (current?.kind === "starting") {
        const stored = this.#store.box();
        const box = stored && { name: stored.name, host: stored.host, url: stored.url, setup: stored.setup, incarnation: this.#store.boxVolume() };
        let kept: { keptRemoval?: string } = {};
        if (this.#store.admission().state === "removed") {
          if (this.#deps.removalSecret === null) {
            diagnostic("removal_secret_missing");
            return await this.#retryErasure();
          }
          kept = { keptRemoval: await removalHash(this.#deps.removalSecret, current.person) };
        }
        current = {
          ...current, ...kept, kind: "preparing", box, checkouts: this.#store.checkoutIds(),
          startedAt: this.#deps.clock.now(), diagnosedAt: this.#deps.clock.now(),
        };
        this.#store.clearForErasure(current);
        this.#billingAlertSettlement = null;
        this.#billingAlertStorageRetryAt = 0;
        this.#devDeliveryTexts.clear();
        this.#devModel = null;
      }
      if (current?.kind === "preparing") {
        const { box: stored, checkouts, ...identity } = current;
        const registered = await this.env.LEDGER.prepare("SELECT name, host, deleted_at FROM boxes WHERE agent_key = ?")
          .bind(identity.person).first<{ name: BoxName; host: EraseBoxReference["host"]; deleted_at: EpochMs | null }>();
        const boxLedgerKey = registered?.deleted_at === null ? `erasure:${crypto.randomUUID()}` : null;
        const box = this.ctx.storage.kv.get<EraseBox>(BOX_RETIREMENT) ?? this.#accountBoxTarget(identity.person, stored, registered);
        const { invitees, members, subscriptions } = await prepareLedgerErasure(this.env.LEDGER, identity.person);
        current = {
          ...identity, kind: "cleaning", box, boxLedgerKey,
          ledger: { kind: "sweep", invitees, members },
          billing: { kind: "pending", checkouts, subscriptions, endedSubscription: false, stripeRetained: false },
        };
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.kv.put(ERASE_JOB, current);
          this.ctx.storage.kv.delete(BOX_RETIREMENT);
        });
      }
      if (current?.kind !== "cleaning") return;
      if (current.ledger.kind === "sweep") {
        const kept = current.keptRemoval === undefined ? null : { hash: current.keptRemoval, at: this.#deps.clock.now() };
        await erasePersonLedger(this.env.LEDGER, current.person, current.boxLedgerKey, kept);
        current = { ...current, ledger: { ...current.ledger, kind: "detach" } };
        this.ctx.storage.kv.put(ERASE_JOB, current);
      }
      if (current.ledger.kind === "detach") {
        for (const invitee of current.ledger.invitees) {
          await this.env.AGENT.get(this.env.AGENT.idFromName(invitee)).eraseInviterReference(current.person);
        }
        for (const member of current.ledger.members) {
          await this.env.AGENT.get(this.env.AGENT.idFromName(member)).refreshPlan(member).catch(() => undefined);
        }
        current = { ...current, ledger: { kind: "done" } };
        this.ctx.storage.kv.put(ERASE_JOB, current);
      }
      while (current.billing.kind === "pending") {
        const billing: EraseBilling | null = await this.#eraseBillingStep(current.person, current.billing).catch(() => null);
        if (billing === null) {
          current = this.#noteEraseHold(current, "erase_billing_hold");
          this.ctx.storage.kv.put(ERASE_JOB, current);
          break;
        }
        current = { ...current, billing };
        this.ctx.storage.kv.put(ERASE_JOB, current);
      }
      while ("box" in current.box) {
        const now = this.#deps.clock.now();
        if (current.boxRetry?.waitingFor !== undefined && now < current.boxRetry.nextAt) {
          const delay = current.boxRetry.nextAt - now;
          return await this.#retryErasure(current.billing.kind === "pending" ? Math.min(delay, ACCOUNT_RETRY_MS) : delay);
        }
        const box = await this.#retireBoxStep({ ...current, eraseAccount: true });
        const awaitingRemovalConfirmation = box.kind === current.box.kind &&
          (box.kind === "remove-volume" || box.kind === "remove-app");
        if (box.kind === "relocate" || box === current.box || awaitingRemovalConfirmation) {
          return await this.#holdEraseBox({ ...current, box });
        }
        current = { ...current, box };
        this.ctx.storage.kv.put(ERASE_JOB, current);
      }
      const { box, boxLedgerKey, billing, id, person, to, language, epoch, reply, keptRemoval } = current;
      if (billing.kind === "pending") {
        current = this.#noteEraseHold(current, "erase_billing_hold");
        this.ctx.storage.kv.put(ERASE_JOB, current);
        await this.#retryErasure();
        return;
      }
      if (boxLedgerKey !== null) {
        await this.env.LEDGER.prepare("DELETE FROM boxes WHERE agent_key = ?").bind(boxLedgerKey).run();
      }
      const receipt: Erasure = {
        kind: "receipt", id, person, to, language, epoch, reply, ...(keptRemoval === undefined ? {} : { keptRemoval }),
        expiresAt: (this.#deps.clock.now() + ACCOUNT_RECEIPT_MS) as EpochMs,
        attempted: false, endedSubscription: billing.endedSubscription, stripeRetained: billing.stripeRetained,
        box: box.kind === "none" ? null : box,
      };
      this.ctx.storage.kv.put(ERASE_JOB, receipt);
      await this.#sendErasureReceipt(receipt);
    } catch {
      const held = this.#erasure();
      if (held?.kind === "cleaning") this.ctx.storage.kv.put(ERASE_JOB, this.#noteEraseHold(held, "erase_failed"));
      await this.#retryErasure();
    }
  }

  async #holdEraseBox(job: Extract<Erasure, { kind: "cleaning" }>): Promise<void> {
    const { box } = job;
    const now = this.#deps.clock.now();
    const wipeDeadline = "wipeFailedAt" in box && box.wipeFailedAt !== undefined
      ? box.wipeFailedAt + ACCOUNT_WIPE_GRACE_MS : null;
    // An app with no disk left backs off too, so a failing app delete is not retried every minute.
    const removing = (box.kind === "remove-volume" || box.kind === "remove-app" ||
      (box.kind === "relocate" && box.resume !== "wipe-fly")) && box.target != null;
    let delay = box.kind === "unverified" && job.billing.kind === "done" ? ACCOUNT_RECEIPT_MS : ACCOUNT_RETRY_MS;
    const wipingStaticBox = box.kind === "wipe-static";
    if (wipingStaticBox || wipeDeadline !== null || removing) {
      const graceLeft = wipeDeadline === null ? 0 : wipeDeadline - now;
      const waitingFor = wipingStaticBox || graceLeft > 0 ? "box-wipe" : "disk-delete";
      const attempts = job.boxRetry?.waitingFor === waitingFor ? job.boxRetry.attempts : 0;
      delay = reclaimBackoff(attempts);
      if (graceLeft > 0) delay = Math.min(delay, ACCOUNT_WIPE_RETRY_MAX_MS, graceLeft);
      job = { ...job, boxRetry: { waitingFor, attempts: attempts + 1, nextAt: (now + delay) as EpochMs } };
      if (job.billing.kind === "pending") delay = Math.min(delay, ACCOUNT_RETRY_MS);
    }
    await this.#retryErasure(delay, this.#noteEraseHold(job, this.#eraseBoxHoldCode(job)));
  }

  /** At most one operator diagnostic a day per stuck erasure; the value is its age in hours. */
  #noteEraseHold(job: Extract<Erasure, { kind: "cleaning" }>, code: Diagnostic): Extract<Erasure, { kind: "cleaning" }> {
    const now = this.#deps.clock.now();
    // A job persisted before timestamps existed is at least one interval old; report that lower bound.
    const startedAt = job.startedAt ?? ((now - ERASE_DIAGNOSTIC_MS) as EpochMs);
    const last = job.diagnosedAt ?? startedAt;
    if (now - last < ERASE_DIAGNOSTIC_MS) return job;
    diagnostic(code, Math.floor((now - startedAt) / (60 * 60_000)));
    return { ...job, startedAt, diagnosedAt: now };
  }

  #eraseBoxHoldCode(job: Extract<Erasure, { kind: "cleaning" }>): Diagnostic {
    const step = job.box;
    const deps = this.#deps.box;
    if (!("box" in step)) return "erase_box_hold";
    if (!deps || !boxServes(deps, job.person)) return "erase_box_unverified";
    if (deps.host.kind !== step.box.host) return "erase_box_host_mismatch";
    return step.kind === "unverified" ? "erase_box_unverified" : "erase_box_hold";
  }

  async eraseInviterReference(inviter: AgentKey): Promise<void> {
    await this.#drain;
    this.#store.detachInviter(inviter);
  }

  async #eraseBillingStep(person: AgentKey, billing: Extract<EraseBilling, { kind: "pending" }>): Promise<EraseBilling | null> {
    const [checkout, ...checkouts] = billing.checkouts;
    const [subscription, ...subscriptions] = billing.subscriptions;
    const stripe = this.#deps.billing.stripe;
    if (checkout) {
      const closed = await stripe?.closeCheckout?.(checkout, person);
      if (!closed?.ok) return null;
      return {
        ...billing, checkouts, stripeRetained: billing.stripeRetained || closed.value.retained,
        subscriptions: closed.value.subscription && !billing.subscriptions.includes(closed.value.subscription)
          ? [...billing.subscriptions, closed.value.subscription] : billing.subscriptions,
      };
    }
    if (subscription) {
      const closed = await stripe?.closeSubscription?.(subscription, person);
      return closed?.ok
        ? { ...billing, subscriptions, endedSubscription: true, stripeRetained: billing.stripeRetained || closed.value.retained }
        : null;
    }
    return { kind: "done", endedSubscription: billing.endedSubscription, stripeRetained: billing.stripeRetained };
  }

  #resolveAccountBox(person: AgentKey, box: EraseBoxReference): EraseBox {
    const deps = this.#deps.box;
    if (!boxServes(deps, person) || box.host !== deps.host.kind || (box.host === "static" && deps.onlyFor !== person)) {
      return { kind: "unverified", box };
    }
    const target: EraseBoxTarget = { ...box, url: box.url ?? deps.host.urlOf(box.name) };
    return { kind: box.host === "fly" ? "locate" : "wipe-static", box: target };
  }

  #accountBoxTarget(
    person: AgentKey,
    stored: EraseBoxTarget | null,
    registered: { readonly name: BoxName; readonly host: EraseBoxReference["host"]; readonly deleted_at: EpochMs | null } | null,
  ): EraseBox {
    if (registered && registered.deleted_at !== null && (!stored || stored.name === registered.name)) {
      return { kind: "reclaimed", host: registered.host };
    }
    // A claim with no box row never ran a setup's ensure, so no machine holds a setup's key.
    const reference: EraseBoxReference | null = stored ?? (registered && registered.deleted_at === null
      ? { name: registered.name, host: registered.host, url: null, setup: null, incarnation: null }
      : null);
    if (!reference) return { kind: "none" };
    return this.#resolveAccountBox(person, reference);
  }

  #failedWipe(step: Extract<EraseBox, { kind: "relocate"; resume: "wipe-fly" }>, eraseAccount?: true): EraseBox {
    const now = this.#deps.clock.now();
    const { box } = step;
    const wipeFailedAt = eraseAccount ? (step.wipeFailedAt ?? now) : undefined;
    const wipeFailures = box.neverServed === true && box.setup != null ? (step.wipeFailures ?? 0) + 1 : undefined;
    if ((wipeFailures !== undefined && wipeFailures >= FAILED_SETUP_MAX_WIPE_ATTEMPTS) ||
      (wipeFailedAt !== undefined && now - wipeFailedAt >= ACCOUNT_WIPE_GRACE_MS)) {
      return { kind: "remove-volume", box, target: step.target, wipeSkipped: true };
    }
    return { ...step, wipeFailures, wipeFailedAt };
  }

  async #retireBoxStep({ person, epoch, box: step, eraseAccount }: {
    readonly person: AgentKey; readonly epoch: ForgetEpoch; readonly box: EraseBox; readonly eraseAccount?: true;
  }): Promise<EraseBox> {
    const deps = this.#deps.box;
    if (!("box" in step)) return step;
    if (step.kind === "unverified") {
      const resolved = this.#resolveAccountBox(person, step.box);
      return resolved.kind === "unverified" ? step : resolved;
    }
    if (!boxServes(deps, person) || deps.host.kind !== step.box.host) return step;
    const fly = "retirementTarget" in deps.host ? deps.host as BoxHost & FlyBoxRetirement : null;
    const { box } = step;
    switch (step.kind) {
      case "locate": {
        const found = await fly?.retirementTarget(box.name);
        if (found && !found.ok && found.missing) return { kind: "reclaimed", host: "fly" };
        if (!found?.ok) return step;
        return found.target.disk === null
          ? { kind: "remove-volume", box, target: found.target }
          : { kind: "wipe-fly", box, target: found.target, verify: false };
      }
      case "relocate": {
        // A job persisted by the earlier relocate shape has no saved target. Hold rather than
        // re-select a volume that was never part of the original proof.
        if (!("target" in step) || !step.target || !step.resume) return step;
        const check = await fly?.retirementRecheck(box.name, step.target);
        if (check && !check.ok && check.missing) {
          const diskOnly = eraseAccount && step.resume !== "wipe-fly" && step.diskDeleteAccepted && (step.target.disk === null || step.wipeSkipped);
          return { kind: "reclaimed", host: "fly", ...(diskOnly && { deletedDiskOnly: true }) };
        }
        if (!check?.ok) return step;
        if (step.resume === "wipe-fly") {
          // A disk that disappears before the box acknowledged a wipe never becomes a wiped box. It waits out
          // the wipe grace like a failed wipe, so one wrong "gone" reading can't delete a live disk early.
          return check.state === "gone"
            ? this.#failedWipe(step, eraseAccount)
            : { kind: "wipe-fly", box, target: step.target, verify: true, wipeFailures: step.wipeFailures, wipeFailedAt: step.wipeFailedAt };
        }
        // A "gone" reading resumes the saved step too: disk removal skips disks already gone and still deletes the
        // saved machine, and one wrong reading can't skip a live disk and leave the job waiting at the app step.
        const { resume, ...removal } = step;
        return { ...removal, kind: resume };
      }
      case "wipe-static":
      case "wipe-fly": {
        const token = await boxToken(deps.secret, box.name, box.setup);
        const fallback = step.kind === "wipe-fly"
          ? { kind: "relocate", box, target: step.target, resume: "wipe-fly", wipeFailures: step.wipeFailures, wipeFailedAt: step.wipeFailedAt } satisfies EraseBox
          : step;
        const failedWipe = (): EraseBox => fallback.kind === "relocate" ? this.#failedWipe(fallback, eraseAccount) : fallback;
        if (!box.incarnation) {
          const health = await deps.client.health(box.url, token);
          if (health.kind !== "up" || !health.box) return failedWipe();
          return { ...step, box: { ...box, incarnation: health.box } };
        }
        if (step.kind === "wipe-fly" && step.verify !== false) {
          // Identity must still be the saved disk and machine at the point of the destructive call.
          // A job persisted before this flag existed is verified; only a fresh locate skips it.
          const check = await fly?.retirementRecheck(box.name, step.target);
          if (check && !check.ok && check.missing) return { kind: "reclaimed", host: "fly" };
          if (!check?.ok || check.state !== "present") return fallback;
        }
        const incarnation = box.incarnation;
        const wipe = await deps.client.erase(box.url, token, { scope: "account", box: incarnation, epoch });
        if (wipe.kind !== "erased" || wipe.scope !== "account" || wipe.box !== incarnation || wipe.floor < epoch) return failedWipe();
        return step.kind === "wipe-fly" ? { kind: "remove-volume", box, target: step.target } : { kind: "wiped", host: "static" };
      }
      case "remove-volume": {
        const retired = await fly?.retireWipedDisk(box.name, step.target);
        const progress = eraseAccount && retired?.diskDeleteAccepted
          ? { ...step, diskDeleteAccepted: true } satisfies EraseBox
          : step;
        if (retired?.ok) {
          return { ...progress, kind: "remove-app", ...(eraseAccount && { diskDeleteAccepted: progress.diskDeleteAccepted ?? false }) };
        }
        return retired?.missing
          ? { ...progress, kind: "relocate", resume: "remove-volume" }
          : progress;
      }
      case "remove-app": {
        const removed = await fly?.removeRetiredApp(box.name);
        const appDeleteAccepted = removed?.appDeleteAccepted ?? step.appDeleteAccepted;
        if (removed?.ok) {
          if (step.target.disk !== null && !step.wipeSkipped) return { kind: "wiped", host: "fly" };
          if (!eraseAccount) return { kind: "reclaimed", host: "fly" };
          // Older builds never recorded an accepted app DELETE, so a box found gone is not credited to this erase.
          if (!appDeleteAccepted) return { kind: "reclaimed", host: "fly", ...(step.diskDeleteAccepted && { deletedDiskOnly: true }) };
          if (step.diskDeleteAccepted) return { kind: "reclaimed", host: "fly", deletedWithoutWipe: true };
          if (step.diskDeleteAccepted === undefined && (step.target.disk != null || (step.target.disks?.length ?? 0) > 0)) {
            return { kind: "reclaimed", host: "fly", deletedWithUnknownDiskRemoval: true };
          }
          return { kind: "reclaimed", host: "fly", deletedNoDiskLeft: true };
        }
        const progress = eraseAccount && appDeleteAccepted && !step.appDeleteAccepted
          ? { ...step, appDeleteAccepted }
          : step;
        return removed && !removed.ok && removed.missing
          ? { ...progress, kind: "relocate", resume: "remove-app" }
          : progress;
      }
    }
  }

  async #sendErasureReceipt(job: Extract<Erasure, { kind: "receipt" }>): Promise<void> {
    const now = this.#deps.clock.now();
    if (now >= job.expiresAt || (job.attempted && job.to.channel === "telegram")) return this.#finishErasure();
    const copy = ACCOUNT_COPY[job.language];
    const box = job.box;
    const boxDisclosure = box?.kind === "reclaimed"
      ? box.deletedWithoutWipe ? copy.deletedUnwipedBox
        : box.deletedNoDiskLeft ? copy.deletedBoxNoDisk
        : box.deletedWithUnknownDiskRemoval ? copy.deletedBox
        : box.deletedDiskOnly ? copy.deletedDisk
        : copy.reclaimedBox
      : null;
    this.ctx.storage.kv.put(ERASE_JOB, { ...job, attempted: true });
    const delivery = await this.#deliverAccountNotice({
      id: job.id, to: job.to, intent: "requested", reply: job.reply,
      texts: [[
        copy.receipt,
        ...(boxDisclosure === null ? [] : [boxDisclosure]),
        ...(box?.host === "fly" ? [copy.flyCopies] : []),
        ...(job.endedSubscription ? [copy.subscriptionEnded] : []),
        copy.stripeRecords,
        ...(job.stripeRetained ? [copy.stripeRetained] : []),
        job.keptRemoval === undefined ? copy.return : copy.keptRemoval,
      ].join("\n\n")],
    }, now);
    if (delivery.kind === "retry" || delivery.kind === "in_doubt") {
      if (delivery.kind === "retry") this.ctx.storage.kv.put(ERASE_JOB, { ...job, attempted: false });
      await this.#retryErasure(delivery.afterMs);
    } else {
      await this.#finishErasure();
    }
  }

  async #deliverAccountNotice(message: OutboundMessage, now: EpochMs) {
    const delivery = await this.#deps.channels[message.to.channel].deliver(message, now);
    if (message.to.channel === "dev" && delivery.kind === "sent") {
      this.#devAccountNotice = { texts: message.texts, button: message.button };
    }
    return delivery;
  }

  async #finishErasure(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      migrate(this.ctx.storage);
    });
  }

  async #retryErasure(delay = ACCOUNT_RETRY_MS, job = this.#erasure()): Promise<void> {
    const now = this.#deps.clock.now();
    if (job) this.ctx.storage.kv.put(ERASE_JOB, { ...job, nextAt: (now + delay) as EpochMs });
    await this.ctx.storage.setAlarm(now + delay);
  }

  async #trackAccountRpc<T>(work: Promise<T>): Promise<T> {
    this.#accountRpcWork.add(work);
    try {
      return await work;
    } finally {
      this.#accountRpcWork.delete(work);
    }
  }

  /** D1 is the truth; the projection a refresh keeps stands in only while D1 can't be read. */
  async #planNow(agent: AgentKey, now: EpochMs): Promise<Plan> {
    const { config, store } = this.#deps.billing;
    if (!config.on) return this.#plan(now);
    let standing: Standing;
    try {
      standing = await store.standing(agent, now);
    } catch {
      diagnostic("stripe_standing_unavailable");
      return this.#plan(now);
    }
    return planOf({ trialEndsAt: this.#store.plan()?.trialEndsAt ?? null, ...standing }, now, true, config.rules);
  }

  /** Cloudflare may invoke it more than once; joining the in-flight drain makes that harmless. */
  override async alarm(): Promise<void> {
    const erase = this.#erasure();
    if (erase) {
      const now = this.#deps.clock.now();
      if (erase.nextAt !== undefined && now < erase.nextAt) {
        await this.ctx.storage.setAlarm(erase.nextAt);
        return;
      }
      if (!this.#eraseRun) {
        this.#eraseRun = this.#runErasure(erase).finally(() => { this.#eraseRun = null; });
      }
      return this.#eraseRun;
    }
    if (this.#drain) return this.#drain;
    this.#drain = this.#runDrain().finally(() => {
      this.#drain = null;
    });
    return this.#drain;
  }

  async snapshot(): Promise<AgentSnapshot> {
    const now = this.#deps.clock.now();
    const a = this.#store.agent();
    const box = this.#store.box();
    const month = utcMonth(now);
    const spent = { byok: this.#store.spend("byok", month).spent, included: this.#store.spend("included", month).spent };
    return {
      ...(this.#devAccountNotice ? { accountNotice: this.#devAccountNotice } : {}),
      ...(this.#devBrowserNotice ? { browserNotice: this.#devBrowserNotice } : {}),
      agent: a ? { key: a.key, status: a.status, tz: a.tz, language: a.language } : null,
      turns: this.#store.recentTurns(50),
      outbox: this.#store.recentOutbox(50).map((row) => {
        const delivery = this.#devDeliveryTexts.get(row.id);
        return delivery && (delivery.expiresAt === null || now < delivery.expiresAt) ? { ...row, ...(delivery.text === undefined ? {} : { texts: [delivery.text] }), ...(delivery.attachment ? { attachment: delivery.attachment } : {}) } : row;
      }),
      pendingWakeups: this.#store.pendingWakeups(),
      pendingWatches: this.#store.activeWatches(now).map(({ key }) => ({ key })),
      memoryNotes: this.#store.memoryNotes(20),
      unaskedSentToday: a ? this.#store.unaskedAdmitted(localDate(now, a.tz)) : 0,
      spendThisMonthMicro: (spent.byok + spent.included) as MicroUsd,
      box: box ? { host: box.host, state: box.state } : null,
      plan: this.#plan(now),
      tasks: this.#store.tasks(),
      admission: this.#store.admission(),
      access: this.#accessView(now, spent),
    };
  }

  #accessView(now: EpochMs, spentMicro: AccessView["spentMicro"]): AccessView {
    const k = this.#store.key();
    const plan = this.#plan(now);
    const lanes = accessOf({
      admitted: mayspend(this.#store.admission()),
      plan,
      box: this.#boxLane().state(),
      claudePlan: this.#store.claudePlan(),
      key: k,
      included: this.#deps.included,
    }).lanes.map((l) => l.kind);
    return {
      lanes,
      key: k && {
        provider: k.provider,
        model: k.model,
        hint: k.hint,
        mode: k.mode,
        sealedBytes: k.sealed.ciphertext.length,
        capMicro: k.capMicro,
        backup: k.backup,
        health: k.health.kind === "ok" ? "ok" : `resting:${k.health.fault}`,
      },
      spentMicro,
    };
  }

  /**
   * The key page's submission. The ticket moves to validating before any provider call, so a repeat submission gets the
   * stored outcome instead of a second probe, and the save is refused if the access revision moved since the link went out.
   */
  async connectKey(nonceHash: string, fields: KeyFields): Promise<ConnectResult> {
    return this.#trackAccountRpc(this.#connectKey(nonceHash, fields));
  }

  connectAccount(nonceHash: string, raw: unknown): Promise<boolean> {
    const keys = this.#deps.keys;
    const agent = this.#store.agent();
    const now = () => this.#deps.clock.now();
    const allowed = () => !this.#erasure() && mayspend(this.#store.admission()) && this.#store.agent()?.status === "active";
    if (this.env.CONNECTED_ACCOUNTS !== "1" || !agent || !keys.on || !allowed() || !this.#connections.hasTicket(nonceHash, now())) {
      return Promise.resolve(false);
    }
    const form = ConnectionForm.safeParse(raw);
    if (!form.success || (isLoopbackSetting(form.data.settings) && !(this.env.DEV_MODE === "1" && this.env.MODEL_BACKEND === "scripted"))) return Promise.resolve(false);
    return this.#trackAccountRpc(this.#connections.add({ owner: agent.key, nonceHash, form: form.data, secret: keys.secrets.current, now, allowed }));
  }

  connectedAccounts(nonceHash: string): readonly Connection[] | null {
    if (this.#erasure() || !mayspend(this.#store.admission()) ||
      !this.#connections.hasTicket(nonceHash, this.#deps.clock.now())) return null;
    return this.#connections.list();
  }

  changeConnectedAccount(nonceHash: string, id: string, raw: unknown): boolean {
    const change = ConnectionChange.safeParse(raw);
    if (!change.success || !connectionChangeAllowed(this.env.CONNECTED_ACCOUNTS === "1", change.data) || this.connectedAccounts(nonceHash) === null ||
      !this.#connections.consumeTicket(nonceHash, this.#deps.clock.now())) return false;
    return this.#connections.update(id, change.data);
  }

  async startAccountOAuth(nonceHash: string, provider: OAuthProvider, kind: OAuthKind, browser: string): Promise<string | null> {
    const keys = this.#deps.keys;
    const now = this.#deps.clock.now();
    const config = keys.on && oauthConfig(this.env, keys.publicUrl, provider, kind);
    if (this.env.CONNECTED_ACCOUNTS !== "1" || !keys.on || !config || this.connectedAccounts(nonceHash) === null || this.#store.held()) return null;
    const state = await issueTicket(oauthTicketSecrets(keys.secrets, provider, kind, browser).current, this.ctx.id.toString(), (now + KEY_TICKET_MS) as EpochMs);
    const url = await authorizationUrl(config, state.token, await oauthVerifier(state.token, browser));
    if (this.connectedAccounts(nonceHash) === null || this.#store.held()) return null;
    return this.#connections.transferTicket(nonceHash, state.nonceHash, state.expiresAt, this.#deps.clock.now()) ? url : null;
  }

  finishAccountOAuth(nonceHash: string, provider: OAuthProvider, kind: OAuthKind, code: string, verifier: string): Promise<boolean> {
    const work = async () => {
      const keys = this.#deps.keys;
      const owner = this.#store.agent();
      const now = () => this.#deps.clock.now();
      const epoch = this.#store.forget().epoch;
      const allowed = () => this.env.CONNECTED_ACCOUNTS === "1" && !this.#erasure() && !this.#store.held() &&
        this.#store.forget().epoch === epoch && mayspend(this.#store.admission()) && this.#store.agent()?.status === "active";
      const config = keys.on && oauthConfig(this.env, keys.publicUrl, provider, kind);
      if (!keys.on || !config || !owner || !allowed()) return false;
      const saveTicket = crypto.randomUUID();
      if (!this.#connections.transferTicket(nonceHash, saveTicket, (now() + 30_000) as EpochMs, now())) return false;
      const signal = AbortSignal.timeout(18_000);
      const grant = await oauthToken({ config, fetch, now: now(), signal, exchange: { code, verifier } });
      if (!grant || !allowed()) return false;
      const address = kind === "mail" ? await oauthMailAddress(config, grant, fetch, signal) : null;
      if (kind === "mail" && address === null) return false;
      const name = provider === "google" ? (kind === "mail" ? "Gmail" : "Google Calendar") : (kind === "mail" ? "Outlook" : "Outlook Calendar");
      return this.#connections.add({ owner: owner.key, nonceHash: saveTicket, secret: keys.secrets.current, now, allowed,
        form: { label: address ? `${name} (${address})` : name, settings: { kind: "provider", accountKind: kind, provider, address }, password: JSON.stringify(grant) } });
    };
    return this.#trackAccountRpc(work());
  }

  async #connectKey(nonceHash: string, fields: KeyFields): Promise<ConnectResult> {
    if (this.#erasure()) return { ok: false, error: "expired" };
    const version = this.#accountVersion;
    const now = this.#deps.clock.now();
    const keys = this.#deps.keys;
    const t = this.#store.ticket(nonceHash);
    const a = this.#store.agent();
    const admission = this.#store.admission();
    if (!keys.on || !a || !t || t.expiresAt <= now || !mayspend(admission) || this.#consentOutdated(admission, a.identity.channel)) {
      return { ok: false, error: "expired" };
    }
    if (t.status === "validating") return { ok: false, error: "busy" };
    if (t.status !== "issued") return this.#storedOutcome(t.outcome);
    const draft = draftKey(fields, { devMode: loadConfig(this.env).devMode });
    if (!draft.ok) return draft;
    if (!this.#store.startValidating(nonceHash, now)) return { ok: false, error: "busy" };
    const existing = this.#store.key();
    const capMicro = existing?.capMicro ?? keys.defaultCapMicro;
    const probe = await this.#access().probe(draft.value, capMicro);
    if (version !== this.#accountVersion) return { ok: false, error: "superseded" };
    const after = this.#deps.clock.now();
    if (!probe.ok) {
      this.#store.finishTicket(nonceHash, "failed", probe.error);
      return probe;
    }
    const d = draft.value;
    const label = PROVIDERS[d.provider].label;
    const text = NOTICES[a.language].keyConnected(label, d.model);
    const sealed = await seal(keys.secrets.current, a.key, d);
    if (version !== this.#accountVersion) return { ok: false, error: "superseded" };
    const saved = this.#store.saveKey(
      { provider: d.provider, baseUrl: d.baseUrl, model: d.model, auth: d.auth, mode: probe.mode, sealed, hint: d.key.hint, capMicro, connectedAt: after },
      t.revision,
      { key: eventKey.access(`connected:${after}`), message: { texts: [text], note: text } },
      [onboardingRow({ id: `${a.key}|onboarding:key:saved|${after}`, agent: a.key, route: "key", step: "saved", language: a.language, outcome: "connected", at: after })],
      after,
      "answer",
      nonceHash,
    );
    if (!saved) {
      this.#store.finishTicket(nonceHash, "failed", "superseded");
      return { ok: false, error: "superseded" };
    }
    this.#askBackupIfDue(after, "answer");
    await this.#armNoLaterThan(after);
    this.ctx.waitUntil(this.alarm());
    return { ok: true, provider: label, model: d.model };
  }

  #storedOutcome(outcome: string | null): ConnectResult {
    if (outcome === "saved") {
      const k = this.#store.key();
      return k ? { ok: true, provider: PROVIDERS[k.provider].label, model: k.model } : { ok: false, error: "used" };
    }
    return { ok: false, error: (outcome as KeyPageError | null) ?? "used" };
  }

  async #keyLink(lang: Language): Promise<string | null> {
    const keys = this.#deps.keys;
    if (!keys.on) return null;
    const now = this.#deps.clock.now();
    const t = await issueTicket(keys.secrets.current, this.ctx.id.toString(), (now + KEY_TICKET_MS) as EpochMs);
    this.#store.issueTicket(t.nonceHash, t.expiresAt, now);
    return `${keys.publicUrl}/key#t=${t.token}&l=${lang}`;
  }

  /** `again`: the plan's box was just reclaimed, so a key that wasn't a backup is asked about once more. */
  #askBackupIfDue(now: EpochMs, noticeTrigger: NoticeTrigger, again: boolean = false): void {
    const k = this.#store.key();
    const a = this.#store.agent();
    if (!k || k.backup || (k.backupAskedAt !== null && !again) || !a || !this.#store.claudePlan()) return;
    const text = NOTICES[a.language].backupAsk(PROVIDERS[k.provider].label);
    this.#store.askBackup({ texts: [text], note: text }, choiceToken({ kind: "backup", revision: k.revision }), eventKey.access(`backup:${now}`), now, noticeTrigger, k.revision, again);
  }

  async remove(): Promise<void> {
    if (this.#erasure()) return;
    // Let an in-flight provisioning or sign-in step finish before changing the box it would write back.
    while (this.#drain) await this.#drain;
    if (this.#erasure()) return;
    const now = this.#deps.clock.now();
    this.ctx.storage.transactionSync(() => {
      this.#store.remove(now);
      const box = this.#store.box();
      if (!box) return;
      this.#store.forgetClaudePlan();
      const retiring = onRemove(box, now).box;
      if (box.host === "fly" && box.state === "provisioning") this.#saveNeverServedRetirement(box);
      if (retiring !== box) this.#store.applyBox(retiring, null, [], now, "background");
    });
    await this.#armNoLaterThan(now);
  }

  /** Clear the kept removal and let the person go through normal admission again. */
  async readmit(person: AgentKey): Promise<"readmitted" | "erasing" | "no-secret"> {
    if (this.#erasure()) return "erasing";
    if (this.#deps.removalSecret === null) return "no-secret";
    await clearRemoval(this.env.LEDGER, await removalHash(this.#deps.removalSecret, person));
    if (this.#erasure()) return "erasing";
    const now = this.#deps.clock.now();
    const a = this.#store.agent();
    const admit = a?.identity.channel === "dev" && !this.#deps.firstContactConsent;
    this.#store.readmit(admit ? {
      next: { state: "admitted", seat: STAFF, at: now },
      change: null,
      ensureCheckin: a.checkinLocal === null ? null : checkinWakeup(now, a.tz, a.checkinLocal),
      trialEndsAt: null,
    } : null, now);
    if (admit) await this.#armNoLaterThan(now);
    return "readmitted";
  }

  /**
   * Opens a forget at `trigger`, the place in the provider's order of the request that asked for it. From here until
   * `endForget` with the same `op`, nothing ordinary runs, and nothing begun before it may send, save or call out.
   */
  async beginForget(trigger: ProviderOrder): Promise<{ readonly op: string; readonly epoch: ForgetEpoch }> {
    if (this.#erasure()) throw new Error("account erasure is in progress");
    const result = this.#store.beginForget(trigger, this.#deps.clock.now());
    this.#devDeliveryTexts.clear();
    return result;
  }

  async endForget(op: string): Promise<boolean> {
    if (this.#erasure()) return false;
    const now = this.#deps.clock.now();
    if (!this.#store.endForget(op)) return false;
    await this.#armNoLaterThan(now);
    this.ctx.waitUntil(this.alarm());
    return true;
  }

  /** Dev only: the pending wake-up or watch falls due now and fires through the alarm. */
  async fireNow(key: WakeupKey, watch = false): Promise<boolean> {
    if (this.#erasure()) return false;
    const now = this.#deps.clock.now();
    if (!(watch ? this.#store.makeWatchDue(key, now) : this.#store.makeDue(key, now))) return false;
    await this.#armNoLaterThan(now);
    return true;
  }

  withDeps(over: Partial<AgentDeps>): void {
    if (loadConfig(this.env).model.backend !== "scripted") throw new Error("withDeps is test-only");
    this.#deps = { ...this.#deps, ...over };
  }

  /**
   * Dev only: this person gets a dev lane whose next turns and compactions return these outputs, so a `wrangler dev`
   * run can prove model-driven paths without a model. Until a script is posted, a dev person has no access at all. An
   * entry `{"hold": output}` stays in flight until `releaseScript`.
   */
  script(turns: readonly unknown[], compaction: readonly unknown[]): void {
    if (this.#erasure()) return;
    const output = (value: unknown): ScriptStep => ({ kind: "output", value });
    const step = (value: unknown): ScriptStep =>
      typeof value === "object" && value !== null && "hold" in value ? { kind: "hold", then: output(value.hold) } : output(value);
    const model = scripted(turns.map(step), { compaction: compaction.map(step) });
    this.#devModel = model;
    this.withDeps({ connect: scriptedConnect(model, this.#deps.connect), included: devLane(DEV_URL_SCRIPTED) });
  }

  releaseScript(): void {
    this.#devModel?.release();
  }

  async #runDrain(): Promise<void> {
    const clock = this.#deps.clock;
    const started = clock.now();
    try {
      if ((this.#billingAlertAt() ?? Infinity) <= started) {
        await this.#phase("drain_billing_alert_failed", () => this.#runBilling(() => this.#deliverBillingAlert()));
      }
      await this.#phase("drain_turns_failed", async () => {
        const poisoned = this.#store.recover(started, this.#instance);
        if (this.#store.held()) return;
        if (poisoned) this.#commitPoison(poisoned);
        this.#fireDueWakeups();
        while (clock.now() - started < DRAIN_BUDGET_MS) {
          const now = clock.now();
          const catchUp = await this.#catchUpAccess(now);
          const claimed = this.#store.claimBatch(clock.now(), catchUp?.budget ?? null);
          if (!claimed) break;
          await this.#turn(claimed.batch, claimed.claim, catchUp?.plan ?? null);
          await this.#deliverReady();
          this.#fireDueWakeups();
        }
      });
      await this.#phase("drain_box_failed", () => this.#stepBox());
      await this.#phase("drain_forget_failed", () => this.#stepForget());
      await this.#phase("drain_watches_failed", () => this.#stepWatches());
      await this.#phase("drain_delivery_failed", () => this.#deliverReady());
      await this.#phase("drain_log_flush_failed", () => this.#flushLogs());
      await this.#phase("drain_compaction_failed", () => this.#compactIfDue());
      await this.#phase("drain_prune_failed", async () => {
        for (const key of [ERASE_CHALLENGE, START_CHALLENGE]) {
          const challenge = this.ctx.storage.kv.get<AccountChallenge>(key);
          if (challenge && challenge.expiresAt <= clock.now()) this.ctx.storage.kv.delete(key);
        }
        for (const [id, delivery] of this.#devDeliveryTexts) {
          if (delivery.expiresAt !== null && delivery.expiresAt <= clock.now()) this.#devDeliveryTexts.delete(id);
        }
        if (!this.#store.held()) this.#store.prune(clock.now());
      });
    } finally {
      await this.#rearm();
    }
  }

  async #phase(name: DrainPhase, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch {
      // Not rethrown: our re-arm is the retry policy, not Cloudflare's alarm backoff.
      diagnostic(name);
    }
  }

  #fireDueWakeups(): void {
    const now = this.#deps.clock.now();
    const a = this.#store.agent();
    if (!a || this.#store.held() || this.#store.channelEventWaiting()) return;
    const status = this.#store.admission().state === "removed" ? "blocked" : a.status;
    for (const firing of planFiring(now, a.tz, status, a.checkinLocal, this.#store.dueWakeups(now))) {
      this.#store.applyFiring(firing, now);
    }
  }

  async #stepWatches(): Promise<void> {
    const a = this.#store.agent();
    const claim = this.#store.claim();
    if (!a || !claim || this.#erasure() || a.status === "blocked" || !mayspend(this.#store.admission()) ||
        this.#store.channelEventWaiting()) return;
    const now = this.#deps.clock.now();
    this.#store.expireWatches(now);
    const fixturePort = this.env.DEV_MODE === "1" && this.env.MODEL_BACKEND === "scripted" && a.identity.channel === "dev"
      ? this.env.DEV_WATCH_FIXTURE_PORT : undefined;
    const network = fixturePort === undefined ? this.#deps.watchNetwork : watchFixtureAt(fixturePort);
    const checked = await Promise.all(this.#store.dueWatches(now).map(async (watch) => ({
      watch, value: await readWatch(watch, network),
    })));
    if (!claim.live() || this.#erasure() || this.#store.channelEventWaiting() || !mayspend(this.#store.admission())) return;
    const checkedAt = this.#deps.clock.now();
    for (const { watch, value } of checked) this.#store.settleWatch(watch, value, checkedAt, a.language);
  }

  #agent(): AgentRow {
    const a = this.#store.agent();
    if (!a) throw new Error("inbox rows exist without an agent row");
    return a;
  }

  #view(batch: Batch, a: AgentRow): TurnView {
    const now = this.#deps.clock.now();
    const admitted = this.#store.unaskedAdmitted(localDate(now, a.tz));
    return {
      now,
      tz: a.tz,
      language: a.language,
      status: a.status,
      statusAt: a.statusAt,
      checkinLocal: a.checkinLocal,
      admission: this.#store.admission(),
      batch,
      ...this.#store.turnContext(COMPACTION.promptTurns, TURN.recentNotes, batch),
      watchKeys: this.#store.activeWatches(now).map((w) => w.key),
      unaskedLeftToday: Math.max(0, OUTREACH.dailyUnaskedBudget - admitted),
    };
  }

  #consentOutdated(admission: Admission, channel: InboundEnvelope["identity"]["channel"]): boolean {
    return mayspend(admission) && (channel !== "dev" || this.#deps.firstContactConsent) && this.#store.consentVersion() !== CONSENT_VERSION;
  }

  #reconsent(view: TurnView, a: AgentRow, consentedAt: EpochMs | null): void {
    const step = planReconsent({ ...view, privacyUrl: this.#deps.privacyUrl }, consentedAt);
    this.#commit(planWithoutModel(view, { ...step, kind: "admission" }), view, a.key, { kind: "none" });
  }

  async #turn(batch: Batch, claim: Claim, catchUpPlan: Plan | null): Promise<void> {
    const running: RunningTurn = { batch, view: null, abort: new AbortController(), stopped: false };
    this.#runningTurn = running;
    const guarded: Claim = { epoch: claim.epoch, live: () => claim.live() && !running.abort.signal.aborted };
    try {
      await this.#turnWork(batch, guarded, catchUpPlan, running);
    } finally {
      if (this.#runningTurn === running) this.#runningTurn = null;
    }
  }

  async #turnWork(batch: Batch, claim: Claim, catchUpPlan: Plan | null, running: RunningTurn): Promise<void> {
    const a = this.#agent();
    const item = batch.items[0];
    const first = item.event;
    const command = commandOf(first);
    let view = this.#view(batch, a);
    running.view = view;
    const bypass = bypassModel(view);
    if (bypass) return this.#commit(planWithoutModel(view, bypass), view, a.key, { kind: "none" });
    if (contactRequiresConsent(first) && this.#consentOutdated(view.admission, a.identity.channel)) {
      return this.#reconsent(view, a, consentIn(batch)?.at ?? null);
    }
    if (this.#deps.admission === "open" && view.admission.state !== "removed" && !mayspend(view.admission)) return this.#admission(view, a);
    if (command?.kind === "memory" || command?.kind === "memory_next") {
      return this.#store.queueSavedPage({
        key: item.key, restart: command.kind === "memory", now: this.#deps.clock.now(),
        reply: first.kind === "message" ? first.reply : undefined,
        replyOnly: a.identity.channel === "line" && !mayspend(this.#store.admission()),
      });
    }
    if (command?.kind === "withheld_secret") return this.#reply(view, a.key, NOTICES[view.language].withheldSecret);
    if (command?.kind === "claude_remove") return this.#claudeRemove(view, a.key);
    if (command?.kind === "export") return this.#exportCommand(view, a);
    if (command?.kind === "key_remove") return this.#keyCommand(command, view, a.key);
    if (!mayspend(view.admission)) return this.#admission(view, a);
    if (first.kind === "choice" && first.choice.kind === "consent") {
      return this.#commit(planWithoutModel(view, { kind: "ignored" }), view, a.key, { kind: "none" });
    }
    if (first.kind === "choice" && first.choice.kind === "backup") return this.#backupTap(first.choice.revision, view, a.key);
    if (first.kind === "choice" && first.choice.kind === "connection_write") return this.#applyConnectionWrite(first.choice.approval, a, claim, view);
    if (command?.kind === "stop") return this.#reply(view, a.key, NOTICES[view.language].nothingRunning);
    if (command) return this.#command(command, view, a, claim, running.abort.signal);
    const plan = (batch.items[0].catchUp ? catchUpPlan : null) ?? await this.#planNow(a.key, view.now);
    if (plan.kind === "lapsed") {
      const alreadyToldToday = this.#store.toldToday("lapsed", startOfLocalDay(view.now, view.tz));
      return this.#commit(planWithoutModel(view, { kind: "lapsed", alreadyToldToday }), view, a.key, { kind: "none" });
    }
    const sent = await this.#files(batch, view, a, plan, claim);
    if (sent === null) return;
    if (sent.batch !== batch) {
      batch = sent.batch;
      running.batch = batch;
      view = this.#view(batch, a);
      running.view = view;
    }

    const noticeTrigger: NoticeTrigger = intentOf(first) === "reply" ? "answer" : "background";
    const facts = productFacts({
      language: view.language,
      billing: this.#deps.billing.config,
      privacyUrl: this.#deps.privacyUrl,
      canConnectPlan: boxServes(this.#deps.box, a.key) && planAllowsBox(plan.kind),
      canConnectKey: this.#deps.keys.on,
      devChannel: a.identity.channel === "dev",
    });
    const newest = batch.items.at(-1)?.event;
    const accounts = this.env.CONNECTED_ACCOUNTS === "1" ? this.#connections.list().filter(({ state }) => state === "active") : [];
    const mayUseConnections = first.kind === "message" && newest?.kind === "message" && !newest.edited && !newest.redacted && !hasFiles(batch);
    const reader = mayUseConnections
      ? this.#deps.readConnection ?? (accounts.length > 0 ? this.#connectedRead : undefined) : undefined;
    const calendarCheckin = this.ctx.storage.kv.get<boolean>(CONNECTED_CHECKINS) === true &&
      first.kind === "checkin" && a.status === "active" && view.unaskedLeftToday > 0 && accounts.some(({ kind }) => kind === "calendar") ? first.day : null;
    const connectionContext = reader ? "For the person's live mail or calendar question, use read_connection as your only action. For calendar queries, use YYYY-MM-DD/YYYY-MM-DD in the person's time zone. For unread mail use unread, for latest use latest. Only act on the person's direct request. For a requested external write use write_connection alone. Code shows the person the exact action and requires a tap. Use ISO timestamps with offset for calendar writes. Connected accounts in this chat as JSON data:\n" +
      JSON.stringify(accounts.map(({ id, label, kind }) => ({ id, label, kind }))) +
      "\nRecent item references, newest first. Use a reference to open or reply to a mail or move an event only when the person asks for that item. For a mail reply use mail_reply with its reference and the requested body:\n" +
      JSON.stringify(this.#connections.references(view.now)) : undefined;
    const accountStatus = this.env.CONNECTED_ACCOUNTS === "1" && accounts.length === 0
      ? "\n\nThere are no active mail or calendar accounts. If the person asks for their account data, tell them to open /accounts to connect or resume one."
      : "";
    const system = `${TURN_SYSTEM}\n\n${facts}${accountStatus}`;
    const shown = await this.#historyThatFits(batch, a, view, plan, claim, noticeTrigger, { system, facts, connectionContext }, running.abort.signal);
    const box = this.#boxTurn(shown, facts, connectionContext);
    const access = this.#access(noticeTrigger);
    const catchUpBudget = batch.items[0].catchUp ? access.catchUpBudget(plan, this.#deps.clock.now()) ?? "unavailable" : null;
    const files = sent.files.length > 0 ? { files: sent.files } : {};
    const call = async () => {
      const served = await access.call({ purpose: "turn", system, prompt: renderUser(shown, connectionContext), plan, box, claim, stop: running.abort.signal, ...files, ...(reader ? { readConnection: true as const } : {}) });
      if (served.kind === "ok" && calendarCheckin) {
        const tomorrow = new Date(Date.parse(calendarCheckin + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);
        const read: ConnectionRead = { type: "read_connection", operation: "calendar_events", account: "", query: `${calendarCheckin}/${tomorrow}` };
        const result = await this.#readConnection({ reader: this.#connectedRead, read,
          question: "Give today's short calendar check-in in the person's language. Return an empty text when there are no events. Do not claim an unreadable calendar is empty.",
          mixed: false, background: true, access, plan, claim, stop: running.abort.signal, source: served.call, agent: a, view: shown });
        return result === null ? { kind: "fenced" as const } : { kind: "connected" as const, ...result, trimmed: served.trimmed };
      }
      if (served.kind === "ok" && newest?.kind === "message" && !served.value.actions.some((action) => action.type === "forget")) {
        const read = served.value.actions.slice(0, TURN.maxActions).find((action) => action.type === "read_connection");
        if (read) {
          const question = shown.batch.items.flatMap(({ event }) => event.kind === "message" && !event.edited ? [event.text] : []).join("\n");
          const mixed = served.value.tasks.length > 0 || served.value.actions.some((action) => !["read_connection", "send", "quiet", "dont_remember"].includes(action.type));
          const result = await this.#readConnection({ reader, read, question, mixed, access, plan, claim, stop: running.abort.signal, source: served.call, agent: a, view: shown, file: (served.value as TurnOutput).file, fileProblem: (served.value as TurnOutput).fileProblem });
          return result === null ? { kind: "fenced" as const } : { kind: "connected" as const, ...result, trimmed: served.trimmed };
        }
      }
      return served;
    };
    const served = intentOf(first) === "reply" ? await whileWorking(this.#deps.channels[a.identity.channel], a.identity, call) : await call();
    const historyTrimmed = shown.historyLeftOut > 0 || ("trimmed" in served && served.trimmed);
    switch (served.kind) {
      case "connected":
        return this.#commit(served.current() ? served.commit : served.withheld, shown, a.key, { kind: "served", costMicro: served.costMicro, historyTrimmed, rejection: null });
      case "ok": {
        const turnCall = { kind: "served", costMicro: served.call.costMicro, historyTrimmed, rejection: null } as const;
        const proposed = served.value.actions.slice(0, TURN.maxActions).find((action) => action.type === "write_connection");
        if (mayUseConnections && proposed && !served.value.actions.some((action) => action.type === "forget")) {
          const connection = accounts.find(({ id }) => id === proposed.account);
          const keys = this.#deps.keys;
          const requested = proposed.effect;
          const target = requested.kind === "mail_reply" && connection?.kind === "mail" && keys.on && claim.live()
            ? await this.#connections.use(a.key, connection, keys.secrets, AbortSignal.timeout(12_000), (settings, password, signal) =>
                settings.kind === "mail" ? replyTarget(settings, password, this.#connections.item(connection, requested.reference, shown.now), signal)
                  : Promise.resolve(null)).catch(() => null) : null;
          const parsed = ConnectionEffectSchema.safeParse(requested.kind !== "mail_reply" ? requested : target &&
            { kind: "mail_send", to: target.to, subject: target.subject, body: requested.body });
          if (!parsed.success) return this.#reply(shown, a.key, shown.language === "th" ? "ยังเตรียมรายการนี้ไม่ได้ค่ะ" : "I couldn't prepare that action.");
          const effect = parsed.data;
          const providerKind = connection ? this.#connections.providerOf(connection.id) : null;
          const sender = connection?.kind === "mail" ? this.#connections.fromAddress(connection.id) : null;
          const calendarItem = connection && effect.kind === "calendar_move"
            ? CalendarItem.safeParse(this.#connections.item(connection, effect.reference, shown.now)) : null;
          const providerItem = providerKind === "google" && connection && effect.kind === "calendar_move"
            ? ProviderEventItem.safeParse(this.#connections.item(connection, effect.reference, shown.now)) : null;
          const calendar = providerKind === null && connection?.kind === "calendar" && effect.kind === "calendar_create" && keys.on && claim.live()
            ? await this.#connections.use(a.key, connection, keys.secrets, AbortSignal.timeout(12_000), (settings, password, signal) =>
                settings.kind === "calendar" ? onlyCalendar(settings, password, signal, this.#localConnections) : Promise.resolve(null)).catch(() => null)
            : null;
          const valid = connection && this.#connections.current(connection) && claim.live() &&
            (effect.kind === "mail_send" ? sender !== null : effect.kind === "calendar_create" ? calendar !== null || providerKind !== null : calendarItem?.success || providerItem?.success);
          const shownEffect = effect.kind === "calendar_move" && calendarItem?.success
            ? { ...effect, title: calendarItem.data.title || (shown.language === "th" ? "ไม่มีชื่อ" : "Untitled event") }
            : effect.kind === "calendar_move" && providerItem?.success ? { ...effect, title: providerItem.data.title } : effect;
          const preview = valid ? writePreview(sender ?? connection.label, shownEffect, shown.language) : null;
          const draft = preview === null || !connection ? null : prepareOutsideWrite({
            intent: `connection:${item.key}`, provider: "connected_account", action: effect.kind,
            args: { account: connection.id, revision: connection.revision, sender, effect,
              ...(calendar ? { calendar } : {}), ...(calendarItem?.success ? { item: calendarItem.data } : {}),
              ...(providerItem?.success ? { providerItem: providerItem.data } : {}), ...(target ? { mailThread: target.mailThread } : {}) },
            epoch: claim.epoch, now: shown.now, approval: { owner: a.key, expiresAt: (shown.now + 15 * 60_000) as EpochMs },
          });
          if (draft?.approval && preview && claim.live()) {
            const old = calendarItem?.success ? [calendarItem.data.start.iso, calendarItem.data.end.iso]
              : providerItem?.success ? [providerItem.data.start, providerItem.data.end] : null;
            const oldTime = old ? `\n${shown.language === "th" ? "เวลาเดิม" : "Original time"} ${old.join(" → ")}` : "";
            const text = shown.language === "th" ? `${preview}${oldTime}\n\nแตะยืนยันเพื่อดำเนินการ` : `${preview}${oldTime}\n\nTap Approve to go ahead.`;
            const commit = planWithoutModel(shown, { kind: "command", text, note: shown.language === "th" ? "ส่งรายการให้ตรวจสอบแล้วค่ะ" : "Asked for approval on an account action." });
            return this.#commit(withBoxFile(commit, served.value as TurnOutput, shown.language), shown, a.key, turnCall, null, [], null, { write: draft.write, approval: draft.approval });
          }
          const commit = planWithoutModel(shown, {
            kind: "command", text: shown.language === "th" ? "ตอนนี้ยังทำรายการนี้ไม่ได้ค่ะ" : "I couldn't prepare that action.",
            note: shown.language === "th" ? "ไม่ได้ทำรายการค่ะ" : "No account action was prepared.",
          });
          return this.#commit(withBoxFile(commit, served.value as TurnOutput, shown.language), shown, a.key, turnCall);
        }
        const overflowingCorrections = new Set<number>();
        for (;;) {
          const commit = planTurn(served.value, shown, overflowingCorrections);
          const answered = served.call.box;
          const seen = answered && overflowingCorrections.size === 0
            ? { id: answered.session, sentThrough: answered.sentThrough, memory: memoryHeldAfter(shown, commit) } : null;
          try {
            return this.#commit(commit, shown, a.key, turnCall, null, [], seen);
          } catch (err) {
            if (!(err instanceof CorrectionOverflow) || overflowingCorrections.has(err.index)) throw err;
            overflowingCorrections.add(err.index);
          }
        }
      }
      case "failed":
        return this.#commit(planWithoutModel(shown, { kind: "model_failed" }), shown, a.key, { kind: "served", costMicro: served.call.costMicro, historyTrimmed, rejection: served.rejection });
      case "too_long":
        return this.#commit(planWithoutModel(shown, { kind: "too_long" }), shown, a.key, { kind: "none" });
      case "over_cap": {
        const alreadyToldToday = this.#store.toldToday("refused_budget", startOfLocalDay(view.now, view.tz));
        const capUsd = usd(this.#store.key()?.capMicro ?? (0 as MicroUsd));
        return this.#commit(planWithoutModel(view, { kind: "over_cap", scope: served.scope, capUsd, alreadyToldToday, catchUpBudget }), view, a.key, { kind: "none" });
      }
      case "no_access": {
        const waitForConnection = first.kind === "message" && (served.waitForConnection || batch.items[0].catchUp !== undefined);
        const notices = NOTICES[view.language];
        const signedOutWithRequest = waitForConnection && this.#boxLane().state() === "signed_out";
        const offer = served.why === "box_not_ready"
          ? (signedOutWithRequest ? notices.boxSignedOut : notices.boxNotReady)
          : this.#onboarding(view.language, plan, a.key);
        const text = served.notice ?? offer;
        const alreadyToldToday = served.told || (served.notice === null && this.#store.toldToday("no_access", startOfLocalDay(view.now, view.tz)));
        return this.#commit(planWithoutModel(view, { kind: "no_access", text, alreadyToldToday, waitForConnection }), view, a.key, { kind: "none" });
      }
      case "unavailable":
        return this.#modelUnavailable(view, a.key);
      case "unreadable":
        return this.#reply(view, a.key, NOTICES[view.language].fileUnreadable);
      case "fenced":
        return;
      default:
        return assertNever(served);
    }
  }

  get #localConnections(): boolean {
    return this.env.DEV_MODE === "1" && this.env.MODEL_BACKEND === "scripted";
  }

  #connectedRead: ConnectionReader = async ({ request, signal, tz }) => {
    const a = this.#store.agent();
    const keys = this.#deps.keys;
    if (!a || !keys.on || this.#erasure() || !mayspend(this.#store.admission()) || a.status !== "active") return { kind: "unavailable" };
    const kind = request.operation.startsWith("mail_") ? "mail" : "calendar";
    const accounts = this.#connections.list().filter((account) => account.kind === kind && account.state === "active" &&
      (request.account === "" || account.id === request.account)).slice(0, 4);
    if (accounts.length === 0 || request.query.length > 500) return { kind: "unavailable" };
    const results = await Promise.all(accounts.map(async (connection) => {
      const text = await this.#connections.use(a.key, connection, keys.secrets, signal, async (settings, password, localSignal, replace) => {
        const bind = (value: unknown) => this.#connections.rememberItem(connection, value, this.#deps.clock.now());
        const find = (id: string) => this.#connections.item(connection, id, this.#deps.clock.now());
        if (settings.kind === "provider") {
          const session = await providerSession({ env: this.env, settings, publicUrl: this.#deps.publicUrl, secret: password,
            signal: localSignal, now: this.#deps.clock.now(), replace });
          return session ? readProviderAccount({ settings, session, request, zone: tz, bind, find }) : null;
        }
        if (settings.kind === "mail") return readMailAccount(settings, password, request, localSignal, { bind, find });
        return readCalendarAccount({ settings, password, request, signal: localSignal, zone: tz, dev: this.#localConnections, bindItem: bind });
      }).catch(() => null);
      return { account: connection.label, result: text };
    }));
    const current = () => !this.#erasure() && mayspend(this.#store.admission()) && accounts.every((account) => this.#connections.current(account));
    if (!results.some(({ result }) => result !== null) || !current()) return { kind: "unavailable" };
    return { kind: "evidence", text: JSON.stringify(results), current };
  };

  async #applyConnectionWrite(token: string, owner: AgentRow, claim: Claim, view: TurnView): Promise<void> {
    const keys = this.#deps.keys;
    const now = this.#deps.clock.now();
    const first = view.batch.items[0].event;
    const write = this.env.CONNECTED_ACCOUNTS === "1" && keys.on && claim.live() && owner.status === "active" &&
      first.kind === "choice" && (first.epoch ?? 0) === claim.epoch ? this.#store.releaseConnectedWrite(token, owner.key, now, claim.epoch) : null;
    const args = ConnectionWriteArgs.safeParse(write?.args);
    let status: "none" | "sent" | "failed" | "uncertain" = "none";
    if (write && args.success && keys.on) {
      const { account, revision, sender, effect, calendar, item, providerItem, mailThread } = args.data;
      const connection = this.#connections.get(account);
      const provider: OutsideProvider = {
        write: async (call, signal) => {
          if (!connection || connection.revision !== revision || !this.#connections.current(connection) || !claim.live()) {
            return { kind: "rejected", reason: "connection unavailable" };
          }
          const result = await this.#connections.use(owner.key, connection, keys.secrets, signal, async (settings, password, localSignal, replace) => {
            const rejected = { kind: "rejected", reason: "operation unavailable" } as const;
            if (!claim.live()) return rejected;
            if (settings.kind === "provider") {
              const session = await providerSession({ env: this.env, settings, publicUrl: this.#deps.publicUrl, secret: password,
                signal: localSignal, now: this.#deps.clock.now(), replace });
              if (!session || !claim.live() || (effect.kind === "mail_send" && settings.address !== sender)) return rejected;
              return writeProviderAccount({ settings, connection: session.connection, effect, operationId: call.operationId, item: providerItem });
            }
            if (effect.kind === "mail_send") {
              return settings.kind === "mail" && sender !== null
                ? sendMailAccount({ settings, password, sender, ...effect, mailThread, operationId: call.operationId, date: write.createdAt, signal: localSignal })
                : rejected;
            }
            if (settings.kind !== "calendar") return rejected;
            const common = { settings, password, effect, signal: localSignal, dev: this.#localConnections };
            const changed = effect.kind === "calendar_create" && calendar
              ? await writeCalendarAccount({ ...common, kind: "create", operationId: call.operationId, title: effect.title, calendar })
              : effect.kind === "calendar_move" && item
                ? await writeCalendarAccount({ ...common, kind: "move", item }) : null;
            if (changed?.kind === "applied") return { kind: "accepted_event" } as const;
            if (changed?.kind === "uncertain") return { kind: "uncertain" } as const;
            return rejected;
          });
          if (!result || result.kind === "uncertain") throw new Error("account write is uncertain");
          if (result.kind === "accepted_event") return { kind: "accepted", receipt: { messageId: null } };
          return result.kind === "accepted" ? { kind: "accepted", receipt: { messageId: result.messageId } }
            : { kind: "rejected", reason: result.reason };
        },
        check: async () => ({ kind: "unknown" }),
      };
      const result = await advanceOutsideWrite(this.#store, provider, write.id, this.#deps.clock);
      status = result?.status === "succeeded" ? "sent" : result?.status === "failed" || result?.status === "dropped" ? "failed" : "uncertain";
    }
    if (!claim.live()) return;
    const text = (view.language === "th"
      ? { none: "รายการนี้ใช้ไม่ได้แล้วค่ะ", sent: "ทำรายการแล้วค่ะ", failed: "ทำรายการไม่สำเร็จค่ะ", uncertain: "ยังยืนยันผลไม่ได้ค่ะ" }
      : { none: "That approval is unavailable.", sent: "Done.", failed: "The account action failed.", uncertain: "I couldn't confirm the account action. Check the account before trying again." })[status];
    return this.#reply(view, owner.key, text);
  }

  async #readConnection(input: {
    reader: ConnectionReader | undefined; read: ConnectionRead; question: string; mixed: boolean; background?: true; access: ModelAccess; plan: Plan;
    claim: Claim; stop: AbortSignal; source: CallRecord; agent: AgentRow; view: TurnView; file?: TurnOutput["file"]; fileProblem?: TurnOutput["fileProblem"];
  }): Promise<{ commit: TurnCommit; withheld: TurnCommit; costMicro: MicroUsd; current: () => boolean } | null> {
    const { reader, read, question, access, plan, claim, stop, source, agent, view } = input;
    if (!claim.live()) return null;
    const unavailable = view.language === "th" ? "ตอนนี้ใช้การเชื่อมต่อนี้ไม่ได้ค่ะ" : "That connection is unavailable.";
    let text = input.background ? "" : unavailable;
    let costMicro = source.costMicro;
    let current = claim.live;
    const evidence = await reader?.({ request: read, identity: agent.identity, tz: view.tz, signal: AbortSignal.any([AbortSignal.timeout(15_000), stop]) }).catch(() => null);
    if (evidence?.kind === "evidence" && claim.live() && evidence.current()) {
      const answered = await access.call({
        purpose: "planning", system: CONNECTION_ANSWER_SYSTEM, prompt: connectionAnswerPrompt(question, evidence.text),
        plan, claim: { ...claim, live: () => claim.live() && evidence.current() }, stop, continueFrom: source,
      });
      if (answered.kind === "ok" || answered.kind === "failed") costMicro = (costMicro + answered.call.costMicro) as MicroUsd;
      if (answered.kind === "ok" && evidence.current()) {
        text = connectionAnswerText(answered.value.text) || text;
        current = () => claim.live() && evidence.current();
      }
    }
    if (!claim.live()) return null;
    const attachment = {
      ...(input.file ? { file: input.file } : {}),
      ...(input.fileProblem ? { fileProblem: input.fileProblem } : {}),
    };
    const actions: TurnOutput["actions"] = [text ? { type: "send", text } : { type: "quiet" }, { type: "dont_remember" }];
    if (input.mixed) actions.push({ type: "send", text: view.language === "th" ? "ถ้าต้องการให้ทำอย่างอื่นด้วย พิมพ์ขอแยกอีกข้อความนะคะ" : "Please ask separately for the other action." });
    const commit = planTurn({ actions, tasks: [], about: "", ...attachment }, view);
    const fallback: TurnOutput["actions"] = [input.background ? { type: "quiet" } : { type: "send", text: unavailable }, { type: "dont_remember" }];
    return { commit, withheld: planTurn({ actions: fallback, tasks: [], about: "", ...attachment }, view), costMicro, current };
  }

  /**
   * Fetches the batch's photos and PDFs for the box before any model is called, in order and within one turn's budget.
   * Code answers a message no lane would read with a fixed notice: alone when it leads the batch; otherwise the batch
   * stops before it and the rest waits for the next turn, so the order holds. Null: the turn was settled here.
   */
  async #files(batch: Batch, view: TurnView, a: AgentRow, plan: Plan, claim: Claim): Promise<{ readonly batch: Batch; readonly files: readonly TurnFile[] } | null> {
    const lanes = this.#access().lanes(plan);
    const channel = this.#deps.channels[a.identity.channel];
    const files: TurnFile[] = [];
    let left: number = FILES.maxBytes;
    for (const [at, item] of batch.items.entries()) {
      const e = item.event;
      if (e.kind !== "message" || (e.media === undefined && e.unreadable === undefined)) continue;
      // With no lane at all, the turn tells the person how to connect one, and the file waits with the message.
      if (e.unreadable === undefined && lanes.length === 0) continue;
      const media = e.unreadable === undefined && lanes[0] === "box" ? e.media : undefined;
      const got: FetchedFile = media === undefined ? { kind: "unreadable" }
        : files.length >= FILES.maxPerTurn ? { kind: "too_large" }
        : await (channel.fetchMedia?.(media, left) ?? { kind: "failed" });
      if (!claim.live()) return null;
      if (got.kind === "ok" && media !== undefined) {
        files.push({ kind: media.kind, mime: got.mime, bytes: got.bytes });
        left -= got.bytes.byteLength;
        continue;
      }
      const now = this.#deps.clock.now();
      if (at > 0) {
        this.#store.releaseBatch(batch.items.slice(at).map((i) => i.key), now, [], now);
        return { batch: { items: [batch.items[0], ...batch.items.slice(1, at)] }, files };
      }
      const attempts = Math.max(...batch.items.map((i) => i.attempts));
      if (got.kind === "failed" && attempts < TURN.maxModelAttempts) {
        this.#store.releaseBatch(batch.items.map((i) => i.key), (now + MODEL_RETRY_BASE_MS * 2 ** (attempts - 1)) as EpochMs, [], now);
        return null;
      }
      const rest = batch.items.slice(1);
      if (rest.length > 0) this.#store.releaseBatch(rest.map((i) => i.key), now, [], now);
      const alone = rest.length > 0 ? this.#view({ items: [item] }, a) : view;
      this.#reply(alone, a.key, NOTICES[alone.language][got.kind === "failed" ? "fileFailed" : "fileUnreadable"]);
      return null;
    }
    return { batch, files };
  }

  #boxTurn(view: TurnView, facts: string, connectionContext?: string): BoxTurnPrompt {
    const held = this.#store.boxSession();
    let overflow: Parameters<typeof renderBoxTurn>[3];
    if (view.historyLeftOut > 0 && this.#boxLane().state() === "signed_in") {
      const fresh = this.#store.oldestBoxHistory(0);
      overflow = { fresh, unseen: held ? this.#store.oldestBoxHistory(held.seenSeq) : fresh };
    }
    return renderBoxTurn(view, held, facts, overflow, connectionContext);
  }

  /**
   * When turns are due to compact or the first lane would drop history or notes, one compaction step runs first.
   * If compaction is backing off or fails, each lane fits the turn to its own prompt.
   */
  async #historyThatFits(batch: Batch, a: AgentRow, view: TurnView, plan: Plan, claim: Claim, noticeTrigger: NoticeTrigger, prompts: { system: string; facts: string; connectionContext?: string }, stop?: AbortSignal): Promise<TurnView> {
    const box = this.#boxTurn(view, prompts.facts, prompts.connectionContext);
    const fit = this.#access(noticeTrigger).turnFit({
      system: prompts.system, prompt: renderUser(view, prompts.connectionContext), box, plan, readConnection: prompts.connectionContext !== undefined,
    });
    if (fit !== "memory" && view.recent.length === 0) return view;
    const dueTurns = this.#store.compactionInput().turnCount > COMPACTION.triggerTurns;
    if (fit === "whole" && !dueTurns) return view;
    const trigger = fit === "memory" ? fit : dueTurns ? "due" : "history";
    try {
      if (!(await this.#compactStep(plan, trigger, claim, noticeTrigger, false, stop))) return view;
    } catch {
      diagnostic("turn_compaction_failed");
      return view;
    }
    return this.#view(batch, a);
  }

  #onboarding(lang: Language, plan: Plan, agent: AgentKey): string {
    const box = boxServes(this.#deps.box, agent) && planAllowsBox(plan.kind);
    const included = this.#deps.included.on && this.#deps.included.who === "plan" && this.#deps.billing.config.on;
    return NOTICES[lang].noAccess({ box, key: this.#deps.keys.on, included });
  }

  #access(noticeTrigger: NoticeTrigger = "background"): ModelAccess {
    return new ModelAccess({
      store: this.#store,
      connect: this.#deps.connect,
      box: this.#boxLane(noticeTrigger),
      keys: this.#deps.keys,
      included: this.#deps.included,
      clock: this.#deps.clock,
      instance: this.#instance,
      noticeTrigger,
    });
  }

  async #catchUpAccess(now: EpochMs): Promise<CatchUpAccess | null> {
    if (this.#store.held() || !this.#store.hasWaitingRequests(now)) return null;
    const a = this.#store.agent();
    if (a?.status !== "active" || this.#consentOutdated(this.#store.admission(), a.identity.channel)) return null;
    const plan = await this.#planNow(a.key, now);
    const budget = this.#access().catchUpBudget(plan, now);
    return budget !== null && this.#store.hasWaitingRequests(now, budget) ? { plan, budget } : null;
  }

  #boxLane(noticeTrigger: NoticeTrigger = "background"): BoxLane {
    return {
      state: () => {
        const box = this.#store.box();
        const a = this.#store.agent();
        return box && a && boxServes(this.#deps.box, a.key) ? box.state : null;
      },
      parse: (req, claim, stop) =>
        this.#onBox(req.purpose, claim, (client, url, token, at) => client.parse(url, token, { model: req.model, system: req.system, user: req.user, jsonSchema: req.jsonSchema, at }, stop), noticeTrigger),
      agent: (req, claim, stop) => this.#onBox("turn", claim, (client, url, token, at, sessionOwner) =>
        this.#callBoxAgent(client, url, token, { ...req, sessionOwner, at }, claim, noticeTrigger, stop), noticeTrigger),
    };
  }

  #activeBrowser(): ActiveBrowser | null {
    const current = this.#browser;
    if (current?.live() && current.session.live(this.#deps.clock.now())) return current;
    current?.session.close();
    return null;
  }

  async browserCommand(owner: AgentKey, command: BrowserCommand): Promise<void> {
    const current = this.#activeBrowser();
    if (!current || this.#store.agent()?.key !== owner) return;
    if (command.kind === "approve") {
      current.session.approve(owner, command.code, this.#deps.clock.now());
    } else {
      await this.#endBrowser(current);
    }
  }

  async browserView(body: unknown, viewer: string | null, path: string, secure: boolean): Promise<Response> {
    const missing = () => new Response(null, { status: 404, headers: BROWSER_HEADERS });
    const current = this.#activeBrowser();
    if (!current || !isRecord(body)) return missing();
    const now = this.#deps.clock.now();
    if (body.kind === "open") {
      const opened = current.session.open(body.token, now);
      if (!opened) return missing();
      return Response.json({ code: opened.code }, {
        headers: {
          ...BROWSER_HEADERS,
          "set-cookie": `${BROWSER_COOKIE}=${opened.viewer}; Path=${path}; Max-Age=${opened.seconds}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`,
        },
      });
    }
    const permission = current.session.viewer(viewer, now);
    if (permission.kind === "missing") return missing();
    if (permission.kind === "waiting") return Response.json({ code: permission.code }, { status: 425, headers: BROWSER_HEADERS });
    const op = takeoverOperation(body);
    if (!op) return new Response(null, { status: 400, headers: BROWSER_HEADERS });
    if (op.kind === "end") {
      await this.#endBrowser(current);
      return new Response(null, { status: 204, headers: BROWSER_HEADERS });
    }
    const response = await current.send(op).catch(() => null);
    if (this.#activeBrowser() !== current) {
      void response?.body?.cancel().catch(() => {});
      return missing();
    }
    if (op.kind === "frame" && response?.ok && response.headers.get("content-type") === "image/jpeg") {
      const jpeg = await readBody(response.body, TAKEOVER_JPEG_MAX);
      if (jpeg && this.#activeBrowser() === current) return new Response(jpeg, { headers: { ...BROWSER_HEADERS, "content-type": "image/jpeg" } });
    } else {
      void response?.body?.cancel().catch(() => {});
      if (op.kind !== "frame" && response?.status === 204) return new Response(null, { status: 204, headers: BROWSER_HEADERS });
    }
    return new Response(null, { status: 409, headers: BROWSER_HEADERS });
  }

  async #endBrowser(current: ActiveBrowser): Promise<void> {
    current.session.close();
    this.#clearDevBrowserLink();
    const res = await current.send({ kind: "end" }).catch(() => null);
    void res?.body?.cancel().catch(() => {});
  }

  async #callBoxAgent(client: BoxClient, url: string, token: BoxToken, req: BoxAgentRequest, claim: Claim, trigger: NoticeTrigger, stop?: AbortSignal): Promise<BoxReply> {
    const browser = client.browser;
    const origin = browserOrigin(this.#deps.publicUrl, this.env.DEV_MODE === "1");
    if (!browser || !origin || trigger !== "answer" || req.ephemeral || !req.web) return client.agent(url, token, req, { stop });

    const person = this.#agent();
    const id = browserSecret();
    const live = () => claim.live() && !this.#erasure() && this.#store.agent()?.status === "active";
    const held: { current: ActiveBrowser | null } = { current: null };
    const deliver = async (text: string, link?: string): Promise<boolean> => {
      if (!live()) return false;
      const delivery = await this.#deps.channels[person.identity.channel].deliver({
        id: crypto.randomUUID() as OutboxId, to: person.identity, texts: [link ? text + "\n" + link : text], intent: "requested",
      }, this.#deps.clock.now(), live).catch(() => null);
      if (delivery?.kind !== "sent") return false;
      if (person.identity.channel === "dev" && this.env.DEV_MODE === "1") this.#devBrowserNotice = { text, ...(link ? { url: link } : {}) };
      return true;
    };
    const english = person.language !== "th";
    this.#devBrowserNotice = undefined;
    const takeover = {
    id,
    offer: async () => {
      if (held.current) return;
      const invitation = browserSecret();
      const current: ActiveBrowser = {
        session: new BrowserTakeover(person.key, invitation, this.#deps.clock.now()),
        live,
        send: (op) => browser(url, token, id, op),
      };
      this.#browser = held.current = current;
      if (!await deliver(
        english ? "I’m waiting for you to take over the browser. Open this link within 10 minutes. Send /browser stop here to end it." : "ฉันรอให้คุณช่วยใช้งานเบราว์เซอร์ เปิดลิงก์นี้ภายใน 10 นาที หากต้องการหยุด ให้ส่ง /browser stop ในแชตนี้",
        `${origin}/browser/${this.ctx.id}#${invitation}`,
      )) await this.#endBrowser(current);
    },
    ended: async (timedOut) => {
      const current = held.current;
      if (current) {
        current.session.close();
        this.#clearDevBrowserLink();
        if (timedOut && !current.session.opened) await deliver(
          english ? "The browser link expired before it was opened." : "ลิงก์เข้าเบราว์เซอร์หมดอายุก่อนถูกเปิด",
        );
      }
    },
    } satisfies BoxBrowserObserver;
    try {
      return await client.agent(url, token, req, { stop, takeover });
    } finally {
      const current = held.current;
      if (current !== null && this.#browser === current) {
        current.session.close();
        this.#browser = null;
        this.#clearDevBrowserLink();
      }
    }
  }

  #clearDevBrowserLink(): void {
    if (this.#devBrowserNotice?.url) this.#devBrowserNotice = undefined;
  }

  #commit(
    commit: TurnCommit,
    view: TurnView,
    agent: AgentKey,
    call: TurnCall,
    box: Box | null = null,
    extraLogs: readonly LogRow[] = [],
    seen: BoxSessionSeen | null = null,
    draft?: { readonly write: NewOutsideWrite; readonly approval: NewOutsideApproval },
  ): void {
    const now = this.#deps.clock.now();
    const logs = logsForTurn({ agent, commit, view, call, startedAt: view.now, now });
    const committed = this.#store.commitTurn(commit, logs.concat(extraLogs), now, box, seen, draft);
    if (committed && commit.outcome === "model_failed" && call.kind === "served" && call.rejection !== null) {
      modelAnswerRejected(logs[0].id, call.rejection);
    }
  }

  async #admission(view: TurnView, a: AgentRow): Promise<void> {
    const billing = this.#deps.billing.config;
    const consent = consentIn(view.batch);
    const trialEndsAt = billing.on && consent && (this.#store.plan()?.trialEndsAt ?? null) === null ? trialEnd(consent.at, billing.rules) : null;
    const admission = { ...view, privacyUrl: this.#deps.privacyUrl, trialEndsAt };
    let step: AdmissionStep = this.#deps.admission === "open" ? planOpenAdmission(admission) : planAdmission(admission, null);
    if (step.kind !== "commit") {
      const now = this.#deps.clock.now();
      if (step.kind === "check" && this.#store.rateLimited("invite", now, 60 * 60_000, ADMISSION.inviteChecksPerHour)) {
        const unchanged = { next: view.admission, change: null, ensureCheckin: null, trialEndsAt: null };
        return this.#commit(planWithoutModel(view, { kind: "admission", commit: unchanged, text: null, consent: false }), view, a.key, { kind: "none" });
      }
      let answer: AdmissionAnswer;
      try {
        answer =
          step.kind === "check"
            ? { kind: "checked", check: await this.#deps.ledger.checkInvite({ code: step.code, agent: a.key, caps: ADMISSION.caps }) }
            : { kind: "claimed", seat: await this.#deps.ledger.claimSeat({ agent: a.key, code: step.code, channel: a.identity.channel, at: now, caps: ADMISSION.caps }) };
      } catch {
        diagnostic("admission_failed");
        return this.#admissionUnavailable(view, a.key);
      }
      step = planAdmission(admission, answer);
      if (step.kind !== "commit") throw new Error(`planAdmission asked D1 twice: ${step.kind}`);
    }
    const why = { kind: "admission", commit: step.commit, text: step.text, consent: step.consent } as const;
    this.#commit(planWithoutModel(view, why), view, a.key, { kind: "none" });
  }

  #admissionUnavailable(view: TurnView, agent: AgentKey): void {
    const now = this.#deps.clock.now();
    const attempts = Math.max(...view.batch.items.map((i) => i.attempts));
    if (attempts >= TURN.maxModelAttempts) {
      const unchanged = { next: view.admission, change: null, ensureCheckin: null, trialEndsAt: null };
      const why = { kind: "admission", commit: unchanged, text: NOTICES[view.language].billingBusy, consent: false } as const;
      return this.#commit(planWithoutModel(view, why), view, agent, { kind: "none" });
    }
    const keys = view.batch.items.map((i) => i.key);
    this.#store.releaseBatch(keys, (now + MODEL_RETRY_BASE_MS * 2 ** (attempts - 1)) as EpochMs, [], now);
  }

  async #command(command: Exclude<Command, { kind: "memory" | "memory_next" | "claude_remove" | "export" | "withheld_secret" }>, view: TurnView, a: AgentRow, claim: Claim, stop?: AbortSignal): Promise<void> {
    const agent = a.key;
    if (this.#deps.admission === "beta" && (command.kind === "invite" || command.kind === "join")) return this.#betaCommand(command, view, agent);
    switch (command.kind) {
      case "connection_checkins": {
        if (this.env.CONNECTED_ACCOUNTS === "1") this.ctx.storage.kv.put(CONNECTED_CHECKINS, command.on);
        const thai = view.language === "th";
        const text = this.env.CONNECTED_ACCOUNTS !== "1"
          ? this.#connections.list().length > 0 ? mailOffLine(view.language) : (thai ? "ตอนนี้ยังเชื่อมต่อปฏิทินไม่ได้ค่ะ" : "Calendar connections are unavailable.")
          : command.on ? (thai ? "จะรวมปฏิทินในข้อความเช็กอินค่ะ" : "I’ll include your calendar in daily check-ins.")
          : (thai ? "จะไม่เปิดปฏิทินตอนเช็กอินแล้วค่ะ" : "I’ll leave your calendar out of daily check-ins.");
        return this.#reply(view, agent, text);
      }
      case "connections": {
        const thai = view.language === "th";
        const keys = this.#deps.keys;
        const on = this.env.CONNECTED_ACCOUNTS === "1";
        const stored = on ? [] : this.#connections.list();
        if (on ? !keys.on : stored.length === 0) {
          return this.#reply(view, agent, thai ? "ตอนนี้ยังเชื่อมต่ออีเมลหรือปฏิทินไม่ได้ค่ะ" : "Mail and calendar connections are unavailable.");
        }
        let link: string | null = null;
        if (keys.on) {
          const now = this.#deps.clock.now();
          const t = await issueTicket(connectionTicketSecrets(keys.secrets).current, this.ctx.id.toString(), (now + KEY_TICKET_MS) as EpochMs);
          if (this.#erasure() || !mayspend(this.#store.admission())) return;
          this.#connections.issueTicket(t.nonceHash, t.expiresAt, now);
          link = `${keys.publicUrl}/accounts#t=${t.token}&l=${view.language}`;
        }
        if (!on) {
          const off = mailOffAccounts(stored, link, view.language);
          return this.#reply(view, agent, off.text, off.note);
        }
        const linkText = thai ? "จัดการบัญชีอีเมลและปฏิทิน" : "Manage your mail and calendar accounts";
        const note = thai ? "แสดงรายการบัญชีและส่งลิงก์ตั้งค่าแล้วค่ะ" : "Shared the connected accounts and a setup link.";
        return this.#reply(view, agent, `${linkText}\n${link}`, note);
      }
      case "connection_change":
        return this.#reply(view, agent, command.change !== "revoke" && this.env.CONNECTED_ACCOUNTS !== "1" && this.#connections.list().length > 0
          ? mailOffLine(view.language) : view.language === "th" ? "ไม่พบการเชื่อมต่อนี้ค่ะ" : "That connection is unavailable.");
      case "status":
        return this.#statusCommand(view, agent);
      case "watch_list": {
        const copy = WATCH_COPY[view.language];
        const lines = this.#store.activeWatches(view.now).map(({ key, url }) => `${key} · ${new URL(url).hostname}`);
        return this.#reply(view, agent, lines.length === 0 ? copy.none : [...lines, copy.list].join("\n"), copy.list);
      }
      case "watch_stop": {
        const copy = WATCH_COPY[view.language];
        if (!view.watchKeys?.includes(command.key)) return this.#reply(view, agent, copy.missing);
        const text = copy.stopped(command.key);
        const reply = planWithoutModel(view, { kind: "command", text, note: text });
        return this.#commit({ ...reply, watchStop: command.key }, view, agent, { kind: "none" });
      }
      case "new_conversation":
        return this.#newConversation(view, agent);
      case "stop":
        return this.#reply(view, agent, NOTICES[view.language].nothingRunning);
      case "compact":
        return this.#compactCommand(view, a, claim, stop);
      case "claude":
        return this.#boxCommand(view, agent);
      case "key":
      case "key_remove":
      case "key_cap":
      case "key_backup":
      case "pasted_key":
        return this.#keyCommand(command, view, agent);
      case "feedback":
        return this.#feedback(command.submitted, view, a);
      case "undo":
        return this.#undo(view, agent);
      case "retry":
        return this.#retry(view, agent);
      case "plan":
      case "invite":
      case "join":
      case "leave": {
        const t = NOTICES[view.language];
        if (!this.#deps.billing.config.on && command.kind !== "plan") return this.#reply(view, agent, t.billingOff);
        let reply: { readonly text: string; readonly note: string };
        try {
          reply = await this.#billingCommand(command, view, agent);
        } catch {
          diagnostic("billing_command_failed");
          reply = { text: t.billingBusy, note: t.billingBusy };
        }
        return this.#reply(view, agent, reply.text, reply.note);
      }
      default:
        return assertNever(command);
    }
  }

  #newConversation(view: TurnView, agent: AgentKey): void {
    const text = NOTICES[view.language].newConversation;
    const commit = planWithoutModel(view, { kind: "command", text, note: text });
    this.#commit({ ...commit, restartConversation: true }, view, agent, { kind: "none" });
  }

  async #compactCommand(view: TurnView, a: AgentRow, claim: Claim, stop?: AbortSignal): Promise<void> {
    const agent = a.key;
    const t = NOTICES[view.language];
    const busy = () => {
      const waitMs = this.#store.compactionRetryAt() - this.#deps.clock.now();
      return t.compactBusy(Math.max(1, Math.ceil(waitMs / 60_000)));
    };
    const input = this.#store.compactionInput(true);
    if (input.turnCount === 0) return this.#reply(view, agent, t.compactEmpty);
    const person = await this.#planNow(agent, view.now);
    if (person.kind === "lapsed") return this.#reply(view, agent, busy());

    try {
      if (!(await this.#compactStep(person, "asked", claim, "answer", true, stop))) return this.#reply(view, agent, busy());
    } catch {
      diagnostic("turn_compaction_failed");
      return this.#reply(view, agent, busy());
    }
    return this.#reply(view, agent, t.compacted);
  }

  #exportCommand(view: TurnView, a: AgentRow): void {
    const t = NOTICES[view.language];
    const telegram = a.identity.channel === "telegram";
    if (!telegram && this.#deps.publicUrl === null) return this.#reply(view, a.key, t.exportUnavailable);
    const text = telegram ? t.exportFileReady : t.exportReady(EXPORT_LINK_REMOVED);
    const commit = planWithoutModel(view, { kind: "command", text, note: text });
    const outbound = commit.outbound && { ...commit.outbound, exportRequested: true as const };
    this.#commit({ ...commit, outbound }, view, a.key, { kind: "none" });
  }

  async approveAttachment(id: OutboxId, nonce: string): Promise<"stale"> {
    if (!this.#erasure() && this.#store.claim() && this.#store.agent()?.status === "active") {
      this.#store.approveFileDownload(id, nonce, this.#deps.clock.now());
    }
    return "stale";
  }

  async downloadAttachment(id: OutboxId, nonce: string): Promise<StoredAttachment | null> {
    if (this.#erasure() || !this.#store.claim()) return null;
    return this.#store.takeFileDownload(id, nonce, this.#deps.clock.now());
  }

  async readAttachmentImage(id: OutboxId): Promise<StoredAttachment | null> {
    if (this.#erasure() || !this.#store.claim()) return null;
    const file = this.#store.outboxFile(id, this.#deps.clock.now());
    return file && isImage(file.mimeType) ? file : null;
  }

  async readExport(token: string): Promise<ExportFile | null> {
    const hash = await exportTokenHash(token);
    return this.#store.readExportLink(hash, this.#deps.clock.now());
  }

  #feedback(submitted: boolean, view: TurnView, a: AgentRow): void {
    const t = NOTICES[view.language];
    const item = view.batch.items[0];
    const dayStart = startOfLocalDay(view.now, view.tz);
    const capped = submitted && this.#store.rateLimited("feedback", view.now, view.now - dayStart + 1, ADMISSION.feedbackPerDay);
    const logs: LogRow[] = submitted && !capped ? [
      {
        stream: "feedback",
        id: `${a.key}|${item.key}`,
        agent: a.key,
        channel: a.identity.channel,
        at: item.receivedAt,
        cohort: mayspend(view.admission) ? view.admission.seat.cohort : null,
      },
    ] : [];
    const commit = planWithoutModel(view, { kind: "feedback", text: submitted ? t.feedbackThanks : t.feedbackUsage });
    this.#commit(commit, view, a.key, { kind: "none" }, null, logs);
  }

  #statusCommand(view: TurnView, agent: AgentKey): void {
    const t = NOTICES[view.language];
    const now = this.#deps.clock.now();
    const box = this.#store.box();
    const k = this.#store.key();
    const month = utcMonth(now);
    const text = t.status({
      box: box ? { state: box.state, turns: this.#store.boxTurns(month) } : null,
      key: k
        ? {
            provider: PROVIDERS[k.provider].label,
            model: k.model,
            hint: k.hint,
            spentUsd: usd(this.#store.spend("byok", month).spent),
            capUsd: usd(k.capMicro),
            approximate: !routeFor({ kind: "key", provider: k.provider, model: k.model }, "turn").priced,
            backup: this.#store.claudePlan() ? k.backup : null,
          }
        : null,
    });
    this.#reply(view, agent, text);
  }

  async #keyCommand(command: Extract<Command, { kind: "key" | "key_remove" | "key_cap" | "key_backup" | "pasted_key" }>, view: TurnView, agent: AgentKey): Promise<void> {
    const t = NOTICES[view.language];
    const now = this.#deps.clock.now();
    const k = this.#store.key();
    switch (command.kind) {
      case "pasted_key": {
        const link = await this.#keyLink(view.language);
        return this.#reply(view, agent, t.pastedKey(link), t.pastedKey(link && KEY_LINK_NOTE));
      }
      case "key": {
        const link = await this.#keyLink(view.language);
        if (link === null) return this.#reply(view, agent, t.keysOff);
        const item = view.batch.items[0];
        const logs = [
          onboardingRow({
            id: `${agent}|${item.key}|onboarding:key:started`,
            agent,
            route: "key",
            step: "started",
            language: view.language,
            outcome: "link",
            at: item.receivedAt,
          }),
        ];
        if (!k) return this.#reply(view, agent, t.keyLink(link), t.keyLink(KEY_LINK_NOTE), logs);
        const claudePlan = this.#store.claudePlan();
        const status = (l: string) =>
          [
            t.keyStatus({
              provider: PROVIDERS[k.provider].label,
              model: k.model,
              hint: k.hint,
              spentUsd: usd(this.#store.spend("byok", utcMonth(now)).spent),
              capUsd: usd(k.capMicro),
              approximate: !routeFor({ kind: "key", provider: k.provider, model: k.model }, "turn").priced,
              backup: claudePlan ? k.backup : null,
              link: l,
            }),
            ...(k.health.kind === "resting" ? [t.keyResting] : []),
          ].join("\n");
        return this.#reply(view, agent, status(link), status(KEY_LINK_NOTE), logs);
      }
      case "key_remove":
        return this.#reply(view, agent, this.#store.removeKey(k?.revision ?? null) ? t.keyRemoved : t.noKey);
      case "key_cap": {
        if (!k) return this.#reply(view, agent, t.noKey);
        if (command.usd < OWN_CAP_RANGE_USD.min || command.usd > OWN_CAP_RANGE_USD.max) {
          return this.#reply(view, agent, t.keyCapRange(OWN_CAP_RANGE_USD.min.toFixed(2), OWN_CAP_RANGE_USD.max.toFixed(2)));
        }
        const micro = Math.round(command.usd * 1_000_000) as MicroUsd;
        this.#store.setKeyCap(micro, k.revision);
        return this.#reply(view, agent, t.keyCapSet(usd(micro)));
      }
      case "key_backup":
        if (this.#store.setBackup(command.on, now, k?.revision ?? null) !== "set") return this.#reply(view, agent, t.noKey);
        return this.#reply(view, agent, command.on ? t.backupOn : t.backupOff);
      default:
        return assertNever(command);
    }
  }

  /** A tap on the backup question counts only for the key it asked about. */
  #backupTap(revision: number | null, view: TurnView, agent: AgentKey): void {
    const t = NOTICES[view.language];
    const set = this.#store.setBackup(true, this.#deps.clock.now(), revision);
    return this.#reply(view, agent, set === "set" ? t.backupOn : set === "stale" ? t.backupStale : t.noKey);
  }

  async #betaCommand(command: Extract<Command, { kind: "invite" | "join" }>, view: TurnView, agent: AgentKey): Promise<void> {
    const t = NOTICES[view.language];
    if (command.kind === "join") return this.#reply(view, agent, t.alreadyIn);
    const now = this.#deps.clock.now();
    try {
      for (let tries = 0; tries < 3; tries++) {
        const code = newInviteCode();
        const r = await this.#deps.ledger.issueInvite({ issuer: agent, code, at: now, max: ADMISSION.invitesPerPerson });
        if (r === "issued") return this.#reply(view, agent, t.betaInvite(code), t.betaInvite("<code>"));
        if (r === "limit") return this.#reply(view, agent, t.inviteLimit(ADMISSION.invitesPerPerson));
        if (r === "not_enrolled") return this.#reply(view, agent, t.inviteNotEnrolled);
      }
    } catch {
      diagnostic("invite_failed");
    }
    return this.#reply(view, agent, t.billingBusy);
  }

  #undo(view: TurnView, agent: AgentKey): void {
    const t = NOTICES[view.language];
    const undone = this.#store.undoLatest(view.now);
    const text = undone.kind === "none" ? t.undoNone : t.undoReport(undone.cancelled, undone.restored, undone.notes);
    this.#reply(view, agent, text);
  }

  #retry(view: TurnView, agent: AgentKey): void {
    if (this.#store.retryLastMessage(view.now)) {
      this.#commit(planWithoutModel(view, { kind: "ignored" }), view, agent, { kind: "none" });
      return;
    }
    this.#reply(view, agent, NOTICES[view.language].retryNone);
  }

  #reply(view: TurnView, agent: AgentKey, text: string, note: string = text, logs: readonly LogRow[] = []): void {
    this.#commit(planWithoutModel(view, { kind: "command", text, note }), view, agent, { kind: "none" }, null, logs);
  }

  async #standingNow(agent: AgentKey): Promise<{ readonly plan: Plan; readonly standing: Standing }> {
    const { config, store } = this.#deps.billing;
    const now = this.#deps.clock.now();
    const standing = config.on ? await store.standing(agent, now) : NO_STANDING;
    this.#store.applyStanding(standing, null, now, "background");
    return { plan: this.#plan(now), standing };
  }

  async #billingCommand(
    command: Extract<Command, { kind: "plan" | "invite" | "join" | "leave" }>,
    view: TurnView,
    agent: AgentKey,
  ): Promise<{ readonly text: string; readonly note: string }> {
    const { config, store } = this.#deps.billing;
    const now = this.#deps.clock.now();
    const lang = view.language;
    const t = NOTICES[lang];
    const say = (text: string) => ({ text, note: text });
    switch (command.kind) {
      case "plan": {
        const { plan, standing } = await this.#standingNow(agent);
        const places = plan.kind === "plus" && plan.role === "owner" ? await store.places(agent, now) : null;
        const status = planStatus(plan, now, places, lang);
        if (config.on && standing.own) return this.#manageLink(status, standing.own.id, lang);
        if (!config.on || (plan.kind !== "trial" && plan.kind !== "lapsed")) return say(status);
        const links = await this.#checkoutLinks(agent, view.batch.items[0].key);
        if (!links) return say(`${status}\n${t.noLinks}`);
        const choices = planChoices(config.rules, offeredPlans(config.stripe), links, lang);
        return { text: `${status}\n${choices.text}`, note: `${status}\n${choices.note}` };
      }
      case "invite": {
        const code = newInviteCode();
        const r = await store.invite(agent, code, now, (now + INVITE_FOR_MS) as EpochMs);
        if (r.kind === "created") return { text: t.invite(code), note: t.invite("<code>") };
        return say(r.kind === "full" ? t.inviteFull(r.seats) : t.inviteNotOwner);
      }
      case "join": {
        const r = await store.join(command.code, agent, now);
        if (r === "joined") await this.#standingNow(agent);
        return say(t.join[r]);
      }
      case "leave": {
        const closed = await store.leave(agent, now);
        if (!closed && !this.#store.plan()?.seat) return say(t.notSeated);
        const { plan } = await this.#standingNow(agent);
        return say(`${t.left}\n${plan.kind === "lapsed" ? t.lapsed : planStatus(plan, now, null, lang)}`);
      }
      default:
        return assertNever(command);
    }
  }

  async #manageLink(status: string, id: SubscriptionId, lang: Language): Promise<{ readonly text: string; readonly note: string }> {
    const t = NOTICES[lang];
    const { store, stripe } = this.#deps.billing;
    const customer = await store.customer(id);
    const portal = stripe && customer ? await stripe.portal(customer) : null;
    if (!portal?.ok) {
      diagnostic("stripe_portal_failed");
      return { text: `${status}\n${t.noPortal}`, note: `${status}\n${t.noPortal}` };
    }
    return { text: `${status}\n${t.manage(portal.value.url)}`, note: `${status}\n${t.manage(MANAGE_NOTE)}` };
  }

  /**
   * Sessions an earlier /plan handed out are expired first, so at most one set can be paid. A retried turn
   * gets its own sessions back from the idempotency key, so those are left open.
   */
  async #checkoutLinks(agent: AgentKey, key: EventKey): Promise<Links | null> {
    const stripe = this.#deps.billing.stripe;
    if (!stripe) return null;
    const stale = this.#store.openCheckouts().filter((c) => c.eventKey !== key);
    const expiries = await Promise.all(stale.map(async (c) => ({ id: c.id, result: await stripe.expireCheckout(c.id) })));
    let expired = true;
    for (const { id, result } of expiries) {
      if (!result.ok) {
        diagnostic("stripe_checkout_expiry_failed");
        expired = false;
      } else if (result.value === "expired" || !this.#deps.firstContactConsent) {
        this.#store.checkoutClosed(id);
      }
    }
    if (!expired || this.#erasure()) return null;

    const plans = this.#deps.billing.config.on ? offeredPlans(this.#deps.billing.config.stripe) : [];
    const results = await Promise.all(
      plans.map(async (plan) => ({ plan, result: await stripe.checkout({ agent, plan, idempotencyKey: `${agent}|${key}|${plan}` }) })),
    );
    const now = this.#deps.clock.now();
    const links: Partial<Record<PaidPlan, string>> = {};
    for (const { plan, result } of results) {
      if (!result.ok) {
        diagnostic("stripe_checkout_failed");
        continue;
      }
      this.#store.checkoutOpened(result.value.id, key, now);
      links[plan] = result.value.url;
    }
    return plans.every((p) => links[p]) ? links : null;
  }

  async #boxCommand(view: TurnView, agent: AgentKey): Promise<void> {
    const deps = this.#deps.box;
    if (!boxServes(deps, agent)) return this.#boxReply(view, agent, null, { box: null, say: "unavailable" });
    if (!planAllowsBox(this.#plan(view.now).kind)) return this.#boxReply(view, agent, null, { box: null, say: "not_in_plan" });
    const current = this.#store.box();
    if (current?.state === "signed_out") {
      const health = await deps.client.health(current.url, await boxToken(deps.secret, current.name, current.setup));
      if (health.kind === "up" && health.signedIn) return this.#boxReply(view, agent, deps, onConnected(current, this.#deps.clock.now()));
    }
    const now = this.#deps.clock.now();
    if (current) return this.#boxReply(view, agent, deps, onCommand(current, now));

    const name = await deps.host.nameFor(agent);
    let claim: "granted" | "full";
    try {
      claim = await this.#deps.ledger.claimBox({ agent, name, host: deps.host.kind, at: now, max: deps.maxBoxes });
    } catch {
      diagnostic("box_claim_failed");
      return this.#boxReply(view, agent, null, { box: null, say: "busy" });
    }
    if (claim === "full") return this.#boxReply(view, agent, deps, { box: null, say: "full" });
    const setup = deps.host.kind === "static" ? null : newBoxSetup();
    return this.#boxReply(view, agent, deps, { box: newBox(name, deps.host.kind, deps.host.urlOf(name), setup, deps.host.image, now), say: "setting_up" });
  }

  /** The person takes their plan away: its box is removed, if there is one, and from then on their key needs no yes. */
  #claudeRemove(view: TurnView, agent: AgentKey): void {
    this.ctx.storage.transactionSync(() => {
      this.#store.forgetClaudePlan();
      const current = this.#store.box();
      const t = current ? onRemove(current, this.#deps.clock.now()) : { box: null, say: "removed" as const };
      const say = t.say === "removed" && view.admission.state === "removed" ? "removed_after_beta" : t.say;
      const m = boxMessage(say, view.language, null);
      this.#commit(planWithoutModel(view, { kind: "command", text: m.text, note: m.note }), view, agent, { kind: "none" }, t.box);
      if (current?.host === "fly" && current.state === "provisioning" && this.#store.box()?.state === "reclaiming") {
        this.#saveNeverServedRetirement(current);
      }
    });
  }

  async #boxReply(view: TurnView, agent: AgentKey, deps: BoxDeps | null, t: { readonly box: Box | null; readonly say: BoxSay }): Promise<void> {
    const message = deps && t.box ? await this.#boxMessage(deps, t.box, t.say) : boxMessage(t.say, view.language, null);
    const commit = planWithoutModel(view, { kind: "command", text: message.text, note: message.note });
    const now = this.#deps.clock.now();
    const item = view.batch.items[0];
    const before = this.#store.box();
    const logs: LogRow[] = [];
    if (t.box && (t.say === "setting_up" || t.say === "link")) {
      logs.push(onboardingRow({
        id: `${agent}|${item.key}|onboarding:claude:started`,
        agent,
        route: "claude",
        step: "started",
        language: view.language,
        outcome: t.say,
        at: item.receivedAt,
      }));
    }
    if (t.box?.state === "signed_in" && before?.state !== "signed_in") {
      logs.push(onboardingRow({ id: `${agent}|onboarding:claude:saved|${now}`, agent, route: "claude", step: "saved", language: view.language, outcome: "connected", at: now }));
    }
    this.#commit(commit, view, agent, { kind: "none" }, t.box, logs);
    this.#askBackupIfDue(now, "answer");
  }

  async #boxMessage(deps: BoxDeps, box: Box, say: BoxSay): Promise<{ readonly text: string; readonly note: string }> {
    const a = this.#agent();
    if (say === "retiring" && box.retireAt !== null) return boxMessage(say, a.language, null, longDate(box.retireAt, a.tz, a.language));
    if (!needsLink(say)) return boxMessage(say, a.language, null);
    const exp = (this.#deps.clock.now() + BOX.ticketForMs) as EpochMs;
    const ticket = await signinTicket(await boxToken(deps.secret, box.name, box.setup), exp);
    return boxMessage(say, a.language, signinUrl(box.url, ticket));
  }

  async #outboxMessage(deps: BoxDeps, box: Box, say: BoxSay | null): Promise<NoteMessage | null> {
    if (say === null) return null;
    const m = await this.#boxMessage(deps, box, say);
    return { texts: [m.text], note: m.note };
  }

  async #stepBox(): Promise<void> {
    await this.#advanceBox();
    this.#askBackupIfDue(this.#deps.clock.now(), "background");
  }

  async #advanceBox(): Promise<void> {
    if (this.#erasure()) return;
    const deps = this.#deps.box;
    const box = this.#store.box();
    if (!box) return;
    if (box.state !== "reclaiming" || box.reason !== "removed") {
      if (!deps || !mayspend(this.#store.admission())) return;
      const now = this.#deps.clock.now();
      const planned = onPlan(box, !this.#deps.billing.config.on || planAllowsBox(this.#plan(now).kind), now);
      const current = deps.host.image !== null && planned.box.image !== deps.host.image ? needsEnsure(planned.box, now) : planned.box;
      if (current !== box) this.#store.applyBox(current, await this.#outboxMessage(deps, current, planned.say), [], now, "background");
    }
    for (let i = 0; i < BOX_STEPS_PER_DRAIN; i++) {
      if (this.#erasure()) return;
      const stored = this.#store.box();
      const step = stored && beginStep(stored, this.#deps.clock.now());
      if (!step) return;
      if (step.kind === "reclaim") {
        this.#saveBoxStep(step.box, null);
        await this.#reclaim(step.box);
        return;
      }
      if (!deps) return;
      this.#store.applyBox(step.box, null, [], this.#deps.clock.now(), "background");
      if (step.kind === "ensure") {
        await this.#ensure(deps, step);
        continue;
      }
      const probe = await this.#probe(deps, step);
      const t = afterProbe(step, probe, this.#deps.clock.now());
      this.#saveBoxStep(t.box, await this.#outboxMessage(deps, t.box, t.say));
    }
  }

  #saveBoxStep(box: Box, message: NoteMessage | null): void {
    const now = this.#deps.clock.now();
    const before = this.#store.box();
    const a = this.#agent();
    const logs = box.state === "signed_in" && before?.state !== "signed_in"
      ? [onboardingRow({ id: `${a.key}|onboarding:claude:saved|${now}`, agent: a.key, route: "claude", step: "saved", language: a.language, outcome: "connected", at: now })]
      : [];
    if (box.state !== "reclaiming" || box.reason !== "failed") {
      this.#store.applyBox(box, message, logs, now, "background");
      return;
    }
    this.ctx.storage.transactionSync(() => {
      this.#saveNeverServedRetirement(box);
      this.#store.applyBox(box, message, logs, now, "background");
    });
  }

  /**
   * A box with its own setup key opens only with a link sent for that setup, and none is sent before its setup
   * succeeds, so one still in setup never served the person. A box from before setups has its name's key, which a
   * still-live link sent for an earlier box of that name also opens.
   */
  #saveNeverServedRetirement(box: Box): void {
    if (box.setup === null || this.ctx.storage.kv.get<EraseBox>(BOX_RETIREMENT) !== undefined) return;
    this.ctx.storage.kv.put(BOX_RETIREMENT, this.#resolveAccountBox(this.#agent().key, {
      name: box.name, host: box.host, url: box.url, setup: box.setup, incarnation: this.#store.boxVolume(), neverServed: true,
    }));
  }

  async #reclaim(box: Extract<Box, { state: "reclaiming" }>): Promise<void> {
    const { key: person, language } = this.#agent();
    const deps = this.#deps.box;
    const sharedDevBox = box.reason !== "removed" && box.host === "static" && deps?.host.kind === "static" && deps.onlyFor === null;
    if (!sharedDevBox) {
      const epoch = (this.#store.forget().epoch + 1) as ForgetEpoch;
      let progress = this.ctx.storage.kv.get<EraseBox>(BOX_RETIREMENT) ?? this.#resolveAccountBox(person, {
        name: box.name, host: box.host, url: box.url, setup: box.setup, incarnation: this.#store.boxVolume(),
      });
      while ("box" in progress) {
        this.ctx.storage.kv.put(BOX_RETIREMENT, progress);
        const next = await this.#retireBoxStep({ person, epoch, box: progress });
        if (next === progress || next.kind === "relocate") {
          this.ctx.storage.kv.put(BOX_RETIREMENT, next);
          return diagnostic("box_reclaim_failed");
        }
        progress = next;
      }
      this.ctx.storage.kv.put(BOX_RETIREMENT, progress);
    }
    await this.#deps.ledger.releaseBox(person, this.#deps.clock.now());
    const notice = mayspend(this.#store.admission()) ? goneMessage(box, language) : null;
    this.ctx.storage.transactionSync(() => {
      this.#store.removeBox(box.name, notice && { texts: [notice.text], note: notice.note }, this.#deps.clock.now(), "background");
      this.ctx.storage.kv.delete(BOX_RETIREMENT);
    });
    if (box.reason !== "removed") this.#askBackupIfDue(this.#deps.clock.now(), "background", true);
  }

  async #ensure(deps: BoxDeps, step: EnsureStep): Promise<void> {
    const ensured = await deps.host.ensure(step.box.name, await boxToken(deps.secret, step.box.name, step.box.setup));
    if (!ensured.ok) return diagnostic("box_ensure_failed");
    this.#store.applyBox(afterEnsure(step, deps.host.image), null, [], this.#deps.clock.now(), "background");
    this.#store.setBoxVolume(step.box.name, null);
  }

  async #probe(deps: BoxDeps, step: ProbeStep): Promise<Probe> {
    const token = await boxToken(deps.secret, step.box.name, step.box.setup);
    if (step.kind === "provision") {
      const ensured = await deps.host.ensure(step.box.name, token);
      if (!ensured.ok) return { kind: "down", retryable: ensured.retryable, detail: ensured.detail };
    }
    const health = await deps.client.health(step.box.url, token);
    if (health.kind === "up") this.#store.setBoxVolume(step.box.name, health.box ?? "");
    return health.kind === "unavailable" ? { kind: "down", retryable: true, detail: health.detail } : health;
  }

  /** True only when the consented backup key is currently healthy and has unspent cap room. */
  #backupKeyCanServe(now: EpochMs, purpose: CallPurpose): boolean {
    const key = this.#store.key();
    if (!key?.backup || key.health.kind !== "ok") return false;
    const route = routeFor({ kind: "key", provider: key.provider, model: key.model }, purpose);
    return fits(this.#store.spend("byok", utcMonth(now)), estimate(route, route.promptBytes), key.capMicro);
  }

  /**
   * Every request names the box's volume, read once from /health, and the epoch of the work that sends it, so an image
   * with erase refuses work from before its last erase. The claim is checked again after each await, right before a fetch.
   */
  async #onBox(
    purpose: CallPurpose,
    claim: Claim,
    send: (client: BoxClient, url: string, token: BoxToken, at: BoxAt | undefined, sessionOwner: string) => Promise<BoxReply>,
    noticeTrigger: NoticeTrigger,
  ): Promise<BoxAnswer> {
    const deps = this.#deps.box;
    const box = this.#store.box();
    const agent = this.#agent().key;
    if (!boxServes(deps, agent) || box?.state !== "signed_in") return { kind: "moved_on", transient: false, told: false };
    const startedAt = this.#deps.clock.now();
    if (startedAt < this.#skipBoxUntil && this.#backupKeyCanServe(startedAt, purpose)) return { kind: "moved_on", transient: true, told: false };
    const token = await boxToken(deps.secret, box.name, box.setup);
    const sessionOwner = await boxSessionOwner(deps.secret, agent);
    let volume = this.#store.boxVolume();
    if (volume === null) {
      if (!claim.live()) return { kind: "fenced" };
      const health = await deps.client.health(box.url, token);
      if (health.kind === "up") this.#store.setBoxVolume(box.name, (volume = health.box ?? ""));
    }
    if (!claim.live()) return { kind: "fenced" };
    const res = await send(deps.client, box.url, token, volume ? { box: volume, epoch: claim.epoch } : undefined, sessionOwner);
    const now = this.#deps.clock.now();
    const missed = (status: "rejected" | "unavailable"): LogRow =>
      modelCallRow({ id: crypto.randomUUID(), agent, purpose, backend: "box", status, estimate: NO_COST, cost: NO_COST, usage: null, at: now });
    switch (res.kind) {
      case "reply":
        return { kind: "reply", reply: res.reply, session: res.session };
      case "signed_out": {
        const t = onSignedOut(box, now, this.#store.key()?.backup === true);
        const message = await this.#outboxMessage(deps, t.box, t.say);
        this.#store.applyBox(t.box, claim.live() ? message : null, [missed("rejected")], now, noticeTrigger);
        return { kind: "moved_on", transient: false, told: true };
      }
      case "stale":
        this.#store.setBoxVolume(box.name, null);
        this.#store.appendLogs([missed("rejected")], now);
        return { kind: "moved_on", transient: true, told: false };
      case "unauthorized":
        this.#store.applyBox(needsEnsure(box, now), null, [missed("rejected")], now, noticeTrigger);
        return { kind: "moved_on", transient: true, told: false };
      case "stopped":
        return { kind: "fenced" };
      case "unavailable":
        diagnostic("box_unavailable");
        if (this.#backupKeyCanServe(now, purpose)) this.#skipBoxUntil = now + BOX.skipAfterUnavailableMs;
        this.#store.appendLogs([missed("unavailable")], now);
        return { kind: "moved_on", transient: true, told: false };
      case "no_files":
        this.#store.appendLogs([missed("rejected")], now);
        return { kind: "no_files" };
      default:
        return assertNever(res);
    }
  }

  #commitPoison(batch: Batch): void {
    const a = this.#agent();
    const view = this.#view(batch, a);
    if (contactRequiresConsent(batch.items[0].event) && this.#consentOutdated(view.admission, a.identity.channel)) {
      return this.#reconsent(view, a, null);
    }
    this.#commit(planWithoutModel(view, { kind: "poison" }), view, a.key, { kind: "none" });
  }

  #modelUnavailable(view: TurnView, agent: AgentKey): void {
    const now = this.#deps.clock.now();
    const attempts = Math.max(...view.batch.items.map((i) => i.attempts));
    const requested = intentOf(view.batch.items[0].event) === "requested";
    if (attempts >= (requested ? TURN.maxRequestedModelAttempts : TURN.maxModelAttempts)) {
      return this.#commit(planWithoutModel(view, { kind: "model_failed" }), view, agent, { kind: "none" });
    }
    const keys = view.batch.items.map((i) => i.key);
    this.#store.releaseBatch(keys, (now + MODEL_RETRY_BASE_MS * 2 ** (attempts - 1)) as EpochMs, [], now);
  }

  /** While a forget is open, only its own messages go out, each under the epoch it was written in. */
  async #deliverReady(): Promise<void> {
    const claim = this.#store.claim();
    for (const row of this.#store.readyOutbox(this.#deps.clock.now(), DELIVERY_BATCH)) {
      const epoch = row.epoch;
      const gate = epoch !== null ? { epoch, live: () => this.#store.forget().epoch === epoch } : claim;
      if (gate) await this.#deliver(row, gate);
    }
  }

  async #deliver(row: OutboxRow, claim: Claim): Promise<void> {
    const now = this.#deps.clock.now();
    const a = this.#agent();
    const unaskedLog = (status: UnaskedStatus, day: OutboxRow["admittedDay"]): LogRow[] =>
      row.intent === "unasked"
        ? [
            {
              stream: "unasked",
              id: row.id,
              agent: a.key,
              triggerKind: row.triggerKind as AgentEventKind,
              status,
              day,
              at: now,
              taskId: row.taskId === null ? null : globalTaskId(a.key, row.taskId),
              purpose: row.purpose ?? "unlinked",
            },
          ]
        : [];

    if (row.privacy === null && row.saved === null && !row.replyOnly && !mayspend(this.#store.admission())) return this.#store.drop(row.id, "removed", now, unaskedLog("dropped_removed", null), "pending");
    if (row.attempts >= MAX_DELIVERY_ATTEMPTS) return this.#store.drop(row.id, "failed", now, unaskedLog("failed", row.admittedDay), "pending");
    if (a.status === "blocked") return this.#store.drop(row.id, "blocked", now, unaskedLog("dropped_blocked", null), "pending");
    if (row.privacy === "receipt" && row.inDoubt && row.to.channel === "telegram") return this.#store.drop(row.id, "failed", now, [], "pending");

    if (row.triggerKind === "background") {
      const until = quietUntil(now, a.tz);
      if (until !== null) return this.#store.reschedule(row.id, until, "pending");
    }

    let day = row.admittedDay;
    if (row.intent === "unasked") {
      const verdict = admitUnasked({
        now,
        tz: a.tz,
        admittedDay: day,
        sentToday: this.#store.unaskedAdmitted(localDate(now, a.tz)),
        dailyBudget: OUTREACH.dailyUnaskedBudget,
        status: a.status,
        inQuotaReserve: row.to.channel === "line" && inLineReserve(await this.#lineQuota(), now),
        allowQuiet: row.triggerKind === "checkin",
      });
      switch (verdict.verdict) {
        case "defer":
          return this.#store.reschedule(row.id, verdict.until, "pending");
        case "drop":
          return this.#store.drop(row.id, verdict.reason, now, unaskedLog(DROPPED[verdict.reason], null), "pending");
        case "send":
          day = verdict.day;
          break;
        default:
          return assertNever(verdict);
      }
    }

    const page = row.saved === null ? null : this.#store.savedPage(row.saved, a, row.privacy === "page");
    let texts: OutboundMessage["texts"] | null = page ? [page.text] : row.saved === null ? row.texts : null;
    if (texts === null) return this.#store.drop(row.id, "failed", now, [], "pending");
    const routineAt = row.routine ? this.#deps.clock.now() : null;
    if (routineAt !== null && this.#store.routineSendsInLastDay(routineAt) >= OUTREACH.dailyRoutineBudget) {
      diagnostic("routine_delivery_budget");
      return this.#store.drop(row.id, "budget", routineAt, unaskedLog("dropped_budget", day), "pending");
    }
    if (!this.#store.markSending(row.id, day, claim.epoch, routineAt, row.privacy !== null)) return;
    let document: OutboundMessage["document"];
    let exportExpiresAt: EpochMs | null = null;
    if (row.exportRequested) {
      try {
        if (row.to.channel === "telegram") {
          document = { ...this.#store.exportFile(a, now), mimeType: "application/json" };
        } else {
          const token = newExportToken();
          const hash = await exportTokenHash(token);
          if (!claim.live()) return;
          const createdAt = this.#deps.clock.now();
          const expiresAt = (createdAt + EXPORT_LIFETIME_MS) as EpochMs;
          const link = new URL(`/export/${encodeURIComponent(a.key)}/${token}`, this.#deps.publicUrl ?? undefined);
          this.#store.saveExportLink(hash, this.#store.exportFile(a, createdAt), expiresAt);
          exportExpiresAt = expiresAt;
          texts = [texts[0].replace(EXPORT_LINK_REMOVED, () => link.href), ...texts.slice(1)];
        }
      } catch {
        diagnostic("export_failed");
        texts = [NOTICES[a.language].exportUnavailable];
      }
    }
    const stored = this.#store.outboxFile(row.id, this.#deps.clock.now());
    let file: OutboundMessage["file"];
    if (stored) {
      if (row.to.channel === "line") {
        const { publicUrl, removalSecret } = this.#deps;
        if (publicUrl?.startsWith("https://") && removalSecret) {
          const image = isImage(stored.mimeType);
          const scope = image ? "image" : "download";
          const token = await attachmentToken(removalSecret, this.ctx.id.toString(), row.id, stored.expiresAt, scope);
          const url = new URL(image ? "/file/image/" + token : "/file#" + token, publicUrl).href;
          file = image ? { kind: "image", url, caption: stored.caption }
            : { kind: "link", url, label: a.language === "th" ? "ดาวน์โหลด " + stored.fileName : "Download " + stored.fileName, caption: stored.caption };
        } else {
          texts = [...texts, a.language === "th" ? "ส่งไฟล์นี้ไม่ได้ในขณะนี้" : "I couldn’t send the file right now."];
        }
      } else {
        file = { kind: "upload", file: stored };
      }
    }
    if (!claim.live()) return;
    const delivery = await this.#deps.channels[row.to.channel].deliver({
      ...row, texts, ...(document ? { document } : {}), ...(file ? { file } : {}),
    }, now, claim.live, {
      startPart: row.sentParts.length,
      sent: (position, providerMessageId) => this.#store.markOutboxPartSent(row.id, position, providerMessageId),
      startFile: async () => {
        if (!claim.live() || !this.#store.startFileUpload(row.id, this.#deps.clock.now())) return false;
        await this.ctx.storage.sync();
        return claim.live();
      },
      retryFile: () => this.#store.retryFileUpload(row.id),
    });
    const after = this.#deps.clock.now();
    if (row.routine) this.#store.finishRoutineDelivery(row.id, delivery.kind === "sent" || delivery.kind === "in_doubt" ? after : null);
    switch (delivery.kind) {
      case "sent": {
        if ((page || row.exportRequested || file?.kind === "upload") && claim.live() && row.to.channel === "dev" && this.env.DEV_MODE === "1") {
          this.#devDeliveryTexts.set(row.id, {
            ...(page || row.exportRequested ? { text: texts[0] } : {}),
            ...(file?.kind === "upload" ? { attachment: isImage(file.file.mimeType) ? "image" : "document" } : {}),
            expiresAt: exportExpiresAt,
          });
          if (this.#devDeliveryTexts.size > 50) {
            const oldest = this.#devDeliveryTexts.keys().next();
            if (!oldest.done) this.#devDeliveryTexts.delete(oldest.value);
          }
        }
        const providerMessages = new Map<number, string>();
        row.sentParts.forEach((id, position) => {
          if (id !== null) providerMessages.set(position, id);
        });
        for (const message of delivery.providerMessages ?? []) providerMessages.set(message.position, message.id);
        const references = [...providerMessages.entries()].sort(([a], [b]) => a - b).map(([position, id]) => ({ position, id }));
        return this.#store.markSent(row.id, delivery.via, after, unaskedLog("sent", day), page?.next, references, file?.kind === "image" || file?.kind === "link");
      }
      case "retry":
      case "in_doubt": {
        this.#store.blockUnconfirmedQuote(row.id, after);
        const at = (after + delivery.afterMs) as EpochMs;
        // A receipt that may have gone out isn't sent twice, since Telegram has no idempotency key; /forget status offers it.
        if (row.privacy === "receipt" && (delivery.kind === "in_doubt" || row.to.channel === "telegram")) {
          return this.#store.drop(row.id, "failed", after, [], "sending");
        }
        if (row.attempts + 1 < MAX_DELIVERY_ATTEMPTS) {
          return delivery.kind === "in_doubt" ? this.#store.rescheduleInDoubt(row.id, at) : this.#store.reschedule(row.id, at, "sending");
        }
        diagnostic("delivery_exhausted");
        return this.#store.drop(row.id, "failed", after, unaskedLog("failed", day), "sending", delivery.file === true ? NOTICES[a.language].fileNotDelivered : undefined);
      }
      case "failed":
        diagnostic("delivery_failed");
        return this.#store.drop(row.id, "failed", after, unaskedLog("failed", day), "sending", delivery.file === true ? NOTICES[a.language].fileNotDelivered : undefined);
      case "recipient_gone":
        return this.#store.recipientGone(row.id, after, [
          ...unaskedLog("dropped_blocked", day),
          { stream: "lifecycle", id: `gone:${row.id}`, agent: a.key, change: "block", source: "delivery", at: after },
        ]);
      case "fenced":
        return;
      default:
        return assertNever(delivery);
    }
  }

  /**
   * The open forget's last step: erase the person's box, then complete with its receipt. A box that can't be erased
   * now leaves the forget open, retried with backoff; the person is told it is pending and reminded a few times.
   */
  async #stepForget(): Promise<void> {
    if (this.#erasure()) return;
    const now = this.#deps.clock.now();
    const f = this.#store.forgetOp();
    if (f?.phase === "erase" && f.retryAt !== null && f.retryAt <= now) {
      const erased = await this.#eraseBox(f.epoch);
      if (this.#erasure()) return;
      const after = this.#deps.clock.now();
      if (erased === null) this.#store.erasePending(f.op, after);
      else {
        const a = this.#agent();
        try {
          const checkin = a.checkinLocal === null ? null : checkinWakeup(after, a.tz, a.checkinLocal);
          if (this.#store.completeForget(f.op, erased.volume, this.#backups(), checkin, after)) this.#devDeliveryTexts.clear();
        } catch (err) {
          this.#store.erasePending(f.op, after);
          throw err;
        }
      }
    }
    this.#store.remindIfDue(this.#deps.clock.now());
  }

  /**
   * Erases the person's box under `epoch`; null while it can't be done yet. A box that isn't up, has no erase, or
   * answers for another volume stays pending: only an erase of the volume this Worker knows can complete a forget.
   */
  async #eraseBox(epoch: ForgetEpoch): Promise<{ readonly volume: string | null } | null> {
    const deps = this.#deps.box;
    const box = this.#store.box();
    if (!box) return { volume: null };
    if (!boxServes(deps, this.#agent().key)) return null;
    if (box.state === "provisioning" || box.state === "reclaiming") return null;
    const token = await boxToken(deps.secret, box.name, box.setup);
    let volume = this.#store.boxVolume();
    if (volume === null) {
      const health = await deps.client.health(box.url, token);
      if (health.kind !== "up") return null;
      this.#store.setBoxVolume(box.name, (volume = health.box ?? ""));
    }
    if (volume === "") return null;
    const erased = await deps.client.erase(box.url, token, epoch);
    if (erased.kind !== "erased") {
      diagnostic("box_erase_pending");
      return null;
    }
    if (erased.box !== volume) {
      this.#store.setBoxVolume(box.name, null);
      return null;
    }
    return { volume };
  }

  /** Whether every backup copy at our hosts has a documented expiry within the receipt's window. */
  #backups(): Backups {
    const host = this.#deps.box?.host.kind ?? null;
    const box = this.#store.claudePlan() || this.#store.box() !== null;
    return backupsWithin([HOST_BACKUP_DAYS.durableObject, ...(box && host !== null ? HOST_BACKUP_DAYS[host] : [])]);
  }

  async #lineQuota(): Promise<QuotaReading | null> {
    try {
      return await this.#deps.ledger.lineQuota();
    } catch {
      diagnostic("line_quota_unavailable");
      return null;
    }
  }

  async #compactIfDue(): Promise<void> {
    const a = this.#store.agent();
    const claim = this.#store.claim();
    if (!a || !claim || !mayspend(this.#store.admission())) return;
    const person = this.#plan(this.#deps.clock.now());
    if (person.kind === "lapsed") return;
    await this.#compactStep(person, "due", claim);
  }

  /** One compaction page sized to the smallest budget among the person's lanes. Returns true on commit. */
  async #compactStep(person: Plan, trigger: CompactionTrigger, claim: Claim, noticeTrigger: NoticeTrigger = "background", allTurns = false, stop?: AbortSignal): Promise<boolean> {
    if (this.#store.compactionRetryAt() > this.#deps.clock.now()) return false;
    const budget = this.#access(noticeTrigger).budget("compaction", COMPACTION_SYSTEM, person);
    if (budget === null) return false;
    const plan = planCompaction(this.#store.compactionInput(allTurns), budget, trigger);
    if (!plan) return false;
    let served: Served<"compaction">;
    try {
      served = await this.#access(noticeTrigger).call({ purpose: "compaction", system: COMPACTION_SYSTEM, prompt: plan.prompt, plan: person, claim, ...(stop ? { stop } : {}) });
    } catch (err) {
      this.#store.compactionFailed(this.#deps.clock.now());
      throw err;
    }
    const now = this.#deps.clock.now();
    if (served.kind === "fenced" || !claim.live()) return false;
    if (served.kind === "ok") return this.#store.commitCompaction(compactionCommit(plan, served.value), now, claim.epoch);
    if (served.kind !== "no_access") this.#store.compactionFailed(now);
    return false;
  }

  async #flushLogs(): Promise<void> {
    for (let i = 0; i < LOG_BATCHES_PER_DRAIN; i++) {
      if (this.#erasure()) return;
      const rows = this.#store.pendingLogs(this.#deps.clock.now(), LOG_BATCH);
      if (rows.length === 0) return;
      try {
        await this.#deps.ledger.append(rows);
      } catch {
        diagnostic("ledger_flush_failed");
        return this.#store.logsFailed(this.#deps.clock.now());
      }
      this.#store.logsShipped(rows);
      if (rows.length < LOG_BATCH) return;
    }
  }

  async #rearm(): Promise<void> {
    if (this.#erasure()) return;
    const now = this.#deps.clock.now();
    const catchUp = await this.#catchUpAccess(now);
    if (this.#erasure()) return;
    const r = this.#store.readiness(now, catchUp?.budget ?? null);
    const a = this.#store.agent();
    const held = this.#store.held();
    const fireTimes = a && !held && !r.channelEventWaiting ? r.earliestWakeups.map((w) => fireAt(w, a.tz)) : [];
    if (a?.status === "active" && !held && !r.channelEventWaiting && mayspend(this.#store.admission())) {
      const watchAt = this.#store.nextWatchAt();
      if (watchAt !== null) fireTimes.push(watchAt);
    }
    const box = this.#store.box();
    const retiring = box?.state === "reclaiming" && box.reason === "removed";
    const t = nextAlarm({
      now,
      inboxReadyAt: held ? null : (r.inboxReadyAt ?? (catchUp ? now : null)),
      wakeupFireAt: fireTimes.length > 0 ? (Math.min(...fireTimes) as EpochMs) : null,
      outboxReadyAt: held ? r.privacyReadyAt : r.outboxReadyAt,
      billingAlertAt: this.#billingAlertAt(),
      forgetAt: r.forgetAt,
      logsReadyAt: r.logsReadyAt,
      compactionRetryAt: held ? null : r.compactionRetryAt,
      boxAt: retiring || (this.#deps.box && mayspend(this.#store.admission())) ? r.boxAt : null,
    });
    const challengeTimes = [ERASE_CHALLENGE, START_CHALLENGE]
      .map((key) => this.ctx.storage.kv.get<AccountChallenge>(key)?.expiresAt ?? Infinity);
    const next = Math.min(t ?? Infinity, this.#store.exportExpiresAt() ?? Infinity, this.#store.fileExpiresAt() ?? Infinity, ...challengeTimes);
    if (next === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  async #armNoLaterThan(t: EpochMs): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    const at = Math.max(t, this.#deps.clock.now());
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }
}

const DROPPED: Readonly<Record<Extract<UnaskedVerdict, { verdict: "drop" }>["reason"], UnaskedStatus>> = {
  budget: "dropped_budget",
  blocked: "dropped_blocked",
  quota: "dropped_quota",
};

const usd = (micro: MicroUsd): string => (micro / 1_000_000).toFixed(2);

function contactRequiresConsent(event: AgentEvent): boolean {
  return event.kind === "message" || event.kind === "reaction" || event.kind === "choice" || (event.kind === "lifecycle" && event.change === "follow");
}

function longDate(t: EpochMs, tz: TimeZone, lang: Language): string {
  return new Intl.DateTimeFormat(NOTICES[lang].dateLocale, { day: "numeric", month: "long", year: "numeric", timeZone: tz }).format(t);
}

function boxDeps(c: BoxConfig): BoxDeps | null {
  const f: Fetch = (input, init) => fetch(input, init);
  switch (c.host) {
    case "none":
      return null;
    case "fly":
      return {
        host: flyHost({ ...c.fly, appPrefix: c.appPrefix, secret: c.secret }, f),
        client: boxClient(f),
        secret: c.secret,
        maxBoxes: c.maxBoxes,
        onlyFor: null,
      };
    case "static":
      return {
        host: staticHost({ url: c.staticUrl, appPrefix: c.appPrefix }),
        client: boxClient(f),
        secret: c.secret,
        maxBoxes: c.maxBoxes,
        onlyFor: c.owner,
      };
    default:
      return assertNever(c);
  }
}

function defaultDeps(env: Env): AgentDeps {
  const config = loadConfig(env);
  const ledger = d1Ledger(env.LEDGER);
  return {
    connect: connect((input, init) => fetch(input, init)),
    watchNetwork,
    keys: config.keys,
    removalSecret: config.removalSecret,
    included: config.included,
    ledger,
    channels: makeChannels(config, ledger),
    operatorChat: config.operatorChat,
    clock: { now: () => Date.now() as EpochMs },
    box: boxDeps(config.box),
    billing: {
      config: config.billing,
      store: d1Billing(env.LEDGER),
      stripe: config.billing.on ? stripeApi(config.billing.stripe, config.billing.rules, (input, init) => fetch(input, init)) : null,
    },
    admission: config.admission,
    firstContactConsent: !config.devMode || (config.model.backend === "scripted" && env.DEV_CONSENT === "1"),
    publicUrl: config.publicUrl,
    privacyUrl: config.privacy.url,
  };
}
