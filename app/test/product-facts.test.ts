import { expect, test } from "vitest";
import { ACCOUNT_COPY } from "../src/agent/account";
import { DEFAULT_AMOUNTS } from "../src/billing/setup";
import { OUTREACH } from "../src/policy/outreach";
import { billingOn, chat, devChat, fakeBox, fakeProvider, giveKey, NOTICE_URL, send } from "./testkit";

const AT = "2099-11-04T10:00";
const quietHours = [OUTREACH.quietStartHour, OUTREACH.quietEndHour].map((hour) => `${String(hour).padStart(2, "0")}:00`);

function factsFrom(system: unknown, heading: string): string {
  expect(system).toEqual(expect.any(String));
  const facts = String(system).split(`\n\n${heading}\n`)[1]?.split("\n\n")[0] ?? "";
  expect(facts).not.toBe("");
  expect(`${heading}\n${facts}`.length + 2).toBeLessThan(1_200);
  return facts;
}

function expectSharedFacts(facts: string, confirmButton: string) {
  for (const value of [...quietHours, "/erase", "/forget", "/export", "/memory", "/plan", "/key", confirmButton, NOTICE_URL]) {
    expect(facts).toContain(value);
  }
  expect(facts).not.toMatch(/anthropic|claude|haiku|sonnet|opus|openai|gpt|gemini|mistral|qwen|brave|cloudflare|fly\.io|stripe/i);
}

test.each([17, 31])("the key provider gets English facts with the configured %i-day trial", async (trialDays) => {
  const billing = billingOn({ TRIAL_DAYS: String(trialDays) });
  const provider = fakeProvider([{ kind: "output", value: { actions: [send("Yes, I'm AI.")], tasks: [], about: "" } }]);
  const c = await devChat(`key-facts-${trialDays}`, { model: null, provider, at: AT, billing: billing.deps });
  await giveKey(c.agent, { provider: "alibaba" });
  await c.say("Are you a bot?");
  expect(await c.received()).toEqual(["Yes, I'm AI."]);

  const messages = provider.seen[0]?.body.messages;
  const facts = factsFrom(Array.isArray(messages) ? messages[0]?.content : undefined, "Giraffe facts");
  expectSharedFacts(facts, ACCOUNT_COPY.en.confirmButton);
  expect(facts).toContain("Giraffe is an AI assistant");
  expect(facts).toContain("/block");
  expect(facts).toContain(`${trialDays}-day trial`);
  expect(facts).toContain(`Standard ${DEFAULT_AMOUNTS.standard / 100} THB/month`);
  expect(facts).toContain(`Plus ${DEFAULT_AMOUNTS.plus / 100} THB/month`);
  expect(facts).toContain(`extra Plus seat ${DEFAULT_AMOUNTS.seat / 100} THB/month`);
  expect(facts).not.toContain("AI included");
  expect(facts).toContain("outside Thailand");
  expect(facts).not.toContain("/connect");
});

test("the box gets Thai facts and the vendor-free connection command works", async () => {
  const box = fakeBox({ signedIn: true });
  const c = await devChat("U0123456789abcdef0123456789abcdef", { model: null, at: AT, box: box.deps, channel: "line" });
  await c.say("/claude");
  await c.consent();
  await c.say("/claude");
  expect((await c.snapshot()).box?.state).toBe("signed_in");
  await c.received();

  box.replies.push({ kind: "reply", step: chat("เป็นผู้ช่วย AI ค่ะ") });
  await c.say("เป็นบอทหรือเปล่า");
  expect(await c.received()).toEqual(["เป็นผู้ช่วย AI ค่ะ"]);

  const facts = factsFrom(box.parses[0]?.agent?.append, "ข้อมูลเกี่ยวกับ Giraffe");
  expectSharedFacts(facts, ACCOUNT_COPY.th.confirmButton);
  expect(facts).toContain("Giraffe เป็นผู้ช่วย AI");
  expect(facts).toContain("รุ่นทดลองฟรี");
  expect(facts).toContain("/connect");
  expect(facts).toContain("นอกประเทศไทย");
  expect(facts).not.toContain("/block");

  await c.say("/connect");
  expect(c.logs("turn").at(-1)?.outcome).toBe("no_model");
});
