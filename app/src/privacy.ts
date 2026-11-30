import { DEDUPE_WINDOW_MS, OUTBOX_KEEP_MS } from "./agent/store";
import { HOST_BACKUP_DAYS } from "./agent/backups";
import { CONSENT_CHALLENGE_MS } from "./agent/account";
import { EXPORT_LIFETIME_MS } from "./agent/export";
import { BOX } from "./box/machine";
import type { PrivacyConfig } from "./config";

const DAY_MS = 24 * 60 * 60 * 1000;
const days = (ms: number) => Math.round(ms / DAY_MS);

export const RETENTION_DAYS = {
  sentCopies: days(OUTBOX_KEEP_MS),
  handledIncoming: days(DEDUPE_WINDOW_MS),
  unusedBox: days(BOX.reclaimAfterMs),
  boxAfterPlanEnds: days(BOX.retireAfterMs),
  boxDiskCopies: Math.max(...HOST_BACKUP_DAYS.fly.map((d) => d ?? NaN)),
} as const;

export const PRIVACY_AI_TRANSFER = {
  en: "To answer you, Giraffe transfers your messages and relevant saved information to an AI provider outside Thailand.",
  th: "เพื่อตอบคุณ Giraffe ส่งข้อความและข้อมูลที่เกี่ยวข้องไปยังผู้ให้บริการ AI นอกประเทศไทย",
} as const;

const UPDATED = { en: "Last updated: 30 November 2026", th: "แก้ไขล่าสุด: 30 พฤศจิกายน 2569" } as const;

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

type Section = { readonly heading: string; readonly body: readonly string[] };

function english(controller: string, contact: string): readonly Section[] {
  const r = RETENTION_DAYS;
  return [
    { heading: "Who runs Giraffe", body: [`Giraffe is run by ${controller}. For anything about your data, email ${contact}.`] },
    {
      heading: "What Giraffe keeps",
      body: [
        "Your messages to Giraffe and its replies, including any sensitive details you choose to share so Giraffe can help you.",
        "What Giraffe saves to help you: notes, reminders, tasks, plans it proposes, a summary of older chat, and your language, time zone and check-in time.",
        "For a page watch, Giraffe keeps the link, what to check, when to alert you, and the last value it read.",
        "Your LINE or Telegram user ID. If you connect an AI, your API key (stored encrypted) or the sign-in for your own Claude plan (kept on a private machine Giraffe runs for you on Fly.io).",
        "Usage records: your LINE or Telegram user ID, when you sent messages, how many, what each AI answer cost, how each turn ended, and your sign-up status. These never include your words.",
        "On a paid plan, your plan and subscription status. Stripe handles card details. Giraffe never sees your card number.",
      ],
    },
    {
      heading: "Why",
      body: [
        "To be your assistant: answer you, remember what you ask it to, remind you and check in. To run the service, bill for it and keep it safe.",
        "Giraffe trains no AI model on your data.",
        "Your chat account ID, the messages you want answered and your consent are needed to use Giraffe. In the invite-only beta you also need an invite code. Connecting an AI account and sharing sensitive details are optional.",
      ],
    },
    {
      heading: "Sensitive details",
      body: ["If you tell Giraffe about your health, religion or other sensitive matters, Giraffe keeps them like the rest of your chat, only to help you."],
    },
    {
      heading: "Who else handles your data",
      body: [
        "Cloudflare stores Giraffe's data and runs the service.",
        "The AI you connect receives your messages and what Giraffe has saved, each time it answers: your own AI provider account, or your Claude plan through a private machine on Fly.io. On a plan where Giraffe pays for the AI, it is an AI provider Giraffe chose. Each provider handles data under its own terms.",
        "Fly.io runs the private machine for people who connect a Claude plan. Claude Code's files from your chats stay on it until the machine is removed.",
        "When Giraffe searches the web for you, it sends the search words to a web search provider. Search providers keep a record of the searches they receive, under their own policies.",
        "When you ask Giraffe to watch a page, it requests the link you supplied from that site.",
        "LINE (LY Corporation) or Telegram carries every message, under its own terms.",
        "Stripe processes payments.",
        "Authorities, when the law requires it.",
      ],
    },
    {
      heading: "Outside Thailand",
      body: [`${PRIVACY_AI_TRANSFER.en} Other providers, including Cloudflare, Fly.io, your chat app and the web search provider, may also process data abroad. Data protection in those countries may differ from Thailand's.`],
    },
    {
      heading: "How long",
      body: [
        "Recent chat is kept word for word. When the chat grows long and an AI is available, older messages are folded into a summary and the originals are deleted.",
        `Copies of messages Giraffe sent you: removed at the first cleanup after ${r.sentCopies} days. Cleanup runs whenever Giraffe handles a message, reminder or check-in for you.`,
        `Incoming messages, after Giraffe has handled them: removed at the first cleanup after ${r.handledIncoming} days. A first-contact consent button expires after ${days(CONSENT_CHALLENGE_MS)} days. Giraffe keeps the information needed to verify that button until it is used, replaced or expires.`,
        `The summary, notes, reminders, tasks, plans, settings and usage records are kept while you use the service and can be removed with /erase. Cloudflare restore copies can remain for up to ${HOST_BACKUP_DAYS.durableObject} days. Providers may retain their own copies, and Stripe may keep required payment records.`,
        `A download prepared with /export expires after ${days(EXPORT_LIFETIME_MS)} day.`,
        `The private machine for a Claude plan, and its files: until you remove the connection. Giraffe also removes it if nobody ever signs in to it, no sooner than about ${r.unusedBox} days after the first sign-in link, and about ${r.boxAfterPlanEnds} days after it finds that your plan no longer includes it. Giraffe checks that when it handles a message, reminder or check-in for you. After the machine is removed, Fly.io restore copies of its disk can remain for up to ${r.boxDiskCopies} days.`,
      ],
    },
    {
      heading: "Your rights",
      body: [
        "You can ask to see your data and get a copy, move it to another service, correct it, delete it, restrict or object to its use, and withdraw your consent at any time. Withdrawing doesn't undo what was done before, and after it Giraffe can't keep helping you.",
        `Send /erase in the chat and tap Stop and delete to withdraw consent and delete your Giraffe account. Use /export to get a copy of your Giraffe data and /memory to see saved notes, reminders and tasks. To exercise your rights, contact ${contact}.`,
        "You can also lodge a complaint with Thailand's Office of the Personal Data Protection Committee (PDPC) at www.pdpc.or.th.",
      ],
    },
    { heading: "Age", body: ["You need to be 20 or over to use Giraffe."] },
  ];
}

