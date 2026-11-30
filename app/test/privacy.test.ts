import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { SEND_MESSAGE_MAX_CHARS } from "../src/channels/telegram";
import { loadConfig, type Env } from "../src/config";
import { choiceToken, CONSENT_VERSION, parseChoice } from "../src/domain";
import { NOTICES } from "../src/notices";
import { privacyPage, RETENTION_DAYS } from "../src/privacy";
import worker from "../src/worker";
import { NOTICE_URL, PRIVACY_VARS, TEST_KEY_SECRET } from "./testkit";

const LINE_TEXT_MAX = 5000;
const LINE_QUICK_REPLY_LABEL_MAX = 20;

describe("the consent message", () => {
  test.each([
    ["en", "AI provider you connect or the one your plan includes", "outside Thailand", "Chat text stays out of those logs"],
    ["th", "ผู้ให้บริการ AI ที่คุณเชื่อมไว้หรือที่รวมในแพ็กเกจ", "อยู่ต่างประเทศ", "ไม่เก็บเนื้อหาแชต"],
  ] as const)("in %s it names the recipients, log data, privacy link and withdrawal and uses age 20", (lang, provider, transfer, logs) => {
    const t = NOTICES[lang];
    const text = t.privacy(NOTICE_URL);
    for (const disclosure of [provider, transfer, logs, "LINE", "Telegram", NOTICE_URL, "/erase", "20"]) {
      expect(text).toContain(disclosure);
    }
    expect(t.consentButton).toContain("20+");
  });

  test.each(["en", "th"] as const)("in %s it fits one LINE and one Telegram message, and the button fits LINE's quick reply label", (lang) => {
    const t = NOTICES[lang];
    const text = t.privacy("https://giraffes.example-workers-subdomain.workers.dev/privacy");
    expect(text.length).toBeLessThanOrEqual(Math.min(LINE_TEXT_MAX, SEND_MESSAGE_MAX_CHARS));
    expect(t.consentButton.length).toBeLessThanOrEqual(LINE_QUICK_REPLY_LABEL_MAX);
  });
});

test("a consent button from an older consent message is not consent to this one", () => {
  expect(choiceToken({ kind: "consent", version: CONSENT_VERSION })).toBe("c2");
  expect(parseChoice("c2")).toEqual({ kind: "consent", version: 2 });
  expect(parseChoice("c")).toBeNull();
  const challenge = "a".repeat(32);
  expect(parseChoice(`start:${challenge}`)).toBeNull();
  expect(parseChoice(`s1:${challenge}`)).toBeNull();
  expect(parseChoice(`s2:${challenge}`)).toEqual({ kind: "start", challenge });
});

