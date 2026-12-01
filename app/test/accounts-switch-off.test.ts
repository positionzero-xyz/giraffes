import { env, runInDurableObject, SELF } from "cloudflare:test";
import { expect, test } from "vitest";
import { prepareOutsideWrite } from "../src/action/writes";
import { AgentStore } from "../src/agent/store";
import { Connections, type ConnectionSettings } from "../src/connectors/connections";
import type { EpochMs } from "../src/domain";
import { devChat, scripted, TEST_KEY_SECRET, type DevChat } from "./testkit";

// The test bindings leave CONNECTED_ACCOUNTS unset, so mail and calendar are switched off in every test here.
const PASSWORD = "fixture-app-password-0123";
const LINK = /https:\/\/giraffes\.test\/accounts#t=([^&\s]+)&l=(en|th)/;
const reply = (text: string) => ({ kind: "output" as const, value: { actions: [{ type: "send", text }], tasks: [], about: "" } });

const SETTINGS: Record<"mail" | "calendar", ConnectionSettings> = {
  mail: {
    kind: "mail", username: "fixture@example.test", imap: { host: "imap.example.test", port: 993, tls: "implicit" },
    submission: { host: "smtp.example.test", port: 465, tls: "implicit", username: "fixture@example.test", from: "fixture@example.test" },
  },
  calendar: { kind: "calendar", username: "fixture", url: "https://calendar.example.test/" },
};

/** Stores an account the way /accounts did while the switch was on, sealed with the agent's own key secret. */
async function connectedEarlier(chat: DevChat, label: string, kind: "mail" | "calendar"): Promise<string> {
  return runInDurableObject(env.AGENT.getByName(chat.agent), async (_agent, state) => {
    const connections = new Connections(state.storage);
    const nonceHash = crypto.randomUUID();
    const now = chat.clock.now();
    connections.issueTicket(nonceHash, (now + 60_000) as EpochMs, now);
    const saved = await connections.add({
      owner: chat.agent, nonceHash, secret: TEST_KEY_SECRET, now: () => now, allowed: () => true,
      form: { label, password: PASSWORD, settings: SETTINGS[kind] },
    });
    if (!saved) throw new Error("fixture account was not saved");
    return connections.list().find((c) => c.label === label)!.id;
  });
}

/** The stored password as the app itself would open it for a read or a send, or null when it can't. */
function credential(chat: DevChat, id: string): Promise<string | null> {
  return runInDurableObject(env.AGENT.getByName(chat.agent), async (_agent, state) => {
    const connections = new Connections(state.storage);
    const connection = connections.get(id);
    if (!connection) return null;
    return connections.use(chat.agent, connection, { current: TEST_KEY_SECRET, previous: null }, AbortSignal.timeout(1000),
      async (_settings, password) => password);
  });
}

function storedRows(chat: DevChat): Promise<string[]> {
  return runInDurableObject(env.AGENT.getByName(chat.agent), (_agent, state) =>
    state.storage.sql.exec<{ id: string }>("SELECT id FROM connection ORDER BY id").toArray().map(({ id }) => id));
}

async function accountsLink(chat: DevChat): Promise<{ readonly lines: string[]; readonly ticket: string }> {
  await chat.say("/accounts");
  const lines = (await chat.received()).join("\n").split("\n");
  const ticket = LINK.exec(lines.at(-1) ?? "")?.[1];
  if (!ticket) throw new Error(`no accounts link in: ${lines.join("\n")}`);
  return { lines: lines.slice(0, -1), ticket };
}

