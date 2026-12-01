import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { migrate, MIGRATIONS } from "../src/agent/schema";
import { CONSENT_VERSION, eventKey, parseButton, parseChoice } from "../src/domain";
import { NOTICES } from "../src/notices";
import { billingOn, chat, devChat, local, NOTICE_URL, schedule, scripted, send, turn, type DevChat } from "./testkit";

const joinedAt = "2099-11-04T10:00";
const returnedAt = "2099-11-04T11:00";
const reminderAt = "2099-11-04T11:10";

const stubFor = (c: DevChat) => env.AGENT.get(env.AGENT.idFromName(c.agent));

async function fromOlderNotice(c: DevChat, version: number | null = CONSENT_VERSION - 1) {
  await runInDurableObject(stubFor(c), (_agent, { storage }) => {
    if (!storage.sql.exec("SELECT 1 FROM pragma_table_info('admission') WHERE name = 'consent_version'").toArray().length) return;
    if (version !== null) {
      storage.sql.exec("UPDATE admission SET consent_version = ?", version);
      return;
    }
    storage.sql.exec("ALTER TABLE admission DROP COLUMN consent_version");
    const beforeNotice = MIGRATIONS.indexOf("ALTER TABLE admission ADD COLUMN consent_version INTEGER");
    storage.sql.exec("UPDATE meta SET v = ? WHERE k = 'schema_version'", String(beforeNotice));
    migrate(storage);
    expect(storage.sql.exec("SELECT consent_version FROM admission").one()).toEqual({ consent_version: null });
  });
}

async function expectConsentNotice(c: DevChat): Promise<string> {
  expect(await c.received()).toEqual([NOTICES.en.privacy(NOTICE_URL)]);
  const button = c.channel.delivered.at(-1)?.button;
  expect(button?.label).toBe(NOTICES.en.consentButton);
  if (!button) throw new Error("missing consent button");
  expect(parseButton(button.data)?.choice).toEqual({ kind: "consent", version: CONSENT_VERSION });
  return button.data;
}

test("an older consent holds replies and commands until one renewal, without keeping the messages or interrupting a reminder", async () => {
  const model = scripted([
    turn({ actions: [send("Reminder booked."), schedule("renewal-test", reminderAt, "Call Mum")] }),
    chat("Call Mum now."),
    chat("Answer after consent."),
  ]);
  const c = await devChat("7201", { model, at: joinedAt, channel: "telegram", billing: billingOn().deps });
  await c.consent();
  const original = await c.snapshot();
  await c.say("Remind me to call Mum in an hour.");
  expect(await c.received()).toEqual(["Reminder booked."]);
  // Move directly to the next contact so the reminder can fire while consent is pending.
  c.clock.set(local(returnedAt));
  await fromOlderNotice(c);

  await c.say("Before-tap text");
  await expectConsentNotice(c);
  await c.event({ kind: "lifecycle", change: "follow", at: c.clock.now() });
  await expectConsentNotice(c);
  await c.tap("b");
  await expectConsentNotice(c);
  await c.say("/memory");
  const current = await expectConsentNotice(c);
  expect(model.calls).toHaveLength(1);
  expect(c.logs("admission").map(({ change }) => change)).toEqual(["consented"]);

  await c.advanceTo(reminderAt);
  expect(await c.received()).toContain("Call Mum now.");
  expect(model.calls).toHaveLength(2);

  await c.tap(current);
  expect(await c.received()).toHaveLength(1);
  await c.tap(current);
  expect(await c.received()).toEqual([]);
  expect(c.logs("admission").map(({ at, change }) => ({ at, change }))).toEqual([
    { at: local(joinedAt), change: "consented" },
    { at: local(reminderAt), change: "consented" },
  ]);
  const renewed = await c.snapshot();
  expect(renewed.admission).toEqual(original.admission);
  expect(renewed.plan).toEqual(original.plan);

  await c.say("After-tap text");
  expect(await c.received()).toEqual(["Answer after consent."]);
  expect(JSON.stringify(model.calls)).not.toContain("Before-tap text");
  expect(JSON.stringify(await c.snapshot())).not.toContain("Before-tap text");
  await runInDurableObject(stubFor(c), (_agent, { storage }) => {
    expect(storage.sql.exec("SELECT consent_version FROM admission").one()).toEqual({ consent_version: CONSENT_VERSION });
    expect(storage.sql.exec("SELECT 1 FROM inbox WHERE payload LIKE '%Before-tap text%'").toArray()).toEqual([]);
  });
});

test("an admission from the previous schema requires the current notice", async () => {
  const c = await devChat("7202", { model: scripted([chat("Unexpected answer.")]), at: joinedAt, channel: "telegram" });
  await c.consent();
  await fromOlderNotice(c, null);

  await c.say("hello");
  await expectConsentNotice(c);
  expect(c.model.calls).toHaveLength(0);
});

for (const version of [null, CONSENT_VERSION - 1]) {
  test(`a queued consent tap with version ${version} neither admits nor renews`, async () => {
    const newcomer = await devChat("7203", { model: scripted([]), at: joinedAt, channel: "telegram" });
    const returning = await devChat("7204", { model: scripted([]), at: joinedAt, channel: "telegram" });
    await newcomer.say("hello");
    await newcomer.received();
    await returning.consent();
    await fromOlderNotice(returning);
    expect(parseChoice(version === null ? "c" : `c${version}`)).toBeNull();

    for (const c of [newcomer, returning]) {
      const now = c.clock.now();
      await runInDurableObject(stubFor(c), (_agent, { storage }) => {
        const choice = version === null ? { kind: "consent" } : { kind: "consent", version };
        storage.sql.exec(
          "INSERT INTO inbox (event_key, kind, payload, received_at, ready_at) VALUES (?, 'choice', ?, ?, ?)",
          eventKey.telegram(7205), JSON.stringify({ kind: "choice", choice, at: now }), now, now,
        );
      });
      await c.settle();
      await expectConsentNotice(c);
    }

    expect((await newcomer.snapshot()).admission.state).toBe("stranger");
    expect(newcomer.logs("admission")).toEqual([]);
    expect(returning.logs("admission").map(({ change }) => change)).toEqual(["consented"]);
  });
}

test("a failed renewal write leaves the old consent in place and produces no renewal receipt", async () => {
  const c = await devChat("7206", { model: scripted([chat("Unexpected answer.")]), at: joinedAt, channel: "telegram" });
  await c.consent();
  await fromOlderNotice(c);
  await c.say("hello");
  const current = await expectConsentNotice(c);

  await runInDurableObject(stubFor(c), (_agent, { storage }) => {
    storage.sql.exec(`CREATE TRIGGER fail_renewal BEFORE UPDATE OF consent_version ON admission
      WHEN NEW.consent_version = ${CONSENT_VERSION} BEGIN SELECT RAISE(ABORT, 'renewal unavailable'); END`);
  });
  await c.tap(current);
  await c.advanceTo("2099-11-04T10:30");
  expect(await c.received()).not.toContain(NOTICES.en.consentRenewed);
  expect(c.logs("admission").map(({ change }) => change)).toEqual(["consented"]);

  await c.say("still before the tap");
  const retry = await expectConsentNotice(c);
  expect(c.model.calls).toEqual([]);
  await runInDurableObject(stubFor(c), (_agent, { storage }) => {
    storage.sql.exec("DROP TRIGGER fail_renewal");
  });
  await c.tap(retry);
  expect(await c.received()).toEqual([NOTICES.en.consentRenewed]);
  expect(c.logs("admission").map(({ change }) => change)).toEqual(["consented", "consented"]);
});
