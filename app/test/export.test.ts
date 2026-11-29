import { env, runInDurableObject, SELF } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { telegramChannel } from "../src/channels/telegram";
import { type EpochMs } from "../src/domain";
import { chat, devChat, propose, schedule, scripted, send, turn, type DevChat } from "./testkit";

const at = "2099-11-04T10:00";

async function exportLink(c: DevChat): Promise<URL> {
  await c.say("/export");
  const [reply] = await c.received();
  const link = reply?.split("\n").find((line) => line.startsWith("https://"));
  if (!link) throw new Error("The reply did not contain a download link");
  return new URL(link);
}

test("/export delivers one JSON file with the person's chat and saved data", async () => {
  const model = scripted([
    turn({
      actions: [
        send("I saved it."),
        { type: "remember", note: "Tea without sugar" },
        { ...schedule("call-mom", "2099-11-04T18:00", "Call mom"), timeZone: "Europe/London" },
      ],
      tasks: [propose("tea-trip", "A tea trip", "Visit the tea garden")],
    }),
  ]);
  const c = await devChat("export-contents", { model, at });
  await c.say("Remember my tea and remind me to call at six London time.");
  await c.received();
  const link = await exportLink(c);

  const response = await SELF.fetch(link);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="giraffe-export-.*\.json"$/);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const data = await response.json();
  expect(data).toMatchObject({
    format: "giraffe-personal-data-export",
    version: 1,
    person: { channel: "dev", channelUserId: "export-contents" },
    chat: expect.arrayContaining([
      expect.objectContaining({ role: "person", text: "Remember my tea and remind me to call at six London time." }),
      expect.objectContaining({ role: "agent", text: "I saved it." }),
    ]),
    notes: [expect.objectContaining({ text: "Tea without sugar" })],
    reminders: expect.arrayContaining([
      expect.objectContaining({ key: "call-mom", note: "Call mom", dueAt: "2099-11-04T18:00:00.000Z", timeZone: "Europe/London" }),
    ]),
    tasks: [expect.objectContaining({ ref: "tea-trip", title: "A tea trip" })],
    settings: { language: "en", timeZone: "Asia/Bangkok", dailyCheckin: "09:00" },
    memory: { summary: "", throughTurnSeq: 0, updatedAt: null },
  });
  expect(JSON.stringify(data)).not.toContain(link.href);
  model.assertDone();
});

test.each([
  { name: "uploads the export JSON after a transient sendDocument failure", alwaysFails: false },
  { name: "stops retrying when every export upload is rejected", alwaysFails: true },
])("Telegram $name", async ({ alwaysFails }) => {
  const c = await devChat("777000111", { model: null, channel: "telegram", at });
  await c.consent();
  const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
  const telegram = telegramChannel({ botToken: "123:abc", webhookSecret: "unused" });
  await runInDurableObject(stub, (agent) => agent.withDeps({ channels: { line: c.channel, telegram, dev: c.channel } }));
  const uploads: { contentType: string | null; chatId: string; caption: string; name: string; type: string; text: string }[] = [];
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (!String(input).endsWith("/sendDocument")) return Response.json({ ok: true });
    const request = new Request(input, init);
    const form = await request.formData();
    const file = form.get("document");
    if (!(file instanceof File)) throw new Error("Telegram did not get a file upload");
    uploads.push({
      contentType: request.headers.get("content-type"),
      chatId: String(form.get("chat_id")),
      caption: String(form.get("caption")),
      name: file.name,
      type: file.type,
      text: await file.text(),
    });
    return alwaysFails || uploads.length === 1
      ? Response.json({ parameters: { retry_after: 30 } }, { status: 429 })
      : Response.json({ ok: true });
  });
  try {
    await c.say("/export");
    expect(uploads).toHaveLength(1);
    if (alwaysFails) {
      await c.advanceTo("2099-11-04T10:10");
      expect(uploads).toHaveLength(5);
      expect((await c.snapshot()).outbox.at(-1)?.status).toBe("dropped");
      return;
    }
    await c.advanceTo("2099-11-04T10:01");
    expect(uploads).toHaveLength(2);
    const upload = uploads[1];
    expect(upload.contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(upload.chatId).toBe("777000111");
    expect(upload.caption).toBe("Here is one file with your chat and saved data.");
    expect(upload.name).toMatch(/^giraffe-export-.*\.json$/);
    expect(upload.type).toBe("application/json");
    expect(JSON.parse(upload.text)).toMatchObject({
      person: { channel: "telegram", channelUserId: "777000111" },
      settings: { language: "en" },
    });
  } finally {
    fetchMock.mockRestore();
  }
});

