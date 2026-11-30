import { createExecutionContext, createScheduledController, env, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import worker from "../src/worker";
import type { Env } from "../src/config";
import { CONSENT_VERSION, parseButton, parseInviteCode, type EpochMs, type InviteCode } from "../src/domain";
import { NOTICES } from "../src/notices";
import { billingOn, chat, devChat, NOTICE_URL, postTelegramUpdate, scripted, TEST_KEY_SECRET, TEST_KEYS, type DevChat } from "./testkit";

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

const REMOVAL_SECRET = (env as Env).REMOVAL_MARK_SECRET ?? null;

async function setRemovalSecret(c: DevChat, removalSecret: string | null): Promise<void> {
  await runInDurableObject(env.AGENT.get(env.AGENT.idFromName(c.agent)), (agent) => agent.withDeps({ removalSecret }));
}

test("a removed person who erases and sends /start again is told they are no longer in the beta", async () => {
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

test.each(["open", "beta"] as const)("a kept removal refuses current and older consent taps in %s", async (admission) => {
  const user = admission === "open" ? 4402 : 4403;
  const c = await devChat(String(user), { model: scripted([]), at: "2099-11-04T10:00", admission, channel: "telegram" });
  await askForConsent(c);
  await c.say(admission === "beta" ? `/join ${await mint("K7P3QZ")}` : "/start");
  const consent = c.channel.delivered.at(-1)?.button;
  if (!consent) throw new Error("consent button is missing");
  await c.tap(consent.data);
  expect((await c.snapshot()).admission.state).toBe("admitted");
  await c.remove();
  await erase(c);
  await c.received();

  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true }));
  try {
    const buttons = [consent.data, "c2", "c", consent.data.replace(/^s2:/, "start:")];
    for (const [i, data] of buttons.entries()) {
      const from = { id: user, is_bot: false, first_name: "Pim" };
      const response = await postTelegramUpdate({
        update_id: 900 + i,
        callback_query: { id: `consent-${i}`, from, message: { chat: { id: user, type: "private" } }, data },
      }, { ADMISSION: admission });
      expect(response.status).toBe(200);
      await c.settle();
      expect(await c.received(), data).toEqual([NOTICES.en.removed]);
    }
  } finally {
    fetchMock.mockRestore();
  }

  expect(await c.snapshot()).toMatchObject({ agent: null, admission: { state: "stranger" }, turns: [], outbox: [], pendingWakeups: [] });
  const inbox = await runInDurableObject(env.AGENT.get(env.AGENT.idFromName(c.agent)), (_agent, state) => state.storage.sql.exec("SELECT * FROM inbox").toArray());
  expect(inbox).toEqual([]);
  expect(await env.LEDGER.prepare("SELECT code FROM enrollment WHERE agent_key = ?").bind(c.agent).all()).toMatchObject({ results: [] });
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
  await c.say("สวัสดีอีกครั้ง");

  expect(receipt).toContain(KEPT_TH);
  expect(receipt).not.toContain("หากต้องการเริ่มใหม่");
  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.th.removed);
});

test("a person who was never removed gets the usual receipt and no record is kept", async () => {
  const c = await devChat("not-removed", { model: scripted([chat("Hi.")]), at: "2099-11-04T10:00" });
  await c.say("hi");

  const receipt = await erase(c);

  expect(receipt).toContain("To start fresh, send /start and tap the consent button. If you're invited to the beta, send your invite code.");
  expect(receipt).not.toContain(KEPT_EN);
  expect(await keptRows()).toEqual([]);
});

test("the kept record ends after 2 years, and the person is offered consent like anyone new", async () => {
  const c = await devChat("removed-expired", { model: scripted([chat("Hi.")]), at: "2099-11-04T10:00" });
  await askForConsent(c);
  await join(c);
  await c.remove();
  await erase(c);
  await c.say("/start");
  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);

  c.clock.set((c.clock.now() + TWO_YEARS_MS) as EpochMs);
  await c.say("/start");

  expect(c.channel.delivered.at(-1)?.button?.label).toBe(NOTICES.en.consentButton);
});