function thai(controller: string, contact: string): readonly Section[] {
  const r = RETENTION_DAYS;
  return [
    { heading: "ใครดูแล Giraffe", body: [`Giraffe ดำเนินการโดย ${controller} หากมีเรื่องเกี่ยวกับข้อมูลของคุณ อีเมลมาที่ ${contact}`] },
    {
      heading: "Giraffe เก็บอะไรบ้าง",
      body: [
        "ข้อความที่คุณส่งถึง Giraffe และข้อความตอบกลับ รวมถึงข้อมูลอ่อนไหวที่คุณเลือกบอกเพื่อให้ Giraffe ช่วยคุณ",
        "สิ่งที่ Giraffe บันทึกไว้เพื่อช่วยคุณ: โน้ต การเตือน งาน แผนที่เสนอ สรุปแชตเก่า รวมถึงภาษา เขตเวลา และเวลาทักทายของคุณ",
        "เมื่อติดตามหน้าเว็บ Giraffe เก็บลิงก์ สิ่งที่ให้ตรวจ เงื่อนไขที่ให้แจ้งเตือน และค่าล่าสุดที่อ่านได้",
        "user ID ของ LINE หรือ Telegram และถ้าคุณเชื่อม AI ไว้ คีย์ API ของคุณ (เก็บแบบเข้ารหัส) หรือการเข้าสู่ระบบแพ็กเกจ Claude ของคุณ (เก็บไว้บนเครื่องส่วนตัวที่ Giraffe เปิดให้คุณบน Fly.io)",
        "บันทึกการใช้งาน: user ID ของ LINE หรือ Telegram เวลาที่ส่งข้อความ จำนวนครั้ง ค่าใช้จ่ายของแต่ละคำตอบจาก AI ผลของแต่ละรอบ และสถานะการสมัคร โดยไม่มีข้อความของคุณ",
        "สำหรับแพ็กเกจที่ชำระเงิน: แพ็กเกจและสถานะการสมัคร Stripe เป็นผู้จัดการข้อมูลบัตร Giraffe ไม่เห็นเลขบัตรของคุณ",
      ],
    },
    {
      heading: "ใช้เพื่ออะไร",
      body: [
        "เพื่อเป็นผู้ช่วยของคุณ: ตอบคุณ จำสิ่งที่คุณขอ เตือน และทักทาย รวมถึงเพื่อให้บริการ เรียกเก็บเงิน และรักษาความปลอดภัย",
        "Giraffe ไม่ใช้ข้อมูลของคุณฝึกโมเดล AI",
        "การใช้ Giraffe ต้องมีไอดีบัญชีแชต ข้อความที่ต้องการให้ตอบ และความยินยอมของคุณ รุ่นทดลองต้องใช้รหัสเชิญด้วย คุณเลือกได้ว่าจะเชื่อมบัญชี AI หรือให้ข้อมูลอ่อนไหวหรือไม่",
      ],
    },
    {
      heading: "ข้อมูลอ่อนไหว",
      body: ["ถ้าคุณเล่าเรื่องสุขภาพ ศาสนา หรือเรื่องอ่อนไหวอื่น Giraffe จะเก็บไว้แบบเดียวกับแชตอื่น เพื่อช่วยคุณเท่านั้น"],
    },
    {
      heading: "ใครอีกบ้างที่จัดการข้อมูลของคุณ",
      body: [
        "Cloudflare เก็บข้อมูลและให้บริการระบบของ Giraffe",
        "AI ที่คุณเชื่อมไว้ได้รับข้อความและสิ่งที่ Giraffe บันทึกไว้ทุกครั้งที่ตอบ: บัญชีผู้ให้บริการ AI ของคุณเอง หรือแพ็กเกจ Claude ผ่านเครื่องส่วนตัวบน Fly.io ในแพ็กเกจที่ Giraffe เป็นผู้จ่ายค่า AI จะเป็นผู้ให้บริการ AI ที่ Giraffe เลือก แต่ละรายจัดการข้อมูลตามเงื่อนไขของตัวเอง",
        "Fly.io ให้บริการเครื่องส่วนตัวสำหรับผู้ที่เชื่อมแพ็กเกจ Claude ไฟล์ของ Claude Code จากแชตของคุณจะอยู่ในเครื่องนั้นจนกว่าจะลบเครื่อง",
        "เมื่อ Giraffe ค้นหาข้อมูลบนเว็บให้คุณ Giraffe จะส่งคำค้นหาไปยังผู้ให้บริการค้นหาเว็บ ซึ่งเก็บบันทึกการค้นหาที่ได้รับไว้ตามนโยบายของตัวเอง",
        "เมื่อคุณขอให้ Giraffe ติดตามหน้าเว็บ ระบบจะเปิดลิงก์ที่คุณส่งจากเว็บไซต์นั้น",
        "LINE (LY Corporation) หรือ Telegram รับส่งทุกข้อความตามเงื่อนไขของตัวเอง",
        "Stripe ประมวลผลการชำระเงิน",
        "หน่วยงานรัฐ เมื่อกฎหมายกำหนด",
      ],
    },
    {
      heading: "การส่งข้อมูลไปต่างประเทศ",
      body: [`${PRIVACY_AI_TRANSFER.th} ผู้ให้บริการรายอื่น เช่น Cloudflare, Fly.io แอปแชต และผู้ให้บริการค้นหาเว็บ อาจประมวลผลข้อมูลในต่างประเทศเช่นกัน ประเทศเหล่านั้นอาจมีมาตรฐานการคุ้มครองข้อมูลต่างจากไทย`],
    },
    {
      heading: "เก็บนานเท่าไร",
      body: [
        "แชตล่าสุดเก็บแบบคำต่อคำ เมื่อแชตยาวขึ้นและมี AI พร้อมใช้งาน ข้อความที่เก่ากว่านั้นจะถูกสรุปรวมไว้ แล้วลบต้นฉบับ",
        `สำเนาข้อความที่ Giraffe ส่งถึงคุณ: ลบในการล้างข้อมูลครั้งแรกหลัง ${r.sentCopies} วัน การล้างข้อมูลทำทุกครั้งที่ Giraffe จัดการข้อความ การเตือน หรือการทักทายให้คุณ`,
        `ข้อความขาเข้า หลังจาก Giraffe จัดการแล้ว: ลบในการล้างข้อมูลครั้งแรกหลัง ${r.handledIncoming} วัน ปุ่มยินยอมสำหรับผู้ใช้ใหม่หมดอายุใน ${days(CONSENT_CHALLENGE_MS)} วัน Giraffe เก็บข้อมูลที่ใช้ตรวจสอบปุ่มนี้จนกว่าจะกดปุ่ม ได้รับปุ่มใหม่ หรือปุ่มหมดอายุ`,
        `Giraffe เก็บสรุป โน้ต การเตือน งาน แผน การตั้งค่า และบันทึกการใช้งานไว้ระหว่างที่ใช้บริการ คุณลบได้ด้วย /erase สำเนาสำหรับกู้คืนของ Cloudflare อาจอยู่ได้ถึง ${HOST_BACKUP_DAYS.durableObject} วัน ผู้ให้บริการอาจเก็บสำเนาของตน และ Stripe อาจเก็บบันทึกการชำระเงินที่จำเป็น`,
        `ไฟล์ที่เตรียมด้วย /export หมดอายุใน ${days(EXPORT_LIFETIME_MS)} วัน`,
        `เครื่องส่วนตัวสำหรับแพ็กเกจ Claude และไฟล์ในเครื่อง: จนกว่าคุณจะลบการเชื่อม นอกจากนี้ Giraffe จะลบเองถ้าไม่เคยมีการเข้าสู่ระบบเลย โดยไม่เร็วกว่าประมาณ ${r.unusedBox} วันหลังส่งลิงก์เข้าสู่ระบบครั้งแรก และประมาณ ${r.boxAfterPlanEnds} วันหลังจาก Giraffe พบว่าแพ็กเกจของคุณไม่รวมบริการนี้แล้ว ซึ่ง Giraffe ตรวจทุกครั้งที่จัดการข้อความ การเตือน หรือการทักทายให้คุณ หลังลบเครื่องแล้ว สำเนาสำหรับกู้คืนของดิสก์ที่ Fly.io อาจอยู่ได้อีกถึง ${r.boxDiskCopies} วัน`,
      ],
    },
    {
      heading: "สิทธิของคุณ",
      body: [
        "คุณขอดูและขอสำเนาข้อมูล ขอโอนข้อมูลไปบริการอื่น ขอแก้ไข ขอลบ ขอระงับหรือคัดค้านการใช้ และถอนความยินยอมได้ทุกเมื่อ การถอนความยินยอมไม่กระทบสิ่งที่ทำไปแล้ว และหลังจากถอน Giraffe จะช่วยคุณต่อไม่ได้",
        `ส่ง /erase ในแชตแล้วแตะหยุดและลบข้อมูลเพื่อถอนความยินยอมและลบบัญชี Giraffe ส่ง /export เพื่อขอสำเนาข้อมูล Giraffe หรือ /memory เพื่อดูโน้ต การเตือน และงานที่บันทึกไว้ หากต้องการใช้สิทธิของคุณ ติดต่อ ${contact}`,
        "คุณร้องเรียนต่อสำนักงานคณะกรรมการคุ้มครองข้อมูลส่วนบุคคล (สคส.) ได้ที่ www.pdpc.or.th",
      ],
    },
    { heading: "อายุ", body: ["ต้องมีอายุ 20 ปีขึ้นไปจึงใช้ Giraffe ได้"] },
  ];
}

const render = (lang: keyof typeof UPDATED, title: string, sections: readonly Section[]) =>
  `<section lang="${lang}"><h1>${title}</h1><p>${UPDATED[lang]}</p>${sections
    .map((s) => `<h2>${s.heading}</h2>${s.body.map((p) => `<p>${p}</p>`).join("")}`)
    .join("")}</section>`;

export function privacyPage(p: Pick<PrivacyConfig, "controller" | "contact">): string {
  const controller = escape(p.controller);
  const contact = escape(p.contact);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Giraffe privacy notice</title><body style="font-family:system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;line-height:1.5">
<p><a href="#th">ภาษาไทย</a></p>
${render("en", "Giraffe privacy notice", english(controller, contact))}
<hr id="th">
${render("th", "ประกาศความเป็นส่วนตัวของ Giraffe", thai(controller, contact))}
</body></html>`;
}
