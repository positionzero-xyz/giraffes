import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { parseButton, parseInviteCode, type EpochMs, type InviteCode } from "../src/domain";
import { NOTICES } from "../src/notices";
import { chat, devChat, scripted, type DevChat } from "./testkit";

const KEPT_EN =
  "You're no longer in the beta, so Giraffe keeps one record for 2 years to keep the removal in place: a code made from your chat account ID. It can't be turned back into the ID and holds none of your messages.";
const KEPT_TH =
  "คุณไม่ได้อยู่ในรุ่นทดลองแล้ว Giraffe จึงเก็บบันทึกไว้ 1 รายการเป็นเวลา 2 ปีเพื่อให้การนำออกยังมีผล คือรหัสที่แปลงมาจาก ID บัญชีแชตของคุณ ซึ่งแปลงกลับเป็น ID ไม่ได้ และไม่มีข้อความของคุณ";
const TWO_YEARS_MS = 730 * 24 * 60 * 60_000;

async function askForConsent(c: DevChat): Promise<void> {
  await runInDurableObject(env.AGENT.get(env.AGENT.idFromName(c.agent)), (agent) => agent.withDeps({ firstContactConsent: true }));
}

async function press(c: DevChat, data: string): Promise<void> {
  const tapped = parseButton(data);
  if (!tapped) throw new Error(`not a button: ${data}`);
  await c.event({ kind: "choice", choice: tapped.choice, at: c.clock.now(), ...(tapped.epoch ? { epoch: tapped.epoch } : {}) });
}

/** Takes whatever button the last reply offered, as a person trying to use Giraffe would. */
async function tapOffered(c: DevChat): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const button = c.channel.delivered.at(-1)?.button;
    if (!button) return;
    await press(c, button.data);
  }
}

/** A minute passes, so the next message comes after the moment a fresh start began. */
const later = (c: DevChat) => c.clock.set((c.clock.now() + 60_000) as EpochMs);

async function join(c: DevChat, text = "hi"): Promise<void> {
  await c.say(text);
  await tapOffered(c);
  later(c);
}

async function erase(c: DevChat): Promise<string> {
  later(c);
  await c.say("/erase");
  const confirm = c.channel.delivered.at(-1)?.button;
  if (!confirm) throw new Error("erase confirmation is missing");
  await press(c, confirm.data);
  expect((await c.snapshot()).agent).toBeNull();
  later(c);
  return c.channel.delivered.at(-1)?.text ?? "";
}

async function mint(code: string): Promise<InviteCode> {
  await env.LEDGER.prepare("INSERT INTO invite_code (code, cohort, half, issuer, created_at) VALUES (?, 'recruit', 'intl_telegram', 'operator', 0)").bind(code).run();
  const parsed = parseInviteCode(code);
  if (!parsed) throw new Error(`not a code: ${code}`);
  return parsed;
}

const keptRows = async () => (await env.LEDGER.prepare("SELECT * FROM beta_removal").all<Record<string, unknown>>()).results;

test("a removed person who erases and taps Start again is told they are no longer in the beta", async () => {
  const model = scripted([chat("Hi."), chat("Hello."), chat("Welcome back.")]);
  const c = await devChat("removed-start", { model, at: "2099-11-04T10:00" });
  await askForConsent(c);
  await join(c);
  await c.say("hello");
  const served = model.calls.length;
  expect(served).toBeGreaterThan(0);
  await c.remove();
  await erase(c);

  await join(c, "/start");
  await c.say("are you there?");

  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);
  expect(c.channel.delivered.at(-1)?.button).toBeUndefined();
  expect(model.calls).toHaveLength(served);
  expect((await c.snapshot()).admission.state).not.toBe("admitted");
});

test("a removed person who erases and brings a fresh invite code to the beta is told they are no longer in the beta", async () => {
  const model = scripted([chat("Hi."), chat("Welcome back.")]);
  const c = await devChat("4401", { model, at: "2099-11-04T10:00", admission: "beta", channel: "telegram" });
  await askForConsent(c);
  await join(c, `/join ${await mint("K7P3QZ")}`);
  await c.say("hello");
  const served = model.calls.length;
  expect(served).toBeGreaterThan(0);
  await c.remove();
  await erase(c);

  await join(c, `/join ${await mint("M4R8TW")}`);
  await c.say("are you there?");

  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);
  expect(model.calls).toHaveLength(served);
  expect((await env.LEDGER.prepare("SELECT code FROM enrollment WHERE agent_key = ?").bind(c.agent).all()).results).toEqual([]);
});