test("the operator's re-admit clears the kept record, so an erased person is offered consent again", async () => {
  const model = scripted([chat("Hi."), chat("Welcome back.")]);
  const c = await devChat("readmit-erased", { model, at: "2099-11-04T10:00" });
  await askForConsent(c);
  await join(c);
  await c.say("hello");
  await c.remove();
  await erase(c);
  await c.say("/start");
  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);

  expect(await env.AGENT.get(env.AGENT.idFromName(c.agent)).readmit(c.agent)).toBe("readmitted");
  await c.say("/start");
  const consent = c.channel.delivered.at(-1)?.button;
  expect(consent?.label).toBe(NOTICES.en.consentButton);
  if (!consent) throw new Error("consent button is missing");
  expect((await c.snapshot()).agent).toBeNull();
  await c.tap(consent.data);
  later(c);
  await c.say("hello again");

  expect(await keptRows()).toEqual([]);
  expect((await c.snapshot()).admission.state).toBe("admitted");
  expect(c.channel.delivered.at(-1)?.text).toBe("Welcome back.");
});

test("open readmit asks for current consent before a model reply", async () => {
  const model = scripted([chat("Hi."), chat("Welcome back.")]);
  const c = await devChat("4404", { model, at: "2099-11-04T10:00", channel: "telegram", billing: billingOn().deps });
  const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
  const consentVersions = () => runInDurableObject(stub, (_agent, { storage }) =>
    storage.sql.exec("SELECT consent_version FROM admission WHERE consent_version IS NOT NULL").toArray(),
  );
  await askForConsent(c);
  await join(c);
  await c.say("hello");
  expect(await consentVersions()).toEqual([{ consent_version: CONSENT_VERSION }]);
  const { plan: originalTrial } = await c.snapshot();
  expect(originalTrial.kind).toBe("trial");
  await c.remove();
  await c.received();

  expect(await stub.readmit(c.agent)).toBe("readmitted");
  await c.say("hello again");

  expect(await c.received()).toEqual([NOTICES.en.privacy(NOTICE_URL)]);
  expect(model.calls).toHaveLength(1);
  expect((await c.snapshot()).admission.state).toBe("stranger");
  expect(await consentVersions()).toEqual([]);
  const consent = c.channel.delivered.at(-1)?.button;
  expect(consent?.label).toBe(NOTICES.en.consentButton);
  if (!consent) throw new Error("consent button is missing");
  expect(parseButton(consent.data)?.choice).toEqual({ kind: "consent", version: CONSENT_VERSION });

  await c.tap(consent.data);
  expect(await c.snapshot()).toMatchObject({ admission: { state: "admitted" }, plan: originalTrial });
  expect(await consentVersions()).toEqual([{ consent_version: CONSENT_VERSION }]);
  await c.say("are you back?");
  expect(c.channel.delivered.at(-1)?.text).toBe("Welcome back.");
});

test("a failed consent write after open readmit leaves the person unadmitted", async () => {
  const model = scripted([]);
  const c = await devChat("4405", { model, at: "2099-11-04T10:00", channel: "telegram" });
  const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
  await askForConsent(c);
  await join(c);
  await c.remove();
  expect(await stub.readmit(c.agent)).toBe("readmitted");
  await c.say("hello again");
  const consent = c.channel.delivered.at(-1)?.button;
  if (!consent) throw new Error("consent button is missing");
  await c.received();

  await runInDurableObject(stub, (_agent, { storage }) => {
    storage.sql.exec("CREATE TRIGGER fail_consent BEFORE UPDATE OF consent_version ON admission BEGIN SELECT RAISE(ABORT, 'consent unavailable'); END");
  });
  await c.tap(consent.data);
  await c.advanceTo("2099-11-04T10:30");

  expect((await c.snapshot()).admission.state).toBe("stranger");
  expect(await c.received()).not.toContain(NOTICES.en.welcome);
  expect(model.calls).toEqual([]);
  expect(c.logs("admission").map(({ change }) => change)).toEqual(["consented", "removed"]);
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
  expect(c.logs("admission").map(({ change }) => change)).toEqual(["removed"]);
});

test("when the kept records can't be read, a new person's first message is refused unstored, and a retry gets in", async () => {
  const model = scripted([chat("Hi.")]);
  const c = await devChat("removal-check-down", { model, at: "2099-11-04T10:00" });
  await env.LEDGER.prepare("DROP TABLE IF EXISTS beta_removal").run();

  expect((await c.post("hi")).status).toBe(503);
  expect((await c.snapshot()).agent).toBeNull();
  expect(c.channel.delivered).toEqual([]);

  await env.LEDGER.prepare("CREATE TABLE beta_removal (account_hash TEXT PRIMARY KEY, kept_until INTEGER NOT NULL)").run();
  await c.say("hi");
  expect(c.channel.delivered.at(-1)?.text).toBe("Hi.");
});