describe("the privacy notice page", () => {
  test("the link in the consent message serves the notice in both languages, naming the operator and contact", async () => {
    const link = /https:\/\/\S+/.exec(NOTICES.en.privacy(loadConfig(env as Env).privacy.url))?.[0];
    expect(link).toBe(NOTICE_URL);
    const res = await worker.fetch(new Request(link!), env as Env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const page = await res.text();
    for (const shown of ["Giraffe privacy notice", "ประกาศความเป็นส่วนตัวของ Giraffe", PRIVACY_VARS.PRIVACY_CONTROLLER, PRIVACY_VARS.PRIVACY_CONTACT]) {
      expect(page).toContain(shown);
    }
  });

  test("states the retention periods the store enforces", () => {
    expect(RETENTION_DAYS).toEqual({ sentCopies: 30, handledIncoming: 14, unusedBox: 2, boxAfterPlanEnds: 14, boxDiskCopies: 7 });
    const page = privacyPage({ controller: PRIVACY_VARS.PRIVACY_CONTROLLER, contact: PRIVACY_VARS.PRIVACY_CONTACT });
    expect(page).toContain(`Copies of messages Giraffe sent you: removed at the first cleanup after ${RETENTION_DAYS.sentCopies} days.`);
    expect(page).toContain(`ข้อความขาเข้า หลังจาก Giraffe จัดการแล้ว: ลบในการล้างข้อมูลครั้งแรกหลัง ${RETENTION_DAYS.handledIncoming} วัน`);
    expect(page).toContain(`about ${RETENTION_DAYS.boxAfterPlanEnds} days after it finds that your plan no longer includes it. Giraffe checks that when it handles a message, reminder or check-in for you.`);
  });

  test.each([
    [
      "en",
      "Last updated: 30 November 2026",
      "When Giraffe searches the web for you, it sends the search words to a web search provider. Search providers keep a record of the searches they receive, under their own policies.",
      "your chat app and the web search provider, may also process data abroad.",
      `After the machine is removed, Fly.io restore copies of its disk can remain for up to ${RETENTION_DAYS.boxDiskCopies} days.`,
    ],
    [
      "th",
      "แก้ไขล่าสุด: 30 พฤศจิกายน 2569",
      "เมื่อ Giraffe ค้นหาข้อมูลบนเว็บให้คุณ Giraffe จะส่งคำค้นหาไปยังผู้ให้บริการค้นหาเว็บ ซึ่งเก็บบันทึกการค้นหาที่ได้รับไว้ตามนโยบายของตัวเอง",
      "แอปแชต และผู้ให้บริการค้นหาเว็บ อาจประมวลผลข้อมูลในต่างประเทศเช่นกัน",
      `หลังลบเครื่องแล้ว สำเนาสำหรับกู้คืนของดิสก์ที่ Fly.io อาจอยู่ได้อีกถึง ${RETENTION_DAYS.boxDiskCopies} วัน`,
    ],
  ] as const)("in %s it is dated, says web searches go to a search provider that keeps a record, and says how long disk copies of a removed private machine can remain", (lang, ...shown) => {
    const page = privacyPage({ controller: PRIVACY_VARS.PRIVACY_CONTROLLER, contact: PRIVACY_VARS.PRIVACY_CONTACT });
    const section = new RegExp(`<section lang="${lang}">.*?</section>`, "s").exec(page)?.[0] ?? "";
    for (const text of shown) expect(section).toContain(text);
  });

  test("escapes the operator's name and contact", () => {
    const page = privacyPage({ controller: `<script>alert("x")</script> & Co`, contact: "a'b@example.test" });
    expect(page).not.toContain("<script>");
    expect(page).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Co");
    expect(page).toContain("a&#39;b@example.test");
  });
});

describe("privacy configuration", () => {
  const live = (vars: Record<string, string>) => ({ KEY_SECRET: TEST_KEY_SECRET, PUBLIC_URL: "https://giraffes.test/", ...vars }) as unknown as Env;

  test("a live deploy needs the operator's name and contact, and links to PUBLIC_URL/privacy", () => {
    expect(() => loadConfig(live({ PRIVACY_CONTACT: PRIVACY_VARS.PRIVACY_CONTACT }))).toThrow("PRIVACY_CONTROLLER");
    expect(() => loadConfig(live({ PRIVACY_CONTROLLER: PRIVACY_VARS.PRIVACY_CONTROLLER }))).toThrow("PRIVACY_CONTACT");
    expect(loadConfig(live(PRIVACY_VARS)).privacy).toEqual({ url: NOTICE_URL, controller: PRIVACY_VARS.PRIVACY_CONTROLLER, contact: PRIVACY_VARS.PRIVACY_CONTACT });
  });

  test("a dev run without them shows a placeholder operator that can't be mistaken for a real one", () => {
    expect(loadConfig({ MODEL_BACKEND: "scripted", DEV_MODE: "1" } as unknown as Env).privacy).toEqual({
      url: "http://localhost:8787/privacy",
      controller: "Giraffe development build (not a real service)",
      contact: "privacy@example.invalid",
    });
  });
});
