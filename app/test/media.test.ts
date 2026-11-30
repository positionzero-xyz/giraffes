import { createHmac } from "node:crypto";
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";
import worker from "../src/worker";
import { lineChannel } from "../src/channels/line";
import { telegramChannel } from "../src/channels/telegram";
import { boxClient } from "../src/box/client";
import type { BoxToken } from "../src/box/names";
import { CONSENT_VERSION, type EpochMs } from "../src/domain";
import { NOTICES } from "../src/notices";
import { FORGET_TEXT } from "../src/agent/forget-text";
import {
  advancePastQuietWindow, chat, devChat, fakeBox, fakeProvider, giveKey, holding, memoryLedger, postTelegramUpdate, scripted, turn,
  type DevChat, type FakeBox, type MemoryLedger,
} from "./testkit";

/** The most file bytes one turn may carry, as the brief's cap sets it. */
const CAP = 5 * 1024 * 1024;
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const encoder = new TextEncoder();
const PHOTO_MARKER = "PHOTO-BYTES-7f3a";
const PHOTO = new Uint8Array([...PNG_HEAD, ...encoder.encode(PHOTO_MARKER)]);
const PDF_MARKER = "PDF-BYTES-91c2";
const PDF = encoder.encode(`%PDF-1.4\n${PDF_MARKER}\n%%EOF`);
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const imageBlock = (bytes: Uint8Array, mime = "image/png") => ({ type: "image", media_type: mime, data: b64(bytes) });
const pdfBlock = (bytes: Uint8Array) => ({ type: "document", media_type: "application/pdf", data: b64(bytes) });

const LINE_SECRET = "line-channel-secret-for-media";
const LINE_TOKEN = "line-access-token-for-media";
const TELEGRAM_TOKEN = "123:abc";
const lineUser = (n: number) => `U${n.toString(16).padStart(32, "0")}`;

afterEach(() => {
  vi.restoreAllMocks();
});

type Person = { readonly box: FakeBox; readonly provider: ReturnType<typeof fakeProvider>; readonly ledger: MemoryLedger; readonly c: DevChat };

/** A LINE or Telegram person who agreed to the notice and connected their Claude plan, so their turns run on the box. */
async function boxPerson(user: string, channel: "line" | "telegram", opts: { readonly backup?: boolean; readonly connect?: boolean } = {}): Promise<Person> {
  // A volume id lets a forget confirm the box's erase.
  const box = fakeBox({ signedIn: true, volume: "5b0d2c7e-8f3a-4c1d-9e6b-2a7f4d8c1e90" });
  const provider = fakeProvider([]);
  const ledger = memoryLedger();
  const c = await devChat(user, { model: scripted([]), provider, ledger, at: "2099-11-04T10:00", box: box.deps, channel });
  if (opts.connect !== false) {
    await c.consent();
    await c.say("/claude");
    if (opts.backup) await giveKey(c.agent, { backup: true });
    await c.received();
  }
  return { box, provider, ledger, c };
}

let lineEvents = 0;
async function lineSays(c: DevChat, user: string, message: Record<string, unknown>, settle = true): Promise<void> {
  const at = c.clock.now();
  const id = `01HZMEDIA${String(++lineEvents).padStart(17, "0")}`;
  const body = JSON.stringify({
    destination: `U${"a".repeat(32)}`,
    events: [{ type: "message", webhookEventId: id, timestamp: at, mode: "active", source: { type: "user", userId: user }, replyToken: `rt-${id}`, message, deliveryContext: { isRedelivery: false } }],
  });
  const signature = createHmac("sha256", LINE_SECRET).update(body).digest("base64");
  const req = new Request("https://agent.test/webhook/line", { method: "POST", body, headers: { "x-line-signature": signature } });
  const res = await worker.fetch(req, { ...env, LINE_CHANNEL_SECRET: LINE_SECRET, LINE_CHANNEL_ACCESS_TOKEN: LINE_TOKEN });
  expect(res.status).toBe(200);
  if (settle) {
    advancePastQuietWindow(c.clock, "a file", at);
    await c.settle();
  }
}

let updates = 9000;
async function telegramSays(c: DevChat, chatId: string, message: Record<string, unknown>, settle = true): Promise<void> {
  const at = (Math.floor(c.clock.now() / 1000) * 1000) as EpochMs;
  updates += 1;
  const update = { update_id: updates, message: { message_id: updates, date: at / 1000, chat: { id: Number(chatId), type: "private" }, from: { language_code: "en" }, ...message } };
  const res = await postTelegramUpdate(update);
  expect(res.status).toBe(200);
  if (settle) {
    advancePastQuietWindow(c.clock, "a file", at);
    await c.settle();
  }
}

