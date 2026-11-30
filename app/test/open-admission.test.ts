import { env, runInDurableObject } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { NOTICES } from "../src/notices";
import { billingOn, chat, devChat, local, memoryLedger, NOTICE_URL, postTelegramUpdate, scripted } from "./testkit";

test("open sign-up starts the full trial at consent even after a 21-day wait", async () => {
  const model = scripted([chat("Hi!")]);
  const c = await devChat("6106", { model, at: "2099-11-04T10:00", channel: "telegram", billing: billingOn().deps });

  await c.say("hello");
  c.clock.set(local("2099-11-25T10:00"));
  const button = c.channel.delivered.at(-1)?.button;
  if (button) await c.tap(button.data);

  expect((await c.snapshot()).plan).toEqual({ kind: "trial", endsAt: local("2099-12-09T10:00") });
  expect(c.logs("admission").map(({ at, change }) => ({ at, change }))).toEqual([
    { at: local("2099-11-25T10:00"), change: "consented" },
  ]);
  expect(model.calls).toHaveLength(0);
  await c.received();
  await c.say("hello again");
  expect(await c.received()).toEqual(["Hi!"]);
});

test("a tap from an older beta consent message leaves the person waiting", async () => {
  const c = await devChat("6108", { model: scripted([]), at: "2099-11-04T10:00", channel: "telegram", admission: "beta" });
  await env.LEDGER.prepare("INSERT INTO invite_code (code, cohort, half, issuer, created_at) VALUES (?, 'recruit', 'intl_telegram', 'operator', 0)").bind("K7P3QZ").run();
  await c.say("/join K7P3QZ");
  expect((await c.snapshot()).admission.state).toBe("consenting");

  const from = { id: 6108, is_bot: false, first_name: "Pim" };
  const callback = {
    update_id: 1,
    callback_query: { id: "stale-consent", from, message: { chat: { id: 6108, type: "private" } }, data: "c" },
  };
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true }));
  try {
    expect((await postTelegramUpdate(callback, { ADMISSION: "beta" })).status).toBe(200);
  } finally {
    fetchMock.mockRestore();
  }
  await c.settle();

  expect((await c.snapshot()).admission.state).toBe("consenting");
  expect(c.logs("admission").map(({ change }) => change)).toEqual(["consenting"]);
});

test("the first-contact button works after 21 days without processing the first message or extending the trial on replay", async () => {
  const model = scripted([chat("Hi!")]);
  const c = await devChat("6109", { model, at: "2099-11-04T10:00", channel: "telegram", billing: billingOn().deps });
  await runInDurableObject(env.AGENT.get(env.AGENT.idFromName(c.agent)), (agent) => agent.withDeps({ firstContactConsent: true }));

  await c.say("/memory");
  expect(await c.received()).toEqual([NOTICES.en.privacy(NOTICE_URL)]);
  const button = c.channel.delivered.at(-1)?.button;
  expect(button).toMatchObject({ label: NOTICES.en.consentButton, data: expect.stringMatching(/^s2:/) });
  if (!button) throw new Error("missing consent button");
  expect((await c.snapshot()).agent).toBeNull();
  expect(c.logs("admission")).toEqual([]);
  expect(model.calls).toEqual([]);

  await c.advanceTo("2099-11-25T10:00");
  await c.tap(button.data);
  await c.advanceTo("2099-11-25T10:01");
  await c.tap(button.data);
  expect(await c.received()).toEqual([NOTICES.en.welcome]);
  expect((await c.snapshot()).plan).toEqual({ kind: "trial", endsAt: local("2099-12-09T10:00") });
  expect(c.logs("admission").map(({ at, change }) => ({ at, change }))).toEqual([
    { at: local("2099-11-25T10:00"), change: "consented" },
  ]);
  expect(model.calls).toEqual([]);
  await c.say("hello again");
  expect(await c.received()).toEqual(["Hi!"]);
});

test("when every beta seat claim fails, the tap grants no admission or model access", async () => {
  const ledger = memoryLedger();
  const claim = vi.spyOn(ledger, "claimSeat").mockRejectedValue(new Error("ledger unavailable"));
  const c = await devChat("6110", { model: scripted([]), at: "2099-11-04T10:00", channel: "telegram", admission: "beta", ledger });
  await runInDurableObject(env.AGENT.get(env.AGENT.idFromName(c.agent)), (agent) => agent.withDeps({ firstContactConsent: true }));
  await c.say("/join K7P3QZ");
  const button = c.channel.delivered.at(-1)?.button;
  if (!button) throw new Error("missing consent button");

  await c.tap(button.data);
  await c.advanceTo("2099-11-04T10:10");

  expect(claim.mock.calls.length).toBeGreaterThan(1);
  expect((await c.snapshot()).admission.state).toBe("stranger");
  expect(c.logs("admission")).toEqual([]);
  expect(c.model.calls).toEqual([]);
  expect(await c.received()).toEqual([NOTICES.en.privacy(NOTICE_URL), NOTICES.en.billingBusy]);
});
