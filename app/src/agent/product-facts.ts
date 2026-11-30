import { PLAN_LABELS } from "../billing/say";
import { DEFAULT_AMOUNTS } from "../billing/setup";
import { offeredPlans } from "../billing/stripe";
import { DEV_BLOCK_COMMAND } from "../channels/dev";
import type { BillingConfig } from "../config";
import type { Language } from "../domain";
import { QUIET_HOURS } from "../policy/outreach";
import { PRIVACY_AI_TRANSFER } from "../privacy";
import { ACCOUNT_COPY } from "./account";
import { CHAT_COMMANDS } from "./commands";

const c = CHAT_COMMANDS;

export function productFacts(input: {
  readonly language: Language;
  readonly billing: BillingConfig;
  readonly privacyUrl: string;
  readonly canConnectPlan: boolean;
  readonly canConnectKey: boolean;
  readonly devChannel: boolean;
}): string {
  const { language, billing, privacyUrl, canConnectPlan, canConnectKey, devChannel } = input;
  const th = language === "th";
  const perMonth = th ? "บาท/เดือน" : "THB/month";
  const amount = (name: keyof typeof DEFAULT_AMOUNTS) => `${DEFAULT_AMOUNTS[name] / 100} ${perMonth}`;
  const plans = billing.on ? offeredPlans(billing.stripe) : [];
  const prices = plans.flatMap((plan) => [
    `${PLAN_LABELS[plan]} ${amount(plan)}`,
    ...(plan === "plus" && billing.rules.plusSeats < billing.rules.plusMaxSeats
      ? [`${th ? "ที่นั่ง Plus เพิ่ม" : "extra Plus seat"} ${amount("seat")}`] : []),
  ]).join(", ");
  const days = billing.rules.trialDays;
  const price = billing.on ? (th
    ? `ราคาเริ่มต้นที่ใช้ตั้งค่าระบบ ${prices} ส่ง ${c.plan} เพื่อดูราคาจริงในหน้าชำระเงิน${days > 0 ? ` ผู้มีสิทธิ์ทดลองใช้ได้ ${days} วัน` : ""}`
    : `Billing setup defaults: ${prices}. Use ${c.plan} for actual checkout prices.${days > 0 ? ` Eligible accounts start on a ${days}-day trial.` : ""}`)
    : (th ? `Giraffe รุ่นทดลองฟรี ส่ง ${c.plan} เพื่อดูแพ็กเกจของคุณ` : `Giraffe is free in this beta. Send ${c.plan} to see your plan.`);

  return (th ? [
    "ข้อมูลเกี่ยวกับ Giraffe",
    `ตอบคำถามเกี่ยวกับ Giraffe สั้น ๆ จากข้อมูลด้านล่างเท่านั้น ถ้าไม่มีคำตอบ ให้บอกว่าไม่ทราบและส่งลิงก์ ${privacyUrl} ห้ามเดาข้อมูล ราคา หรือนโยบาย`,
    "Giraffe เป็นผู้ช่วย AI ที่คุยผ่านแชต",
    price,
    PRIVACY_AI_TRANSFER.th,
    `บล็อก Giraffe ในแอปแชตเพื่อหยุดรับข้อความ${devChannel ? ` (ส่ง ${DEV_BLOCK_COMMAND} ในแชตทดสอบ)` : ""} ส่ง ${c.erase} แล้วกด ${ACCOUNT_COPY.th.confirmButton} เพื่อลบบัญชี`,
    `ส่ง ${c.forget} เพื่อล้างแชตและเลือกรายการที่จะลบ ${c.export} เพื่อขอสำเนาข้อมูล หรือ ${c.memory} เพื่อดูโน้ต การเตือน และงานที่บันทึกไว้`,
    `งดส่งข้อความที่ Giraffe เริ่มเองช่วง ${QUIET_HOURS} ตามเวลาท้องถิ่น การเตือนที่คุณขอไว้ยังส่งได้`,
    ...(canConnectPlan ? [`เชื่อมแพ็กเกจ AI ที่รองรับด้วย ${c.connect} แล้วเปิดลิงก์เพื่อลงชื่อเข้าใช้`] : []),
    ...(canConnectKey ? [`เพิ่มคีย์ API ด้วย ${c.key} แล้วกรอกในหน้าที่เปิดจากลิงก์`] : []),
  ] : [
    "Giraffe facts",
    `Answer questions about Giraffe briefly and only from these facts. If the answer is missing, say you don't know and give ${privacyUrl} as the privacy notice. Never invent details.`,
    "Giraffe is an AI assistant you text.",
    price,
    PRIVACY_AI_TRANSFER.en,
    `Block Giraffe in your chat app to stop messages${devChannel ? ` (send ${DEV_BLOCK_COMMAND} in the dev chat)` : ""}. To delete your account, send ${c.erase} and tap ${ACCOUNT_COPY.en.confirmButton}.`,
    `Use ${c.forget} to clear chat and choose saved items to delete, ${c.export} to get a copy of your Giraffe data, or ${c.memory} to see saved notes, reminders and tasks.`,
    `Quiet hours for messages Giraffe starts are ${QUIET_HOURS} in your time zone. Reminders you asked for can still arrive.`,
    ...(canConnectPlan ? [`Connect a supported AI plan with ${c.connect}, then open the link to sign in.`] : []),
    ...(canConnectKey ? [`Add an API key with ${c.key}, then enter it on the linked page.`] : []),
  ]).join("\n");
}