test("the hourly job deletes a kept record once its 2 years end, not before", async () => {
  const c = await devChat("removed-pruned", { model: scripted([chat("Hi.")]), at: "2099-11-04T10:00" });
  await c.say("hi");
  await c.remove();
  await erase(c);
  const [row] = await keptRows();
  const keptUntil = Number(row.kept_until);
  const hourly = async (at: number) => {
    const ctx = createExecutionContext();
    await (worker as ExportedHandler<Env>).scheduled!(createScheduledController({ scheduledTime: new Date(at) }), env as Env, ctx);
    await waitOnExecutionContext(ctx);
  };

  await hourly(keptUntil - 1);
  expect(await keptRows()).toHaveLength(1);
  await hourly(keptUntil);
  expect(await keptRows()).toEqual([]);
});

test("a record kept before a KEY_SECRET rotation still counts and is cleared while the old secret is KEY_SECRET_PREVIOUS", async () => {
  const c = await devChat("removed-rotation", { model: scripted([chat("Hi.")]), at: "2099-11-04T10:00" });
  await c.say("hi");
  await c.remove();
  await erase(c);
  const rotated = { ...TEST_KEYS, secrets: { current: "another-key-secret-abcdefghijklmnopqrs", previous: TEST_KEY_SECRET } };
  const after = await devChat("removed-rotation", { model: scripted([chat("Welcome back.")]), at: "2099-11-04T10:10", keys: rotated });

  await after.say("hello again");
  expect(after.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);
  expect((await after.snapshot()).agent).toBeNull();

  expect(await env.AGENT.get(env.AGENT.idFromName(after.agent)).readmit(after.agent)).toBe("readmitted");
  expect(await keptRows()).toEqual([]);
});

test("a record kept before a KEY_SECRET rotation still counts after the rotation ends and KEY_SECRET_PREVIOUS is gone", async () => {
  const c = await devChat("removed-rotated-out", { model: scripted([chat("Hi.")]), at: "2099-11-04T10:00" });
  await c.say("hi");
  await c.remove();
  await erase(c);
  const rotated = { ...TEST_KEYS, secrets: { current: "another-key-secret-abcdefghijklmnopqrs", previous: null } };
  const after = await devChat("removed-rotated-out", { model: scripted([chat("Welcome back.")]), at: "2099-11-04T10:10", keys: rotated });

  await after.say("hello again");
  await after.say("/start");

  expect(after.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);
  expect(after.model.calls).toHaveLength(0);
  expect((await after.snapshot()).agent).toBeNull();
  expect(await env.AGENT.get(env.AGENT.idFromName(after.agent)).readmit(after.agent)).toBe("readmitted");
  expect(await keptRows()).toEqual([]);
});

test("without REMOVAL_MARK_SECRET, a first message is refused unstored (503), so a kept removal still holds once it is set", async () => {
  const marked = await devChat("removed-no-mark-secret", { model: scripted([chat("Hi."), chat("Welcome back.")]), at: "2099-11-04T10:00" });
  await marked.say("hi");
  await marked.remove();
  await erase(marked);
  const stranger = await devChat("new-no-mark-secret", { model: scripted([chat("Hi.")]), at: "2099-11-04T10:00" });

  for (const c of [marked, stranger]) {
    await setRemovalSecret(c, null);
    const before = c.channel.delivered.length;
    expect((await c.post("hello")).status).toBe(503);
    expect((await c.snapshot()).agent).toBeNull();
    expect(c.channel.delivered).toHaveLength(before);
    await setRemovalSecret(c, REMOVAL_SECRET);
    await c.say("hello");
  }

  expect(marked.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);
  expect((await marked.snapshot()).agent).toBeNull();
  expect(stranger.channel.delivered.at(-1)?.text).toBe("Hi.");
});

