import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { commandOf } from "../src/agent/commands";
import { devChat, fakeBox, giveKey, scripted, send, turn } from "./testkit";

const AT = "2099-11-04T10:00";
const channel = (lang: "en" | "th") => (lang === "th" ? "line" as const : "telegram" as const);

test.each(["/status", "/STATUS", "status", "status?", "what's my status", "whats my status?", "my status", "สถานะ", "เช็คสถานะ?"])("recognizes the status command %j", (text) => {
  expect(commandOf({ kind: "message", text: `  ${text}  ` })).toEqual({ kind: "status" });
});
test("does not recognize a longer message as a status command", () => {
  expect(commandOf({ kind: "message", text: "status please" })).toBeNull();
});

test.each([
  { lang: "en" as const, user: "status-claude-en", state: "Claude plan: signed out", turns: "Box turns this month (UTC): 1", allowance: "Anthropic does not publish your remaining Claude plan allowance" },
  { lang: "th" as const, user: "status-claude-th", state: "แพ็กเกจ Claude: ออกจากระบบอยู่", turns: "ใช้กล่องไป 1 ครั้ง", allowance: "Anthropic ไม่ได้บอกปริมาณการใช้งานแพ็กเกจ Claude ที่เหลือ" },
])("status reports a signed-out Claude box and this month's box turns in $lang", async ({ lang, user, state, turns, allowance }) => {
  const box = fakeBox({ signedIn: true });
  const c = await devChat(user, { model: null, at: AT, box: box.deps, channel: channel(lang) });
  await c.consent();
  await c.say("/claude");
  await c.received();

  box.replies.push({ kind: "reply", step: turn({ actions: [send("Hi.")] }) });
  await c.say("hello");
  await c.received();
  box.replies.push({ kind: "signed_out" });
  await c.say("are you there?");
  await c.received();

  const callsBefore = c.logs("model_call").length;
  await c.say("/status");
  const [text] = await c.received();
  expect(text).toContain(state);
  expect(text).toContain(turns);
  expect(text).toContain(allowance);
  expect(c.logs("model_call")).toHaveLength(callsBefore);
});

test.each([
  { lang: "en" as const, user: "status-key-en", keyLine: "API key: OpenCode Go, claude-haiku-5-5, ending 6789", spend: "This month: $1.23 of your $5.00 limit." },
  { lang: "th" as const, user: "status-key-th", keyLine: "API key: OpenCode Go, claude-haiku-5-5, ลงท้ายด้วย 6789", spend: "เดือนนี้ใช้ไป $1.23 จากวงเงิน $5.00" },
])("status reports a key's provider, model, spend, and cap in $lang", async ({ lang, user, keyLine, spend }) => {
  const c = await devChat(user, { model: null, at: AT, channel: channel(lang) });
  await c.consent();
  await c.say("status");
  await c.received();
  await giveKey(c.agent);
  const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
  await runInDurableObject(stub, (_, { storage: { sql } }) => {
    sql.exec("INSERT INTO spend_month (scope, month, spent_micro) VALUES ('byok', '2099-11', 1234000)");
  });

  const callsBefore = c.logs("model_call").length;
  await c.say("/STATUS");
  const [text] = await c.received();
  expect(text).toContain(keyLine);
  expect(text).toContain(spend);
  expect(c.logs("model_call")).toHaveLength(callsBefore);
});

test.each([
  { lang: "en" as const, user: "status-both-en", plan: "Claude plan: connected and ready", backup: "It backs up your Claude plan." },
  { lang: "th" as const, user: "status-both-th", plan: "แพ็กเกจ Claude: เชื่อมแล้วและพร้อมใช้งาน", backup: "key นี้เป็นตัวสำรองของ Claude ค่ะ" },
])("status reports a Claude plan with a backup key in $lang", async ({ lang, user, plan, backup }) => {
  const box = fakeBox({ signedIn: true });
  const c = await devChat(user, { model: null, at: AT, box: box.deps, channel: channel(lang) });
  await c.consent();
  await c.say("/claude");
  await c.received();
  await giveKey(c.agent, { backup: true });

  await c.say("status");
  const [text] = await c.received();
  expect(text).toContain(plan);
  expect(text).toContain(backup);
});

test.each([
  { lang: "en" as const, user: "status-none-en", text: "Nothing is connected yet. Send /claude to connect your Claude plan, or /key to add an API key." },
  { lang: "th" as const, user: "status-none-th", text: "ยังไม่ได้เชื่อม AI อะไรไว้เลยค่ะ ส่ง /claude เพื่อเชื่อมแพ็กเกจ Claude หรือ /key เพื่อใส่ API key" },
])("status says when nothing is connected in $lang", async ({ lang, user, text }) => {
  const c = await devChat(user, { model: null, at: AT, channel: channel(lang) });
  await c.consent();
  await c.say("my status?");
  expect(await c.received()).toEqual([text]);
});

test.each([
  { lang: "en" as const, user: "status-plain-en", ask: "what's my status?", answer: "Nothing is connected yet." },
  { lang: "th" as const, user: "status-plain-th", ask: "เช็คสถานะ?", answer: "ยังไม่ได้เชื่อม AI อะไรไว้เลยค่ะ" },
])("a plain-language status question needs no model call in $lang", async ({ lang, user, ask, answer }) => {
  const model = scripted([]);
  const c = await devChat(user, { model, at: AT, channel: channel(lang) });
  await c.consent();
  await c.say(ask);
  const [text] = await c.received();
  expect(text).toContain(answer);
  expect(model.calls).toEqual([]);
  expect(c.logs("model_call")).toEqual([]);
});

test("account erase wipes monthly box turn counts", async () => {
  const c = await devChat("status-erase", { model: null, at: AT });
  await c.say("/status");
  await c.received();
  const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
  await runInDurableObject(stub, (_, { storage: { sql } }) => {
    sql.exec("INSERT INTO box_turn_month (month, turns) VALUES ('2099-11', 3)");
  });
  await runInDurableObject(stub, (agent) => agent.withDeps({ firstContactConsent: true }));

  await c.say("/erase");
  const confirm = c.channel.delivered.at(-1)?.button;
  if (!confirm) throw new Error("erase confirmation is missing");
  await c.tap(confirm.data);

  const rows = await runInDurableObject(stub, (_, { storage: { sql } }) => sql.exec("SELECT * FROM box_turn_month").toArray());
  expect(rows).toEqual([]);
});
