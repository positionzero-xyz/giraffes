import {
  CONSENT_VERSION,
  parseInviteCode,
  type Admission,
  type AgentEvent,
  type Cohort,
  type EpochMs,
  type Half,
  type InviteCode,
  type Language,
  type Seat,
  type TimeOfDay,
  type TimeZone,
  type WaitlistReason,
} from "../domain";
import { NOTICES } from "../notices";
import { checkinWakeup, type NewWakeup } from "../policy/schedule";
import { localDate } from "../policy/time";
import { commandText } from "./commands";
import type { Batch } from "./turn";

export const ADMISSION = { caps: { recruit: 40, joiner: 60 }, invitesPerPerson: 5, inviteChecksPerHour: 5, feedbackPerDay: 5 } as const;

/** `beta` admits by invite code and consent; `open` admits anyone who consents. */
export const ADMISSION_MODES = ["beta", "open"] as const;
export type AdmissionMode = (typeof ADMISSION_MODES)[number];

export type InviteCheck = { readonly kind: "ok"; readonly cohort: Cohort; readonly half: Half | null } | { readonly kind: "bad_code" | "used" | "full" };
export type SeatAnswer = { readonly kind: "granted"; readonly seat: Seat } | { readonly kind: "bad_code" | "used" | "full" };

export const STAFF: Seat = { cohort: "staff", half: null, code: null, inviter: null };

export const ADMISSION_CHANGES = ["waitlisted", "consenting", "consented", "removed"] as const;
export type AdmissionChange = (typeof ADMISSION_CHANGES)[number];

export type AdmissionCommit = {
  readonly next: Admission;
  readonly ensureCheckin: NewWakeup | null;
  /** Set when this commit admits the person while billing is on: their trial starts at admission. */
  readonly trialEndsAt: EpochMs | null;
} & (
  | { readonly change: "consented"; readonly consentedAt: EpochMs }
  | { readonly change: Exclude<AdmissionChange, "consented"> | null }
);

export type AdmissionView = {
  readonly now: EpochMs;
  readonly tz: TimeZone;
  readonly language: Language;
  readonly checkinLocal: TimeOfDay | null;
  readonly admission: Admission;
  readonly batch: Batch;
  readonly privacyUrl: string;
  /** Trial end based on the consent tap, when billing is on. */
  readonly trialEndsAt: EpochMs | null;
};

export type AdmissionAnswer = { readonly kind: "checked"; readonly check: InviteCheck } | { readonly kind: "claimed"; readonly seat: SeatAnswer };

export type AdmissionStep =
  | { readonly kind: "check"; readonly code: InviteCode }
  | { readonly kind: "claim"; readonly code: InviteCode }
  | { readonly kind: "commit"; readonly commit: AdmissionCommit; readonly text: string | null; readonly consent: boolean };

const say = (next: Admission, change: Exclude<AdmissionChange, "consented"> | null, text: string | null, consent = false): Extract<AdmissionStep, { kind: "commit" }> => ({
  kind: "commit",
  commit: { next, change, ensureCheckin: null, trialEndsAt: null },
  text,
  consent,
});

const admit = (view: AdmissionView, seat: Seat, at: EpochMs): AdmissionStep => ({
  kind: "commit",
  commit: {
    next: { state: "admitted", seat, at },
    change: "consented",
    consentedAt: at,
    ensureCheckin: view.checkinLocal === null ? null : checkinWakeup(view.now, view.tz, view.checkinLocal),
    trialEndsAt: view.trialEndsAt,
  },
  text: NOTICES[view.language].welcome,
  consent: false,
});

export function consentIn(batch: Batch): { readonly at: EpochMs; readonly invite?: InviteCode } | null {
  for (const { event } of batch.items) {
    if (event.kind === "choice" && event.choice.kind === "consent" && event.choice.version === CONSENT_VERSION) {
      return { at: event.at, invite: event.choice.invite };
    }
  }
  return null;
}

/** A check or claim asks the caller to query D1 and pass its answer to the planner. */
export function planAdmission(view: AdmissionView, answer: AdmissionAnswer | null): AdmissionStep {
  const a = view.admission;
  const t = NOTICES[view.language];
  const today = localDate(view.now, view.tz);
  const waitlist = (reason: WaitlistReason) => say({ state: "waitlisted", reason, toldOn: today }, "waitlisted", t.waitlist[reason]);

  const first = view.batch.items[0].event;
  if (first.kind === "wakeup" || first.kind === "checkin" || a.state === "admitted") return say(a, null, null);
  if (a.state === "removed") return say(a, null, t.removed);
  const consent = consentIn(view.batch);
  const joining = consent?.invite ?? (a.state === "consenting" ? a.code : null);
  if (consent && joining) {
    if (answer?.kind !== "claimed") return { kind: "claim", code: joining };
    const seat = answer.seat;
    if (seat.kind !== "granted") return waitlist(seat.kind);
    return admit(view, seat.seat, consent.at);
  }

  const code = codeIn(view.batch);
  if (code !== null) {
    if (answer?.kind !== "checked") return { kind: "check", code };
    return answer.check.kind === "ok" ? say({ state: "consenting", code, at: view.now }, "consenting", t.privacy(view.privacyUrl), true) : waitlist(answer.check.kind);
  }
  if (a.state === "consenting") return say(a, null, t.privacy(view.privacyUrl), true);
  if (a.state === "waitlisted" && a.toldOn === today) return say(a, null, null);
  const reason = a.state === "waitlisted" ? a.reason : "no_code";
  return say({ state: "waitlisted", reason, toldOn: today }, a.state === "stranger" ? "waitlisted" : null, t.waitlist[reason]);
}

function codeIn(batch: Batch): InviteCode | null {
  let code: InviteCode | null = null;
  for (const { event: e } of batch.items) {
    code = inviteIn(e) ?? code;
  }
  return code;
}

export function inviteIn(event: AgentEvent): InviteCode | null {
  if (event.kind === "lifecycle") return event.code ?? null;
  const input = commandText(event);
  return input === null ? null : parseInviteCode(/^\/join\s+(\S+)$/i.exec(input.trim())?.[1] ?? input);
}

/**
 * Open admission needs no code, so a person who hasn't consented stays a stranger and gets the consent message
 * with each message until they tap, as a beta person does while consenting. Nothing they wrote before is kept.
 */
export function planOpenAdmission(view: AdmissionView): AdmissionStep {
  const a = view.admission;
  const t = NOTICES[view.language];
  const first = view.batch.items[0].event;
  if (first.kind === "wakeup" || first.kind === "checkin" || a.state === "admitted") return say(a, null, null);
  if (a.state === "removed") return say(a, null, t.removed);
  const consent = consentIn(view.batch);
  if (consent) return admit(view, STAFF, consent.at);
  return say(a, null, t.privacy(view.privacyUrl), true);
}

export function planReconsent(view: Omit<AdmissionView, "trialEndsAt">, consentedAt: EpochMs | null): Extract<AdmissionStep, { kind: "commit" }> {
  const t = NOTICES[view.language];
  if (consentedAt === null) return say(view.admission, null, t.privacy(view.privacyUrl), true);
  return {
    kind: "commit",
    commit: {
      next: view.admission,
      change: "consented",
      consentedAt,
      ensureCheckin: view.checkinLocal === null ? null : checkinWakeup(view.now, view.tz, view.checkinLocal),
      trialEndsAt: null,
    },
    text: t.consentRenewed,
    consent: false,
  };
}