test("without REMOVAL_MARK_SECRET, a removed person's erase waits, and finishes with the record kept once it is set", async () => {
  const c = await devChat("removed-erase-no-secret", { model: scripted([chat("Hi."), chat("Welcome back.")]), at: "2099-11-04T10:00" });
  await c.say("hi");
  await c.remove();
  await setRemovalSecret(c, null);
  later(c);
  await c.say("/erase");
  const confirm = c.channel.delivered.at(-1)?.button;
  if (!confirm) throw new Error("erase confirmation is missing");
  await press(c, confirm.data);
  await c.advanceTo("2099-11-04T10:10");

  expect(c.channel.delivered.at(-1)?.text).not.toContain("deleted your live Giraffe data");
  expect(await keptRows()).toEqual([]);

  await setRemovalSecret(c, REMOVAL_SECRET);
  await c.advanceTo("2099-11-04T10:15");
  await c.say("hello again");

  expect(c.channel.delivered.at(-2)?.text).toContain(KEPT_EN);
  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);
  expect(await keptRows()).toHaveLength(1);
});

test("without REMOVAL_MARK_SECRET, the operator's re-admit is refused (503) and the person stays removed", async () => {
  const c = await devChat("readmit-no-secret", { model: scripted([chat("Hi."), chat("Welcome back.")]), at: "2099-11-04T10:00" });
  await c.say("hi");
  await c.remove();
  await setRemovalSecret(c, null);

  const readmit = await SELF.fetch("https://agent.test/dev/readmit", { method: "POST", body: JSON.stringify({ agent: c.agent }) });
  await c.say("still there?");

  expect(readmit.status).toBe(503);
  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);
});

test("a short REMOVAL_MARK_SECRET leaves requests available and logs the configuration problem", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const res = await worker.fetch(new Request("https://agent.test/dev"), { ...env, REMOVAL_MARK_SECRET: "too-short" });
    expect(res.status).toBe(200);
    expect(warn.mock.calls).toEqual([[{ code: "removal_mark_secret_too_short", value: 32 }]]);
  } finally {
    warn.mockRestore();
  }
});

test("a dev run without KEY_SECRET still keeps the removal after an erase", async () => {
  const model = scripted([chat("Hi."), chat("Welcome back.")]);
  const c = await devChat("removed-no-secret", { model, at: "2099-11-04T10:00", keys: { on: false, defaultCapMicro: TEST_KEYS.defaultCapMicro } });
  await c.say("hi");
  await c.remove();
  await erase(c);

  await c.say("hello again");

  expect(c.channel.delivered.at(-1)?.text).toBe(NOTICES.en.removed);
  expect(model.calls).toHaveLength(1);
});

test("if the record can't be written, a removed person's erase waits and retries, and re-admit waits for it", async () => {
  const c = await devChat("removed-erase-hold", { model: scripted([chat("Hi.")]), at: "2099-11-04T10:00" });
  await c.say("hi");
  await c.remove();
  await env.LEDGER.prepare("DROP TABLE beta_removal").run();
  later(c);
  await c.say("/erase");
  const confirm = c.channel.delivered.at(-1)?.button;
  if (!confirm) throw new Error("erase confirmation is missing");
  await press(c, confirm.data);

  expect(c.channel.delivered.at(-1)?.text).not.toContain("deleted your live Giraffe data");
  const readmit = await SELF.fetch("https://agent.test/dev/readmit", { method: "POST", body: JSON.stringify({ agent: c.agent }) });
  expect(readmit.status).toBe(409);

  await env.LEDGER.prepare("CREATE TABLE beta_removal (account_hash TEXT PRIMARY KEY, kept_until INTEGER NOT NULL)").run();
  await c.advanceTo("2099-11-04T10:15");

  expect(c.channel.delivered.at(-1)?.text).toContain(KEPT_EN);
  expect(await keptRows()).toHaveLength(1);
});

test("in a beta that needs a code, a re-admitted person who never erased gets back in with an invite code", async () => {
  const model = scripted([chat("Hi."), chat("Welcome back.")]);
  const c = await devChat("4402", { model, at: "2099-11-04T10:00", admission: "beta", channel: "telegram" });
  await askForConsent(c);
  await join(c, `/join ${await mint("K7P3QZ")}`);
  await c.say("hello");
  await c.remove();

  expect(await env.AGENT.get(env.AGENT.idFromName(c.agent)).readmit(c.agent)).toBe("readmitted");
  await join(c, `/join ${await mint("M4R8TW")}`);
  await c.say("are you back?");

  expect((await c.snapshot()).admission.state).toBe("admitted");
  expect(c.channel.delivered.at(-1)?.text).toBe("Welcome back.");
});
