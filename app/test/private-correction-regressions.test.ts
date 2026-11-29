import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { chat, devChat, holding, local, postTelegramUpdate, scripted, send, turn } from "./testkit";

const PRIVATE = "lantern-hint-970";

test("a private turn is absent from each of the next three model requests", async () => {
  const model = scripted([
    turn({ actions: [{ type: "dont_remember" }, send(`I heard ${PRIVATE}.`)] }),
    chat("First reply."),
    chat("Second reply."),
    chat("Third reply."),
  ]);
  const c = await devChat("private-next-prompts", { model, at: "2099-11-04T10:00" });
  await c.say(`Don't remember this: ${PRIVATE}`);
  expect(await c.received()).toEqual([`I heard ${PRIVATE}.`]);
  expect(model.calls[0].user).toContain(PRIVATE);

  for (const text of ["First follow-up.", "Second follow-up.", "Third follow-up."]) {
    await c.say(text);
    expect.soft(model.calls.at(-1)?.user).toContain(text);
    expect.soft(model.calls.at(-1)?.user).not.toContain(PRIVATE);
  }
  model.assertDone();
});

test("a delivered private reply leaves no text in the outbox", async () => {
  const reply = `I heard ${PRIVATE}.`;
  const model = scripted([turn({ actions: [{ type: "dont_remember" }, send(reply)] })]);
  const c = await devChat("private-delivered-copy", { model, at: "2099-11-04T10:00" });
  await c.say(`Don't remember this: ${PRIVATE}`);

  expect(await c.received()).toEqual([reply]);
  expect((await c.snapshot()).outbox).toEqual([expect.objectContaining({ status: "sent", texts: [] })]);
});

test("a private reply survives a failed delivery attempt and is cleared after retry", async () => {
  const reply = `I heard ${PRIVATE}.`;
  const model = scripted([turn({ actions: [{ type: "dont_remember" }, send(reply)] })]);
  const c = await devChat("private-retry-copy", {
    model, at: "2099-11-04T10:00", deliveries: [{ kind: "retry", afterMs: 5_000 }],
  });
  await c.say(`Don't remember this: ${PRIVATE}`);
  expect(await c.received()).toEqual([]);
  expect((await c.snapshot()).outbox).toEqual([expect.objectContaining({ status: "pending", texts: [reply] })]);

  await c.advanceTo("2099-11-04T10:01");
  expect(await c.received()).toEqual([reply]);
  expect((await c.snapshot()).outbox).toEqual([expect.objectContaining({ status: "sent", texts: [] })]);
});

test("an overflowing correction removes the wrong words and replaces the false success reply", async () => {
  const wrong = "fox";
  const note = `Bird list: ${"fox ".repeat(70).trimEnd()}`;
  const right = "aardvark".repeat(37);
  const model = scripted([
    turn({ actions: [{ type: "remember", note }, send("I noted fox.")] }),
    turn({ actions: [{ type: "correct", wrong, right }, send("Fixed.")] }),
    chat("Hello."),
  ]);
  const c = await devChat("correction-overflow-reply", { model, at: "2099-11-04T10:00" });
  await c.say("Remember these fox entries.");
  await c.received();
  const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
  await runInDurableObject(stub, (_agent, { storage }) => {
    storage.sql.exec("UPDATE memory SET summary = 'The animal was fox.'");
  });

  await c.say("The animal's name is wrong.");
  const reply = await c.received();
  expect.soft(reply.join("\n")).not.toContain("Fixed.");
  expect.soft(reply.join("\n")).toContain("couldn't save the replacement");
  expect.soft(await holding(c.agent, wrong)).toEqual([]);

  await c.say("What do you remember?");
  expect.soft(model.calls.at(-1)?.user).not.toContain(wrong);
  expect(model.calls.at(-1)?.user).toContain("Bird list:");
});

test("Telegram does not give a private message's later edit to the model", async () => {
  const user = 10517;
  const model = scripted([
    turn({ actions: [{ type: "dont_remember" }, send("I heard you.")] }),
    chat("An ordinary reply."),
  ]);
  const c = await devChat(String(user), { model, at: "2099-11-04T10:00", channel: "telegram" });
  await c.consent();
  const message = { chat: { id: user, type: "private" }, message_id: 91, date: c.clock.now() / 1000 };
  expect((await postTelegramUpdate({ update_id: 61, message: { ...message, text: "Don't remember this: my hint is orchid." } })).status).toBe(200);
  await c.advanceTo("2099-11-04T10:01");
  const firstReply = await c.received();

  expect((await postTelegramUpdate({
    update_id: 62, edited_message: { ...message, edit_date: c.clock.now() / 1000, text: `The revised hint is ${PRIVATE}.` },
  })).status).toBe(200);
  c.clock.set(local("2099-11-04T10:02"));
  await c.settle();

  expect.soft(model.calls.map((call) => call.user).join("\n")).not.toContain(PRIVATE);
  expect.soft(await c.received()).toEqual([]);
  expect(firstReply).toEqual(["I heard you."]);
});
