import type { AgentKey, EpochMs, ForgetEpoch, Identity, InviteCode, Language, OutboxId, ReplyHandle } from "../domain";
import type { CheckoutId } from "../billing/stripe";
import type { SubscriptionId } from "../billing/plan";
import type { BoxName, BoxSetup } from "../box/names";
import type { BoxHostKind, FlyDiskRetirement } from "../box/host";

export const ACCOUNT_CHALLENGE_MS = 15 * 60_000;
export const CONSENT_CHALLENGE_MS = 30 * 24 * 60 * 60_000;
export const ACCOUNT_RETRY_MS = 60_000;
export const ACCOUNT_WIPE_GRACE_MS = 60 * 60_000;
export const ACCOUNT_WIPE_RETRY_MAX_MS = 10 * 60_000;
export const ACCOUNT_RECEIPT_MS = 24 * 60 * 60_000;
export const ERASE_DIAGNOSTIC_MS = 24 * 60 * 60_000;
export const ERASE_CHALLENGE = "account:erase-confirmation";
export const START_CHALLENGE = "account:start-confirmation";
export const ERASE_JOB = "account:erase";

export type AccountChallenge = { readonly digest: string; readonly expiresAt: EpochMs; readonly epoch: ForgetEpoch };
export type StartChallenge = AccountChallenge & { readonly invite?: InviteCode; readonly language?: Language };

export type EraseBoxReference = {
  readonly name: BoxName;
  readonly host: BoxHostKind;
  readonly url: string | null;
  /** Absent in records saved before setups existed, which were all made for name-only keys. */
  readonly setup: BoxSetup | null;
  readonly incarnation: string | null;
  /** The box was still in setup under its own setup's key, so no sign-in link could open it. Older records may have served the person. */
  readonly neverServed?: true;
};

export type EraseBoxTarget = EraseBoxReference & { readonly url: string };

export type EraseBox =
  | { readonly kind: "none" }
  | { readonly kind: "unverified"; readonly box: EraseBoxReference }
  | EraseBoxReceipt
  /**
   * Box state invariants:
   * - App absence needs app-level evidence: a 404 on the app plus a successful org app list that
   *   omits the name. A 404 on the volume list alone never proves the app is gone.
   * - Deletion authority is the saved resource identity: the same disk id, and for an attached
   *   disk the same machine id. A replacement volume or a new machine is never deleted or wiped.
   * - A wiped outcome requires an acknowledged wipe bound to the saved disk. Deleting a detached
   *   disk is not a wipe and must keep the "could not verify a disk wipe" receipt line.
   * - While either fact is uncertain, keep the job, alarm and capacity reservation and announce
   *   nothing.
   */
  | {
    readonly kind: "relocate";
    readonly box: EraseBoxTarget;
    readonly target: FlyDiskRetirement;
  } & (
    | { readonly resume: "wipe-fly"; readonly wipeFailures?: number; readonly wipeFailedAt?: EpochMs }
    | ({ readonly resume: "remove-volume" | "remove-app" } & EraseRemoval)
  )
  | { readonly kind: "locate" | "wipe-static"; readonly box: EraseBoxTarget }
  | { readonly kind: "wipe-fly"; readonly box: EraseBoxTarget; readonly target: FlyDiskRetirement; readonly verify?: boolean; readonly wipeFailures?: number; readonly wipeFailedAt?: EpochMs }
  | ({ readonly kind: "remove-volume" | "remove-app"; readonly box: EraseBoxTarget; readonly target: FlyDiskRetirement } & EraseRemoval);

type EraseRemoval = {
  readonly wipeSkipped?: true;
  /** False means the disk step finished without a recorded DELETE. Old jobs could omit the flag even after acceptance. */
  readonly diskDeleteAccepted?: boolean;
  readonly appDeleteAccepted?: true;
};

export type EraseBilling =
  | { readonly kind: "pending"; readonly checkouts: readonly CheckoutId[]; readonly subscriptions: readonly SubscriptionId[]; readonly endedSubscription: boolean; readonly stripeRetained: boolean }
  | { readonly kind: "done"; readonly endedSubscription: boolean; readonly stripeRetained: boolean };