function post(body: unknown): Promise<Response> {
  return SELF.fetch("https://giraffes.test/accounts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

test("with mail off, an earlier account is not read or written, and the person can still find and disconnect it in chat", async () => {
  const model = scripted([reply("Hi!"), reply("I can't see a calendar right now.")]);
  const chat = await devChat("mail-off-chat", { model, at: "2099-11-04T10:00" });
  await chat.say("Hello");
  await chat.received();
  const work = await connectedEarlier(chat, "Work mail", "mail");
  const home = await connectedEarlier(chat, "Home calendar", "calendar");
  expect(await credential(chat, work)).toBe(PASSWORD);

  await chat.say("What's on my calendar today?");
  expect(await chat.received()).toEqual(["I can't see a calendar right now."]);
  const asked = model.calls.at(-1)!;
  for (const hidden of ["Home calendar", "Work mail", home, work, "read_connection"]) {
    expect(asked.system).not.toContain(hidden);
    expect(asked.user).not.toContain(hidden);
  }

  const approval = await runInDurableObject(env.AGENT.getByName(chat.agent), (_agent, state) => {
    const store = new AgentStore(state.storage);
    const now = chat.clock.now();
    const draft = prepareOutsideWrite({
      intent: "connection:fixture", provider: "connected_account", action: "mail_send",
      args: { account: work, revision: 1, sender: "fixture@example.test", effect: { kind: "mail_send", to: "friend@example.test", subject: "Dinner", body: "See you at 7." } },
      epoch: store.forget().epoch, now, approval: { owner: chat.agent, expiresAt: (now + 15 * 60_000) as EpochMs },
    });
    if (!draft?.approval) throw new Error("fixture write was not prepared");
    store.putOutsideWrite(draft.write, draft.approval);
    return draft.approval.id;
  });
  await chat.tap(`w:${approval}`);
  expect(await chat.received()).toEqual(["That approval is unavailable."]);
  expect(await runInDurableObject(env.AGENT.getByName(chat.agent), (_agent, state) =>
    state.storage.sql.exec<{ status: string }>("SELECT status FROM outside_write").one().status)).toBe("approval_pending");

  const { lines } = await accountsLink(chat);
  expect(lines).toEqual([
    "Mail and calendar are off right now. You can still disconnect an account you connected. To remove one, send its line:",
    `Home calendar: /accounts revoke ${home}`,
    `Work mail: /accounts revoke ${work}`,
    "Or use this page:",
  ]);

  await chat.say(`/accounts pause ${work}`);
  expect(await chat.received()).toEqual(["Mail and calendar are off right now. You can still disconnect an account you connected. Send /accounts to see them."]);
  await chat.say("/accounts checkins on");
  expect(await chat.received()).toEqual(["Mail and calendar are off right now. You can still disconnect an account you connected. Send /accounts to see them."]);
  expect(await credential(chat, work)).toBe(PASSWORD);

  await chat.say(`/accounts revoke ${work}`);
  expect(await chat.received()).toEqual(["Account disconnected."]);
  expect(await storedRows(chat)).toEqual([home]);
  expect(await credential(chat, work)).toBeNull();
  expect(await credential(chat, home)).toBe(PASSWORD);
  expect((await accountsLink(chat)).lines).toEqual([
    "Mail and calendar are off right now. You can still disconnect an account you connected. To remove one, send its line:",
    `Home calendar: /accounts revoke ${home}`,
    "Or use this page:",
  ]);
});

test("with mail off, the accounts page lists an earlier account and disconnects it, and refuses connecting or pausing", async () => {
  const chat = await devChat("mail-off-page", { model: null, at: "2099-11-04T10:00" });
  await chat.say("Hello");
  await chat.received();
  const home = await connectedEarlier(chat, "Home calendar", "calendar");
  const { ticket } = await accountsLink(chat);

  const page = await SELF.fetch("https://giraffes.test/accounts");
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("Mail and calendar are off right now. You can still disconnect an account you connected.");
  const listed = await post({ kind: "list", ticket });
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual({
    ok: true, on: false, oauth: [], accounts: [{ id: home, label: "Home calendar", kind: "calendar", state: "active", revision: 1 }],
  });

  const form = { label: "New calendar", password: "another-password", settings: SETTINGS.calendar };
  expect((await post({ kind: "add", ticket, form })).status).toBe(422);
  expect((await post({ kind: "oauth", ticket, provider: "google", accountKind: "calendar" })).status).toBe(422);
  expect((await post({ kind: "change", ticket, id: home, change: "pause" })).status).toBe(422);
  expect(await storedRows(chat)).toEqual([home]);
  expect(await credential(chat, home)).toBe(PASSWORD);

  const revoked = await post({ kind: "change", ticket, id: home, change: "revoke" });
  expect(revoked.status).toBe(200);
  expect(await revoked.json()).toEqual({ ok: true });
  expect(await storedRows(chat)).toEqual([]);
  expect(await credential(chat, home)).toBeNull();

  await chat.say("/accounts");
  expect(await chat.received()).toEqual(["Mail and calendar connections are unavailable."]);
});

test("a Thai speaker reads that mail is off and how to disconnect in Thai", async () => {
  const chat = await devChat("mail-off-thai", { model: null, at: "2099-11-04T10:00" });
  await chat.say("Hello");
  await chat.received();
  await runInDurableObject(env.AGENT.getByName(chat.agent), (_agent, state) => {
    state.storage.sql.exec("UPDATE agent SET language = 'th'");
  });
  const home = await connectedEarlier(chat, "ปฏิทินบ้าน", "calendar");

  const { lines } = await accountsLink(chat);
  expect(lines).toEqual([
    "ตอนนี้อีเมลและปฏิทินปิดอยู่ค่ะ แต่ยังยกเลิกการเชื่อมต่อบัญชีที่เชื่อมไว้ได้ ส่งบรรทัดของบัญชีที่ต้องการยกเลิกได้เลยค่ะ",
    `ปฏิทินบ้าน: /accounts revoke ${home}`,
    "หรือยกเลิกที่หน้านี้ค่ะ",
  ]);
  await chat.say(`/accounts resume ${home}`);
  expect(await chat.received()).toEqual(["ตอนนี้อีเมลและปฏิทินปิดอยู่ค่ะ แต่ยังยกเลิกการเชื่อมต่อบัญชีที่เชื่อมไว้ได้ ส่ง /accounts เพื่อดูรายการค่ะ"]);
  await chat.say(`/accounts revoke ${home}`);
  expect(await chat.received()).toEqual(["ยกเลิกการเชื่อมต่อแล้วค่ะ"]);
  expect(await storedRows(chat)).toEqual([]);
});