test("a delivered, pasted or quoted export bearer stays out of model prompts and chat history", async () => {
  const model = scripted([chat("Still here.")]);
  const c = await devChat("export-redaction", { model, at });
  const link = await exportLink(c);
  const token = link.pathname.split("/").at(-1);
  if (!token) throw new Error("The download link did not contain a token");

  await c.event({ kind: "message", text: `Is ${link.href} the same as ${token}?`, quote: { kind: "text", text: link.href, at: c.clock.now() } });
  expect(await c.received()).toEqual(["Still here."]);
  const history = JSON.stringify((await c.snapshot()).turns);
  const prompt = model.calls[0].user;
  expect(prompt).toContain("[export link removed]");
  for (const text of [history, prompt]) {
    expect(text).not.toContain(link.href);
    expect(text).not.toContain(token);
  }
  model.assertDone();
});

test("an export link works up to the 24-hour boundary and expires at that boundary", async () => {
  const c = await devChat("export-expiry", { model: null, at });
  const link = await exportLink(c);
  const expiry = c.clock.now() + 24 * 60 * 60_000;
  c.clock.set((expiry - 1) as EpochMs);
  expect((await SELF.fetch(link)).status).toBe(200);
  c.clock.set(expiry as EpochMs);
  expect((await SELF.fetch(link)).status).toBe(404);
});

test("forget all revokes an export link even after the person makes a fresh export", async () => {
  const c = await devChat("export-forget", { model: null, at });
  const link = await exportLink(c);
  expect((await SELF.fetch(link)).status).toBe(200);
  await c.say("/forget all");
  await c.received();
  expect((await SELF.fetch(link)).status).toBe(404);

  await c.advanceTo("2099-11-04T10:01");
  const replacement = await exportLink(c);
  expect((await SELF.fetch(replacement)).status).toBe(200);
  expect((await SELF.fetch(link)).status).toBe(404);
});

test("confirming account erase revokes an export link", async () => {
  const c = await devChat("export-erase", { model: null, at });
  const link = await exportLink(c);
  expect((await SELF.fetch(link)).status).toBe(200);
  await c.say("/erase");
  const confirmation = c.channel.delivered.at(-1)?.button;
  if (!confirmation) throw new Error("The erase confirmation was missing");
  await c.tap(confirmation.data);
  expect((await c.snapshot()).agent).toBeNull();
  expect((await SELF.fetch(link)).status).toBe(404);
});

test("a wrong token or a token presented for someone else's key returns the same 404", async () => {
  const a = await devChat("export-person-a", { model: null, at });
  const b = await devChat("export-person-b", { model: null, at });
  const aLink = await exportLink(a);
  const bLink = await exportLink(b);
  expect((await SELF.fetch(aLink)).status).toBe(200);
  expect((await SELF.fetch(bLink)).status).toBe(200);

  const otherPerson = new URL(aLink);
  otherPerson.pathname = aLink.pathname.replace(encodeURIComponent(a.agent), encodeURIComponent(b.agent));
  expect(otherPerson.href).not.toBe(aLink.href);
  const wrongToken = new URL(aLink);
  wrongToken.pathname = aLink.pathname.slice(0, -1) + (aLink.pathname.endsWith("A") ? "B" : "A");
  for (const link of [wrongToken, otherPerson]) {
    const response = await SELF.fetch(link);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("not found");
  }
});