const tgPhoto = (fileId: string, caption?: string) => ({ photo: [{ file_id: `${fileId}-small`, file_unique_id: "s", width: 90, height: 90, file_size: 900 }, { file_id: fileId, file_unique_id: "b", width: 1280, height: 960, file_size: 90_000 }], ...(caption === undefined ? {} : { caption }) });

const boxTurns = (box: FakeBox) => box.parses.filter((p) => p.agent !== null);

describe("photos and PDFs reach the box as content blocks", () => {
  test("a LINE photo is fetched by its message id and reaches the box as an image block", async () => {
    const user = lineUser(1);
    const { box, c } = await boxPerson(user, "line");
    c.channel.files.set("7001", { bytes: PHOTO, mime: "image/png" });
    box.replies.push({ kind: "reply", step: chat("A giraffe.") });
    await lineSays(c, user, { id: "7001", type: "image", contentProvider: { type: "line" } });

    expect(await c.received()).toEqual(["A giraffe."]);
    expect(c.channel.fetched).toEqual([{ id: "7001", maxBytes: CAP }]);
    const last = boxTurns(box).at(-1);
    expect(last?.path).toBe("/agent/files");
    expect(last?.files).toEqual([imageBlock(PHOTO)]);
    expect(last?.user).toContain("Person: [photo]");
  });

  test("a Telegram photo's largest size is fetched and its caption reaches the turn as text", async () => {
    const { box, c } = await boxPerson("7101", "telegram");
    c.channel.files.set("tg-photo-big", { bytes: PHOTO, mime: "image/png" });
    box.replies.push({ kind: "reply", step: chat("A giraffe.") });
    await telegramSays(c, "7101", tgPhoto("tg-photo-big", "what animal is this?"));

    expect(await c.received()).toEqual(["A giraffe."]);
    expect(c.channel.fetched.map((f) => f.id)).toEqual(["tg-photo-big"]);
    const last = boxTurns(box).at(-1);
    expect(last?.files).toEqual([imageBlock(PHOTO)]);
    expect(last?.user).toContain("Person: [photo] what animal is this?");
  });

  test("a PDF sent as a LINE file reaches the box as a document block", async () => {
    const user = lineUser(2);
    const { box, c } = await boxPerson(user, "line");
    c.channel.files.set("7002", { bytes: PDF, mime: "application/pdf" });
    box.replies.push({ kind: "reply", step: chat("It's a menu.") });
    await lineSays(c, user, { id: "7002", type: "file", fileName: "menu.pdf", fileSize: PDF.byteLength });

    expect(await c.received()).toEqual(["It's a menu."]);
    const last = boxTurns(box).at(-1);
    expect(last?.files).toEqual([pdfBlock(PDF)]);
    expect(last?.user).toContain("Person: [PDF]");
  });

  test("a PDF sent as a Telegram document reaches the box as a document block", async () => {
    const { box, c } = await boxPerson("7102", "telegram");
    c.channel.files.set("tg-doc", { bytes: PDF, mime: "application/pdf" });
    box.replies.push({ kind: "reply", step: chat("It's a menu.") });
    await telegramSays(c, "7102", { document: { file_id: "tg-doc", file_unique_id: "d", file_name: "menu.pdf", mime_type: "application/pdf", file_size: PDF.byteLength }, caption: "summarise" });

    expect(await c.received()).toEqual(["It's a menu."]);
    const last = boxTurns(box).at(-1);
    expect(last?.files).toEqual([pdfBlock(PDF)]);
    expect(last?.user).toContain("Person: [PDF] summarise");
  });

  test("a Telegram photo caption keeps its question but removes the credential before sending or storing it", async () => {
    const { box, c, ledger } = await boxPerson("7110", "telegram");
    const fileId = "caption-with-key";
    const key = "ghp_" + "abcdefghijklmnopqrstuvwx";
    c.channel.files.set(fileId, { bytes: PHOTO, mime: "image/png" });
    box.replies.push({ kind: "reply", step: chat("I can help.") });
    await telegramSays(c, "7110", tgPhoto(fileId, `My key is ${key}, why does it fail?`));

    const request = boxTurns(box).at(-1);
    expect(request?.files).toEqual([imageBlock(PHOTO)]);
    expect(JSON.stringify(request).includes(key)).toBe(false);
    expect(request?.user).toContain("My key is <a key, removed>, why does it fail?");
    expect(await holding(c.agent, key)).toEqual([]);
    expect(JSON.stringify(ledger.rows)).not.toContain(key);
    expect(await c.received()).toEqual([
      "I can help.\nI removed what looked like a password or key. Chat apps can read messages, so revoke that key at your provider and make a new one.",
    ]);
  });

  test("a Telegram PDF caption with a credential gets the Thai removal and revoke notice", async () => {
    const { box, c } = await boxPerson("7111", "telegram");
    const fileId = "thai-caption-with-key";
    const key = "ghp_" + "abcdefghijklmnopqrstuvwx";
    box.replies.push({ kind: "reply", step: turn({ actions: [{ type: "set_locale", timeZone: "Asia/Bangkok", language: "th" }] }) });
    await c.say("ขอคุยเป็นภาษาไทย");
    await c.received();
    c.channel.files.set(fileId, { bytes: PDF, mime: "application/pdf" });
    box.replies.push({ kind: "reply", step: chat("ช่วยได้ค่ะ") });
    await telegramSays(c, "7111", {
      document: { file_id: fileId, mime_type: "application/pdf", file_size: PDF.byteLength },
      caption: `คีย์ ${key} ใช้ไม่ได้ค่ะ`,
    });

    const request = boxTurns(box).at(-1);
    expect(request?.files).toEqual([pdfBlock(PDF)]);
    expect(JSON.stringify(request).includes(key)).toBe(false);
    expect(request?.user).toContain("คีย์ <a key, removed> ใช้ไม่ได้ค่ะ");
    expect(await holding(c.agent, key)).toEqual([]);
    expect(await c.received()).toEqual([
      "ช่วยได้ค่ะ\nลบส่วนที่ดูเหมือนรหัสผ่านหรือคีย์ออกแล้วค่ะ แอปแชตอ่านข้อความได้ เพราะฉะนั้นช่วยยกเลิก key นั้นที่ผู้ให้บริการ แล้วสร้าง key ใหม่นะคะ",
    ]);
  });

  test.each([
    ["/forget all", "7410"],
    ["/forget", "7411"],
    ["/erase", "7412"],
  ])("a Telegram photo captioned %s keeps earlier chat and fetches the photo", async (caption, user) => {
    const { box, c } = await boxPerson(user, "telegram");
    const previous = "This chat should stay in my history.";
    box.replies.push({ kind: "reply", step: chat("I'll answer that.") });
    await c.say(previous);
    await c.received();
    expect(await holding(c.agent, previous)).not.toEqual([]);

    const fileId = `tg-privacy-caption-${user}`;
    c.channel.files.set(fileId, { bytes: PHOTO, mime: "image/png" });
    box.replies.push({ kind: "reply", step: chat("I can see the photo.") });
    await telegramSays(c, user, tgPhoto(fileId, caption));

    expect(await holding(c.agent, previous)).not.toEqual([]);
    expect(c.channel.fetched.map((file) => file.id)).toEqual([fileId]);
    expect(boxTurns(box).at(-1)?.user).toContain(`Person: [photo] ${caption}`);
    expect(await c.received()).toEqual(["I can see the photo."]);
  });

  test("quick messages answered with one reply carry their photo, whichever comes first", async () => {
    const { box, c } = await boxPerson("7103", "telegram");
    c.channel.files.set("tg-batch-1", { bytes: PHOTO, mime: "image/png" });
    c.channel.files.set("tg-batch-2", { bytes: PHOTO, mime: "image/png" });
    box.replies.push({ kind: "reply", step: chat("A giraffe.") }, { kind: "reply", step: chat("Still a giraffe.") });

    const before = boxTurns(box).length;
    await telegramSays(c, "7103", tgPhoto("tg-batch-1"), false);
    await telegramSays(c, "7103", { text: "what is this?" });
    expect(await c.received()).toEqual(["A giraffe."]);
    expect(boxTurns(box).length).toBe(before + 1);
    expect(boxTurns(box).at(-1)?.files).toEqual([imageBlock(PHOTO)]);
    expect(boxTurns(box).at(-1)?.user).toMatch(/Person: \[photo\][\s\S]*Person: what is this\?/);

    await telegramSays(c, "7103", { text: "and this one?" }, false);
    await telegramSays(c, "7103", tgPhoto("tg-batch-2"));
    expect(await c.received()).toEqual(["Still a giraffe."]);
    expect(boxTurns(box).length).toBe(before + 2);
    expect(boxTurns(box).at(-1)?.files).toEqual([imageBlock(PHOTO)]);
  });

  test("photos that together pass one turn's budget are answered in turns of their own", async () => {
    const { box, c } = await boxPerson("7104", "telegram");
    const big = (n: number) => new Uint8Array([...PNG_HEAD, ...new Uint8Array(3 * 1024 * 1024).fill(n)]);
    c.channel.files.set("tg-big-1", { bytes: big(1), mime: "image/png" });
    c.channel.files.set("tg-big-2", { bytes: big(2), mime: "image/png" });
    box.replies.push({ kind: "reply", step: chat("First.") }, { kind: "reply", step: chat("Second.") });
    const before = boxTurns(box).length;
    await telegramSays(c, "7104", tgPhoto("tg-big-1"), false);
    await telegramSays(c, "7104", tgPhoto("tg-big-2"));

    expect(await c.received()).toEqual(["First.", "Second."]);
    const turns = boxTurns(box).slice(before);
    expect(turns.map((t) => (t.files as unknown[] | undefined)?.length)).toEqual([1, 1]);
  });

  test("a photo sent while a forget is open is held and then reaches the box with its file", async () => {
    const { box, c } = await boxPerson("7105", "telegram");
    c.channel.files.set("tg-held", { bytes: PHOTO, mime: "image/png" });
    await c.say("/forget");
    const [page] = await c.received();
    const code = / (#[A-Z0-9]{6}) /.exec(page ?? "")?.[1];
    expect(code).toBeDefined();
    c.clock.set((c.clock.now() + 1000) as EpochMs);
    await telegramSays(c, "7105", tgPhoto("tg-held", "is this ripe?"));
    expect(await c.received()).toEqual([FORGET_TEXT.en.reviewOpen(code ?? null)]);
    expect(c.channel.fetched).toEqual([]);

    box.replies.push({ kind: "reply", step: chat("Yes, it's ripe.") });
    await c.say(`/forget ${code} done`);
    expect((await c.received()).at(-1)).toBe("Yes, it's ripe.");
    expect(boxTurns(box).at(-1)?.files).toEqual([imageBlock(PHOTO)]);
    expect(boxTurns(box).at(-1)?.user).toContain("Person: [photo] is this ripe?");
  });

  test("a photo sent while the forget's box erase is still pending is held and then reaches the box with its file", async () => {
    const { box, c } = await boxPerson("7107", "telegram");
    c.channel.files.set("tg-held-erase", { bytes: PHOTO, mime: "image/png" });
    box.eraseSteps.push("fail");
    await c.say("/forget all");
    expect(box.erases).toEqual([1]);
    c.clock.set((c.clock.now() + 1000) as EpochMs);
    await telegramSays(c, "7107", tgPhoto("tg-held-erase", "is this ripe?"));
    expect(c.channel.fetched).toEqual([]);

    box.replies.push({ kind: "reply", step: chat("Yes, it's ripe.") });
    for (let i = 0; i < 6 && box.erases.length < 2; i++) {
      c.clock.set((c.clock.now() + 5 * 60_000) as EpochMs);
      await c.settle();
    }
    expect(box.erases).toEqual([1, 1]);
    expect((await c.received()).at(-1)).toBe("Yes, it's ripe.");
    expect(c.channel.fetched.map((f) => f.id)).toEqual(["tg-held-erase"]);
    expect(boxTurns(box).at(-1)?.files).toEqual([imageBlock(PHOTO)]);
  });

  test("/retry after a photo sends the photo again, not a stand-in for it", async () => {
    const { box, c } = await boxPerson("7106", "telegram");
    c.channel.files.set("tg-retry", { bytes: PHOTO, mime: "image/png" });
    box.replies.push({ kind: "reply", step: chat("A cat?") }, { kind: "reply", step: chat("A giraffe.") });
    await telegramSays(c, "7106", tgPhoto("tg-retry", "what is it?"));
    expect(await c.received()).toEqual(["A cat?"]);

    await c.say("/retry");
    advancePastQuietWindow(c.clock, "the retried photo", c.clock.now());
    await c.settle();
    expect(await c.received()).toEqual(["A giraffe."]);
    expect(c.channel.fetched.map((f) => f.id)).toEqual(["tg-retry", "tg-retry"]);
    expect(boxTurns(box).at(-1)?.files).toEqual([imageBlock(PHOTO)]);
  });
});

describe("what Giraffe can't read gets one fixed notice and no model call", () => {
  const unreadable = (lang: "en" | "th") => {
    const text = (NOTICES[lang] as unknown as Record<string, unknown>).fileUnreadable;
    expect(typeof text).toBe("string");
    return text;
  };

  test.each([
    ["a voice note", { id: "7010", type: "audio", duration: 3000, contentProvider: { type: "line" } }],
    ["a sticker", { id: "7011", type: "sticker", packageId: "1", stickerId: "2" }],
    ["a video", { id: "7012", type: "video", duration: 3000, contentProvider: { type: "line" } }],
    ["a file that isn't a PDF", { id: "7013", type: "file", fileName: "notes.docx", fileSize: 2048 }],
    ["a PDF over the size cap", { id: "7014", type: "file", fileName: "big.pdf", fileSize: CAP + 1 }],
  ])("LINE: %s", async (_, message) => {
    const user = lineUser(0x100 + Number(message.id));
    const { box, c } = await boxPerson(user, "line");
    const before = boxTurns(box).length;
    await lineSays(c, user, message);
    expect(await c.received()).toEqual([unreadable("th")]);
    expect(boxTurns(box).length).toBe(before);
    expect(c.channel.fetched).toEqual([]);
    expect(c.model.calls).toHaveLength(0);
  });

  test.each([
    ["a voice note", "7201", { voice: { file_id: "v", file_unique_id: "v", duration: 3, mime_type: "audio/ogg", file_size: 4000 } }],
    ["a sticker", "7202", { sticker: { file_id: "s", file_unique_id: "s", type: "regular", width: 512, height: 512, is_animated: false, is_video: false } }],
    ["a location", "7203", { location: { latitude: 13.7, longitude: 100.5 } }],
    ["a photo over the size cap", "7204", { photo: [{ file_id: "huge", file_unique_id: "h", width: 9000, height: 9000, file_size: CAP + 1 }] }],
  ])("Telegram: %s", async (_, user, message) => {
    const { box, c } = await boxPerson(user, "telegram");
    const before = boxTurns(box).length;
    await telegramSays(c, user, message);
    expect(await c.received()).toEqual([unreadable("en")]);
    expect(boxTurns(box).length).toBe(before);
    expect(c.channel.fetched).toEqual([]);
  });

  test("a photo whose download passes the cap gets the notice and never reaches the box", async () => {
    const user = lineUser(3);
    const { box, c } = await boxPerson(user, "line");
    c.channel.files.set("7020", { bytes: new Uint8Array(CAP + 1), mime: "image/png" });
    const before = boxTurns(box).length;
    await lineSays(c, user, { id: "7020", type: "image", contentProvider: { type: "line" } });
    expect(await c.received()).toEqual([unreadable("th")]);
    expect(boxTurns(box).length).toBe(before);
  });

  test("a photo on a lane that isn't the box gets the notice, with nothing fetched and no model call", async () => {
    const c = await devChat("7300", { model: scripted([]), at: "2099-11-04T10:00", channel: "telegram" });
    await c.consent();
    c.channel.files.set("tg-no-box", { bytes: PHOTO, mime: "image/png" });
    await telegramSays(c, "7300", tgPhoto("tg-no-box", "what is this?"));
    expect(await c.received()).toEqual([unreadable("en")]);
    expect(c.channel.fetched).toEqual([]);
    expect(c.model.calls).toHaveLength(0);
  });

  test("a box image from before file turns gives the notice instead of answering without the photo", async () => {
    const { box, c } = await boxPerson("7301", "telegram");
    box.noFilesRoute = true;
    c.channel.files.set("tg-old-box", { bytes: PHOTO, mime: "image/png" });
    const before = boxTurns(box).length;
    await telegramSays(c, "7301", tgPhoto("tg-old-box"));
    expect(await c.received()).toEqual([unreadable("en")]);
    expect(boxTurns(box).length).toBe(before);
  });

  test("when the box fails on a photo turn, the backup key is never sent a stand-in for it", async () => {
    const { box, provider, c } = await boxPerson("7302", "telegram", { backup: true });
    c.channel.files.set("tg-box-down", { bytes: PHOTO, mime: "image/png" });
    box.replies.push({ kind: "status", status: 503 }, { kind: "status", status: 503 }, { kind: "status", status: 503 });
    await telegramSays(c, "7302", tgPhoto("tg-box-down"));
    for (let i = 0; i < 6; i++) {
      c.clock.set((c.clock.now() + 10 * 60_000) as EpochMs);
      await c.settle();
    }
    expect(await c.received()).toEqual([NOTICES.en.failed]);
    expect(provider.seen).toHaveLength(0);
    expect(boxTurns(box).at(0)?.files).toEqual([imageBlock(PHOTO)]);
  });

  test("a file the provider never serves gets a clear reply after the retries, not a crash or silence", async () => {
    const { box, c } = await boxPerson("7303", "telegram");
    c.channel.files.set("tg-gone", "fail");
    const before = boxTurns(box).length;
    await telegramSays(c, "7303", tgPhoto("tg-gone"));
    for (let i = 0; i < 6; i++) {
      c.clock.set((c.clock.now() + 5 * 60_000) as EpochMs);
      await c.settle();
    }
    const failed = (NOTICES.en as unknown as Record<string, unknown>).fileFailed;
    expect(typeof failed).toBe("string");
    expect(await c.received()).toEqual([failed]);
    expect(c.channel.fetched.length).toBeGreaterThanOrEqual(2);
    expect(boxTurns(box).length).toBe(before);
  });
});

describe("only a pointer to the file is kept, and privacy rules cover it", () => {
  test("the bytes are never stored in the Durable Object or the ledger", async () => {
    const user = lineUser(4);
    const { box, ledger, c } = await boxPerson(user, "line");
    c.channel.files.set("7030", { bytes: PHOTO, mime: "image/png" });
    c.channel.files.set("7031", { bytes: PDF, mime: "application/pdf" });
    box.replies.push({ kind: "reply", step: chat("A giraffe.") }, { kind: "reply", step: chat("A menu.") });
    await lineSays(c, user, { id: "7030", type: "image", contentProvider: { type: "line" } });
    await lineSays(c, user, { id: "7031", type: "file", fileName: "menu.pdf", fileSize: PDF.byteLength });
    expect(boxTurns(box).flatMap((t) => (t.files as unknown[] | undefined) ?? [])).toEqual([imageBlock(PHOTO), pdfBlock(PDF)]);

    for (const marker of [PHOTO_MARKER, PDF_MARKER, b64(PHOTO), b64(PDF)]) {
      expect(await holding(c.agent, marker)).toEqual([]);
      expect(JSON.stringify(ledger.rows)).not.toContain(marker);
    }
    const d1 = await env.LEDGER.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'").all<{ name: string }>();
    for (const { name } of d1.results) {
      const rows = JSON.stringify((await env.LEDGER.prepare(`SELECT * FROM "${name}"`).all()).results);
      for (const marker of [PHOTO_MARKER, PDF_MARKER, b64(PHOTO), b64(PDF)]) expect(rows).not.toContain(marker);
    }
  });

  test.each(["/forget", "/forget all"])("the stored pointer is wiped by %s", async (command) => {
    const user = command === "/forget" ? "7400" : "7401";
    const { box, c } = await boxPerson(user, "telegram");
    const fileId = `tg-pointer-${user}`;
    c.channel.files.set(fileId, { bytes: PHOTO, mime: "image/png" });
    box.replies.push({ kind: "reply", step: chat("A giraffe.") });
    await telegramSays(c, user, tgPhoto(fileId));
    expect(await holding(c.agent, fileId)).not.toEqual([]);

    await c.say(command);
    expect(await holding(c.agent, fileId)).toEqual([]);
  });

  test("the stored pointer is wiped by /erase", async () => {
    const c = await devChat("7402", { model: scripted([]), at: "2099-11-04T10:00", channel: "telegram" });
    await c.consent();
    await telegramSays(c, "7402", tgPhoto("tg-pointer-erase"));
    expect(await holding(c.agent, "tg-pointer-erase")).not.toEqual([]);

    await c.say("/erase");
    const confirm = c.channel.delivered.at(-1)?.button;
    if (!confirm) throw new Error("erase confirmation is missing");
    await c.tap(confirm.data);
    expect(await holding(c.agent, "tg-pointer-erase")).toEqual([]);
  });

  test("nothing is fetched or kept for someone who has not agreed to the current notice", async () => {
    const { box, c } = await boxPerson("7403", "telegram", { connect: false });
    c.channel.files.set("tg-stranger", { bytes: PHOTO, mime: "image/png" });
    box.replies.push({ kind: "reply", step: chat("A giraffe.") });
    await telegramSays(c, "7403", tgPhoto("tg-stranger", "hello"));
    expect(c.channel.fetched).toEqual([]);
    expect(await holding(c.agent, "tg-stranger")).toEqual([]);

    await c.consent();
    await c.say("/claude");
    await c.received();
    await telegramSays(c, "7403", tgPhoto("tg-stranger"));
    expect(c.channel.fetched.map((f) => f.id)).toEqual(["tg-stranger"]);
  });

  test("nothing is fetched or kept for someone who agreed only to an older notice, until they agree again", async () => {
    const { box, c } = await boxPerson("7405", "telegram");
    await runInDurableObject(env.AGENT.get(env.AGENT.idFromName(c.agent)), (_agent, { storage }) => {
      storage.sql.exec("UPDATE admission SET consent_version = ?", CONSENT_VERSION - 1);
    });
    c.channel.files.set("tg-old-consent", { bytes: PHOTO, mime: "image/png" });
    await telegramSays(c, "7405", tgPhoto("tg-old-consent", "what is this?"));
    const button = c.channel.delivered.at(-1)?.button;
    expect(button?.label).toBe(NOTICES.en.consentButton);
    expect(c.channel.fetched).toEqual([]);
    expect(await holding(c.agent, "tg-old-consent")).toEqual([]);

    if (!button) throw new Error("no consent button");
    await c.tap(button.data);
    await c.received();
    box.replies.push({ kind: "reply", step: chat("A giraffe.") });
    await telegramSays(c, "7405", tgPhoto("tg-old-consent"));
    expect(c.channel.fetched.map((f) => f.id)).toEqual(["tg-old-consent"]);
  });

  test("nothing is fetched or kept for a stranger under the invite-only beta", async () => {
    const box = fakeBox({ signedIn: true });
    const c = await devChat("7406", { model: scripted([]), at: "2099-11-04T10:00", box: box.deps, channel: "telegram", admission: "beta" });
    c.channel.files.set("tg-beta-stranger", { bytes: PHOTO, mime: "image/png" });
    await telegramSays(c, "7406", tgPhoto("tg-beta-stranger", "hi"));
    expect((await c.received()).length).toBeGreaterThan(0);
    expect(c.channel.fetched).toEqual([]);
    expect(await holding(c.agent, "tg-beta-stranger")).toEqual([]);
  });

  test("nothing is fetched or kept for a removed person", async () => {
    const { box, c } = await boxPerson("7404", "telegram");
    c.channel.files.set("tg-before-remove", { bytes: PHOTO, mime: "image/png" });
    c.channel.files.set("tg-after-remove", { bytes: PHOTO, mime: "image/png" });
    box.replies.push({ kind: "reply", step: chat("A giraffe.") });
    await telegramSays(c, "7404", tgPhoto("tg-before-remove"));
    expect(c.channel.fetched.map((f) => f.id)).toEqual(["tg-before-remove"]);

    await c.remove();
    await telegramSays(c, "7404", tgPhoto("tg-after-remove"));
    expect(c.channel.fetched.map((f) => f.id)).toEqual(["tg-before-remove"]);
    expect(await holding(c.agent, "tg-after-remove")).toEqual([]);
  });
});

describe("channel adapters", () => {
  const lineEvent = (message: object) => ({
    type: "message", webhookEventId: "01HZMEDIAPARSE0000000000001", timestamp: 4097563200000, mode: "active",
    source: { type: "user", userId: lineUser(9) }, replyToken: "rt", message,
  });
  const lineReceive = async (message: object) => {
    const body = JSON.stringify({ destination: lineUser(10), events: [lineEvent(message)] });
    const signature = createHmac("sha256", LINE_SECRET).update(body).digest("base64");
    const got = await lineChannel({ channelSecret: LINE_SECRET, accessToken: LINE_TOKEN }).receive(new Request("https://agent.test/webhook/line", { method: "POST", body, headers: { "x-line-signature": signature } }));
    if (got.kind !== "accepted") throw new Error("rejected");
    return got.envelopes[0]?.event;
  };

  test("LINE keeps a pointer for a photo or a PDF and names what it can't read", async () => {
    expect(await lineReceive({ id: "11", type: "image", contentProvider: { type: "line" } })).toMatchObject({ kind: "message", text: "", media: { kind: "photo", id: "11" } });
    expect(await lineReceive({ id: "12", type: "file", fileName: "Menu.PDF", fileSize: 3000 })).toMatchObject({ text: "", media: { kind: "pdf", id: "12", size: 3000 } });
    expect(await lineReceive({ id: "13", type: "audio", duration: 1000, contentProvider: { type: "line" } })).toMatchObject({ text: "", unreadable: "voice" });
    expect(await lineReceive({ id: "14", type: "sticker", packageId: "1", stickerId: "2" })).toMatchObject({ text: "", unreadable: "sticker" });
    expect(await lineReceive({ id: "15", type: "file", fileName: "big.pdf", fileSize: CAP + 1 })).toMatchObject({ text: "", unreadable: "too_large" });
    expect(await lineReceive({ id: "16", type: "image", contentProvider: { type: "external", originalContentUrl: "https://example.test/a.jpg" } })).toMatchObject({ unreadable: "photo_elsewhere" });
  });

  test("LINE fetches a file's bytes from its content endpoint and checks what they are", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      seen.push({ url: req.url, auth: req.headers.get("authorization") });
      return new Response(PHOTO, { headers: { "content-type": "image/png" } });
    });
    const line = lineChannel({ channelSecret: LINE_SECRET, accessToken: LINE_TOKEN });
    expect(typeof line.fetchMedia).toBe("function");
    const got = await line.fetchMedia?.({ kind: "photo", id: "21" }, CAP);
    expect(got).toEqual({ kind: "ok", bytes: PHOTO, mime: "image/png" });
    expect(seen).toEqual([{ url: "https://api-data.line.me/v2/bot/message/21/content", auth: `Bearer ${LINE_TOKEN}` }]);
    expect(await line.fetchMedia?.({ kind: "pdf", id: "22" }, CAP)).toEqual({ kind: "unreadable" });
  });

  test("a download past the cap stops early instead of reading the whole file", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(7);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(pulled === 1 ? new Uint8Array([...PNG_HEAD, ...chunk.subarray(8)]) : chunk);
      },
    })));
    const line = lineChannel({ channelSecret: LINE_SECRET, accessToken: LINE_TOKEN });
    expect(typeof line.fetchMedia).toBe("function");
    expect(await line.fetchMedia?.({ kind: "photo", id: "23" }, 1024 * 1024)).toEqual({ kind: "too_large" });
    expect(pulled).toBeLessThanOrEqual(1024 * 1024 / chunk.byteLength + 3);
  });

  test("LINE answers a failed download as failed", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("gone", { status: 404 }));
    const line = lineChannel({ channelSecret: LINE_SECRET, accessToken: LINE_TOKEN });
    expect(typeof line.fetchMedia).toBe("function");
    expect(await line.fetchMedia?.({ kind: "photo", id: "24" }, CAP)).toEqual({ kind: "failed" });
  });

  test("Telegram keeps the photo's largest size that fits, the caption, and a PDF document's pointer", async () => {
    const tg = telegramChannel({ botToken: TELEGRAM_TOKEN, webhookSecret: "A0_-".repeat(8) });
    const receive = async (message: object) => {
      const req = new Request("https://agent.test/webhook/telegram", {
        method: "POST", headers: { "x-telegram-bot-api-secret-token": "A0_-".repeat(8) },
        body: JSON.stringify({ update_id: 1, message: { message_id: 5, date: 4097563200, chat: { id: 42, type: "private" }, ...message } }),
      });
      const got = await tg.receive(req);
      if (got.kind !== "accepted") throw new Error("rejected");
      return got.envelopes[0]?.event;
    };
    const photo = [{ file_id: "p-s", file_unique_id: "1", width: 90, height: 90, file_size: 900 }, { file_id: "p-m", file_unique_id: "2", width: 800, height: 800, file_size: 90_000 }, { file_id: "p-x", file_unique_id: "3", width: 9000, height: 9000, file_size: CAP + 1 }];
    expect(await receive({ photo, caption: "look" })).toMatchObject({ kind: "message", text: "look", media: { kind: "photo", id: "p-m", size: 90_000 } });
    expect(await receive({ document: { file_id: "d", file_unique_id: "d", mime_type: "application/pdf", file_size: 3000 } })).toMatchObject({ text: "", media: { kind: "pdf", id: "d", size: 3000 } });
    expect(await receive({ voice: { file_id: "v", file_unique_id: "v", duration: 2 } })).toMatchObject({ text: "", unreadable: "voice" });
    expect(await receive({ sticker: { file_id: "s", file_unique_id: "s" } })).toMatchObject({ text: "", unreadable: "sticker" });
  });

  test("Telegram downloads through getFile, and the token-bearing file URL never leaves the adapter", async () => {
    const seen: string[] = [];
    const logged: unknown[] = [];
    for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      seen.push(req.url);
      if (req.url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_id: "f", file_unique_id: "u", file_size: PHOTO.byteLength, file_path: "photos/file_1.png" } });
      if (req.url.includes("/file/bot")) throw new TypeError(`fetch failed: ${req.url}`);
      return new Response("no", { status: 404 });
    });
    const tg = telegramChannel({ botToken: TELEGRAM_TOKEN, webhookSecret: "A0_-".repeat(8) });
    expect(typeof tg.fetchMedia).toBe("function");
    const failed = await tg.fetchMedia?.({ kind: "photo", id: "f" }, CAP);
    expect(failed).toEqual({ kind: "failed" });
    expect(seen).toEqual([`https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile`, `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/photos/file_1.png`]);
    expect(JSON.stringify(logged)).not.toContain(TELEGRAM_TOKEN);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (req.url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_id: "f", file_unique_id: "u", file_path: "photos/file_1.png" } });
      return new Response(PHOTO);
    });
    const ok = await tg.fetchMedia?.({ kind: "photo", id: "f" }, CAP);
    expect(ok).toEqual({ kind: "ok", bytes: PHOTO, mime: "image/png" });
  });

  test("a Telegram photo turn stores nothing that holds the bot token", async () => {
    const { box, c } = await boxPerson("7500", "telegram");
    c.channel.files.set("tg-token-check", { bytes: PHOTO, mime: "image/png" });
    box.replies.push({ kind: "reply", step: chat("A giraffe.") });
    await telegramSays(c, "7500", tgPhoto("tg-token-check"));
    expect(boxTurns(box).at(-1)?.files).toEqual([imageBlock(PHOTO)]);
    expect(await holding(c.agent, TELEGRAM_TOKEN)).toEqual([]);
    expect(await holding(c.agent, "api.telegram.org")).toEqual([]);
  });
});

test("the largest allowed file and the longest prompts fit under the box's 8 MiB request limit", async () => {
  let body = "";
  let path = "";
  const client = boxClient(async (input, init) => {
    path = new URL(input).pathname;
    body = String(init?.body ?? "");
    return Response.json({ text: "", calls: [], session: { id: crypto.randomUUID(), resumed: false }, usage: { input_tokens: 1, output_tokens: 1 }, stop: "end" });
  });
  const worst = '"\n'.repeat(40_000);
  const file = new Uint8Array(CAP).fill(0xff);
  file.set(PNG_HEAD);
  await client.agent("https://box.test", "token" as BoxToken, {
    model: "claude-haiku-5-5", append: worst, session: null, turn: worst, fresh: worst, tools: [],
    files: [{ kind: "photo", mime: "image/png", bytes: file }],
  } as Parameters<typeof client.agent>[2]);
  expect(path).toBe("/agent/files");
  expect(body).toContain(b64(file.subarray(0, 30)).slice(0, 36));
  expect(new TextEncoder().encode(body).byteLength).toBeLessThan(8 * 1024 * 1024);
});