type EraseLedger =
  | { readonly kind: "sweep" | "detach"; readonly invitees: readonly AgentKey[]; readonly members: readonly AgentKey[] }
  | { readonly kind: "done" };

// Older deployments must be able to finish a job that has already retired its box.
type EraseBoxReceipt =
  | { readonly kind: "wiped"; readonly host: BoxHostKind }
  | {
    readonly kind: "reclaimed";
    readonly host: BoxHostKind;
    readonly deletedWithoutWipe?: true;
    readonly deletedNoDiskLeft?: true;
    readonly deletedWithUnknownDiskRemoval?: true;
    readonly deletedDiskOnly?: true;
  };

type ErasureIdentity = {
  readonly id: OutboxId;
  readonly person: AgentKey;
  readonly to: Identity;
  readonly language: Language;
  readonly epoch: ForgetEpoch;
  readonly reply?: ReplyHandle;
  /** The person was removed from the beta, so the erase keeps one record under this hash. */
  readonly keptRemoval?: string;
  readonly startedAt?: EpochMs;
  readonly diagnosedAt?: EpochMs;
  readonly nextAt?: EpochMs;
};

export type Erasure = ErasureIdentity & (
  | { readonly kind: "starting" }
  | { readonly kind: "preparing"; readonly checkouts: readonly CheckoutId[]; readonly box: EraseBoxTarget | null }
  | {
    readonly kind: "cleaning";
    readonly ledger: EraseLedger;
    readonly billing: EraseBilling;
    readonly box: EraseBox;
    readonly boxLedgerKey: string | null;
    /** Without `waitingFor` it was saved by a build that kept counting tries past the wipe deadline. */
    readonly boxRetry?: { readonly waitingFor?: "box-wipe" | "disk-delete"; readonly attempts: number; readonly nextAt: EpochMs };
  }
  | { readonly kind: "receipt"; readonly expiresAt: EpochMs; readonly attempted: boolean; readonly box: EraseBoxReceipt | null; readonly endedSubscription: boolean; readonly stripeRetained: boolean }
);