test("a removed dev-channel person who erases is not admitted again on their next message", async () => {
  const model = scripted([chat("Hi."), chat("Welcome back.")]);
  const c = await devChat("removed-dev", { model, at: "2099-11-04T10:00" });
  await c.say("hi");
  await c.remove();
  await erase(c);

  await c.say("hello again");

  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);
  expect(model.calls).toHaveLength(1);
  expect((await c.snapshot()).agent).toBeNull();
});

test("a removed person's erase receipt names the one record kept, in English, and no chat account ID is kept", async () => {
  const c = await devChat("removed-receipt", { model: scripted([chat("Hi.")]), at: "2099-11-04T10:00" });
  await c.say("hi");
  await c.remove();

  const receipt = await erase(c);

  expect(receipt).toContain(KEPT_EN);
  expect(receipt).not.toContain("To start fresh");
  const rows = await keptRows();
  expect(rows).toHaveLength(1);
  expect(Object.keys(rows[0]).sort()).toEqual(["account_hash", "kept_until"]);
  expect(rows[0].account_hash).toMatch(/^[0-9a-f]{64}$/);
  expect(String(rows[0].account_hash)).not.toContain("removed-receipt");
  expect(rows[0].kept_until).toBe(c.clock.now() - 60_000 + TWO_YEARS_MS);
});

test("a removed person's erase receipt names the one record kept, in Thai", async () => {
  const c = await devChat("Uremovedthai", { model: scripted([chat("สวัสดีค่ะ")]), at: "2099-11-04T10:00", channel: "line" });
  await c.say("สวัสดี");
  await c.remove();

  const receipt = await erase(c);

  expect(receipt).toContain(KEPT_TH);
  expect(receipt).not.toContain("หากต้องการเริ่มใหม่");
});

test("a person who was never removed gets the usual receipt and no record is kept", async () => {
  const c = await devChat("not-removed", { model: scripted([chat("Hi.")]), at: "2099-11-04T10:00" });
  await c.say("hi");

  const receipt = await erase(c);

  expect(receipt).toContain("To start fresh, send /start and tap Start.");
  expect(receipt).not.toContain(KEPT_EN);
  expect(await keptRows()).toEqual([]);
});

test("the kept record ends after 2 years, and the person is offered Start like anyone new", async () => {
  const c = await devChat("removed-expired", { model: scripted([chat("Hi.")]), at: "2099-11-04T10:00" });
  await askForConsent(c);
  await join(c);
  await c.remove();
  await erase(c);
  await c.say("/start");
  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);

  c.clock.set((c.clock.now() + TWO_YEARS_MS) as EpochMs);
  await c.say("/start");

  expect(c.channel.delivered.at(-1)?.button?.label).toBe("Start");
});

test("the operator's re-admit clears the kept record, so an erased person is offered Start again", async () => {
  const model = scripted([chat("Hi."), chat("Hello."), chat("Welcome."), chat("Welcome back.")]);
  const c = await devChat("readmit-erased", { model, at: "2099-11-04T10:00" });
  await askForConsent(c);
  await join(c);
  await c.say("hello");
  await c.remove();
  await erase(c);
  await c.say("/start");
  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);

  expect(await env.AGENT.get(env.AGENT.idFromName(c.agent)).readmit(c.agent)).toBe("readmitted");
  await join(c, "/start");
  await c.say("hello again");

  expect(await keptRows()).toEqual([]);
  expect((await c.snapshot()).admission.state).toBe("admitted");
  expect(c.channel.delivered.at(-1)?.text).toBe("Welcome back.");
});

test("the operator's re-admit lets a removed person who never erased use Giraffe again", async () => {
  const model = scripted([chat("Hi."), chat("Welcome back.")]);
  const c = await devChat("readmit-kept", { model, at: "2099-11-04T10:00" });
  await c.say("hi");
  await c.remove();
  await c.say("still there?");
  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);

  expect(await env.AGENT.get(env.AGENT.idFromName(c.agent)).readmit(c.agent)).toBe("readmitted");
  await c.say("hello again");

  expect(c.channel.delivered.at(-1)?.text).toBe("Welcome back.");
  expect((await c.snapshot()).admission.state).toBe("admitted");
});

test("when the kept records can't be read, a new person's first message is refused unstored, and a retry gets in", async () => {
  const model = scripted([chat("Hi.")]);
  const c = await devChat("5501", { model, at: "2099-11-04T10:00", channel: "telegram" });
  await env.LEDGER.prepare("DROP TABLE IF EXISTS beta_removal").run();

  await expect(c.post("hi")).rejects.toThrow();
  expect((await c.snapshot()).agent).toBeNull();
  expect(c.channel.delivered).toEqual([]);

  await env.LEDGER.prepare("CREATE TABLE beta_removal (account_hash TEXT PRIMARY KEY, kept_until INTEGER NOT NULL)").run();
  await c.say("hi");
  expect(c.channel.delivered.at(-1)?.text).toBe("Hi.");
});