export async function digestChallenge(value: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function newAccountChallenge(epoch: ForgetEpoch, now: EpochMs, expiresIn = ACCOUNT_CHALLENGE_MS) {
  const raw = crypto.randomUUID().replaceAll("-", "");
  const record: AccountChallenge = { digest: await digestChallenge(raw), expiresAt: (now + expiresIn) as EpochMs, epoch };
  return { raw, record };
}

export const ACCOUNT_COPY = {
  en: {
    confirm: "Stop Giraffe and permanently delete your account data? Your reminders, tasks, and AI connections will end. If you own a paid Giraffe plan, it will be canceled and its shared seats will end. Payment records and provider backups can remain.",
    confirmButton: "Stop and delete",
    pending: "Account deletion is in progress. Giraffe has stopped processing your messages.",
    receipt: "Giraffe stopped and deleted your live Giraffe data. Cloudflare restore copies can remain for up to 30 days. Your chat and AI providers may keep copies under their own policies.",
    reclaimedBox: "Your box was removed earlier. Giraffe could not verify a disk wipe.",
    deletedUnwipedBox: "Giraffe deleted your box and its disk while erasing your account. Giraffe could not verify a disk wipe.",
    deletedBoxNoDisk: "Giraffe deleted your box while erasing your account and found no disk left to delete. Giraffe could not verify a disk wipe.",
    deletedBox: "Giraffe deleted your box while erasing your account. Giraffe could not verify a disk wipe.",
    deletedDisk: "Giraffe deleted your box's disk while erasing your account, and the box has been removed. Giraffe could not verify a disk wipe.",
    flyCopies: "Fly may retain older disk copies for up to 60 days after removal.",
    subscriptionEnded: "Any Giraffe subscriptions you owned have ended.",
    stripeRecords: "If you requested a payment link, Stripe may keep checkout records and historical chat account references, even if you didn’t pay. Stripe may also keep required payment records.",
    stripeRetained: "Stripe refused removal of some editable chat account references, so those references remain in Stripe records.",
    return: "To start fresh, send /start and tap the consent button. If you're invited to the beta, send your invite code.",
    keptRemoval: "You're no longer in the beta, so Giraffe keeps one record for 2 years to keep the removal in place: a code made from your chat account ID. It can't be turned back into the ID and holds none of your messages.",
  },
  th: {
    confirm: "หยุดใช้ Giraffe และลบข้อมูลบัญชีของคุณอย่างถาวรไหม การเตือน งาน และการเชื่อมต่อ AI จะหยุด หากคุณเป็นเจ้าของแพ็กเกจแบบชำระเงิน แพ็กเกจและสิทธิ์ที่แชร์จะสิ้นสุด ประวัติการชำระเงินและข้อมูลสำรองของผู้ให้บริการอาจยังคงอยู่",
    confirmButton: "หยุดและลบข้อมูล",
    pending: "กำลังลบข้อมูลบัญชี Giraffe หยุดประมวลผลข้อความของคุณแล้ว",
    receipt: "Giraffe หยุดทำงานและลบข้อมูลบัญชีที่ใช้งานอยู่แล้ว ข้อมูลสำหรับกู้คืนของ Cloudflare อาจคงอยู่ได้ถึง 30 วัน ผู้ให้บริการแชตและ AI อาจเก็บข้อมูลตามนโยบายของตน",
    reclaimedBox: "กล่องของคุณถูกนำออกไปก่อนหน้านี้ Giraffe ไม่สามารถยืนยันได้ว่าข้อมูลบนดิสก์ถูกลบแล้ว",
    deletedUnwipedBox: "Giraffe ลบกล่องของคุณพร้อมดิสก์ระหว่างการลบบัญชีนี้ Giraffe ไม่สามารถยืนยันได้ว่าข้อมูลบนดิสก์ถูกลบแล้ว",
    deletedBoxNoDisk: "Giraffe ลบกล่องของคุณระหว่างการลบบัญชีนี้ และไม่พบดิสก์ที่เหลือให้ลบ Giraffe ไม่สามารถยืนยันได้ว่าข้อมูลบนดิสก์ถูกลบแล้ว",
    deletedBox: "Giraffe ลบกล่องของคุณระหว่างการลบบัญชีนี้ Giraffe ไม่สามารถยืนยันได้ว่าข้อมูลบนดิสก์ถูกลบแล้ว",
    deletedDisk: "Giraffe ลบดิสก์ของกล่องของคุณระหว่างการลบบัญชีนี้ และกล่องถูกนำออกแล้ว Giraffe ไม่สามารถยืนยันได้ว่าข้อมูลบนดิสก์ถูกลบแล้ว",
    flyCopies: "Fly อาจเก็บสำเนาดิสก์เดิมไว้ถึง 60 วันหลังจากนำกล่องออก",
    subscriptionEnded: "แพ็กเกจ Giraffe แบบชำระเงินที่คุณเป็นเจ้าของสิ้นสุดแล้ว",
    stripeRecords: "หากคุณเคยขอลิงก์ชำระเงิน Stripe อาจเก็บบันทึกการเปิดหน้าชำระเงินและข้อมูลอ้างอิงบัญชีแชตเดิม แม้ว่าคุณจะไม่ได้ชำระเงิน และอาจเก็บบันทึกการชำระเงินที่จำเป็น",
    stripeRetained: "Stripe ปฏิเสธการลบข้อมูลอ้างอิงบัญชีแชตบางส่วนที่แก้ไขได้ ข้อมูลเหล่านั้นจึงยังคงอยู่ในบันทึกของ Stripe",
    return: "หากต้องการเริ่มใหม่ ให้ส่ง /start แล้วกดยินยอม หากได้รับเชิญเข้าร่วมรุ่นทดลอง ให้ส่งรหัสเชิญ",
    keptRemoval: "คุณไม่ได้อยู่ในรุ่นทดลองแล้ว Giraffe จึงเก็บบันทึกไว้ 1 รายการเป็นเวลา 2 ปีเพื่อให้การนำออกยังมีผล คือรหัสที่แปลงมาจาก ID บัญชีแชตของคุณ ซึ่งแปลงกลับเป็น ID ไม่ได้ และไม่มีข้อความของคุณ",
  },
} satisfies Record<Language, Readonly<Record<string, string>>>;
