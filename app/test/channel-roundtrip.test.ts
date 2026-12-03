import { env, runInDurableObject } from "cloudflare:test";
import { createHmac } from "node:crypto";
import { expect, test, vi } from "vitest";
import { lineChannel } from "../src/channels/line";
import { telegramChannel } from "../src/channels/telegram";
import worker from "../src/worker";
import { advancePastQuietWindow, chat, devChat, postTelegramUpdate, schedule, scripted, send, turn } from "./testkit";

const at = "2099-11-04T10:00";
const due = "2099-11-04T10:02";
const lineUser = "U4af4980629a1b2c3d4e5f60718293a4b";
const telegramUser = 777000111;
const lineSecrets = { channelSecret: "line-channel-secret-for-tests", accessToken: "line-access-token" };
const telegramSecrets = { botToken: "123:abc", webhookSecret: "A0_-".repeat(8) };

function postLineMessage(text: string, timestamp: number): Promise<Response> {
  const body = JSON.stringify({
    events: [{
      type: "message",
      webhookEventId: "01HZEVT0000000000000000001",
      timestamp,
      mode: "active",
      source: { type: "user", userId: lineUser },
      replyToken: "fixture-reply",
      message: { type: "text", id: "1", text },
    }],
  });
  const signature = createHmac("sha256", lineSecrets.channelSecret).update(body).digest("base64");
  const request = new Request("https://agent.test/webhook/line", {
    method: "POST",
    body,
    headers: { "x-line-signature": signature },
  });
  return worker.fetch(request, { ...env, LINE_CHANNEL_SECRET: lineSecrets.channelSecret, LINE_CHANNEL_ACCESS_TOKEN: lineSecrets.accessToken });
}

test.each([
  { channel: "line", user: lineUser },
  { channel: "telegram", user: String(telegramUser) },
] as const)("a signed $channel message gets a reply and its requested reminder", async ({ channel, user }) => {
  const request = "Remind me to call Miso in two minutes";
  const reply = "i'll remind you at 10:02";
  const reminder = "time to call Miso";
  const model = scripted([turn({ actions: [schedule("call-miso", due, "call Miso"), send(reply)] }), chat(reminder)]);
  const c = await devChat(user, { at, model, channel });
  await c.consent();
  const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
  await runInDurableObject(stub, (agent) => agent.withDeps({
    channels: { line: lineChannel(lineSecrets), telegram: telegramChannel(telegramSecrets), dev: c.channel },
  }));

  const sent: Array<{ path: string; body: unknown }> = [];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const outgoing = new Request(input, init);
    const path = new URL(outgoing.url).pathname.split("/").at(-1) ?? "";
    if (path === "reply" || path === "push" || path === "sendMessage") {
      sent.push({ path, body: await outgoing.json() });
    }
    return Response.json({ ok: true, result: { message_id: sent.length } });
  });
  try {
    const sentAt = c.clock.now();
    const accepted = channel === "line"
      ? await postLineMessage(request, sentAt)
      : await postTelegramUpdate({
          update_id: 1,
          message: {
            message_id: 1,
            date: sentAt / 1000,
            chat: { id: telegramUser, type: "private" },
            from: { id: telegramUser, is_bot: false, first_name: "Miso" },
            text: request,
          },
        });
    expect(accepted.status).toBe(200);
    advancePastQuietWindow(c.clock, request, sentAt);
    await c.settle();
    expect(sent).toHaveLength(1);
    expect((await c.snapshot()).pendingWakeups).toEqual(expect.arrayContaining([expect.objectContaining({ key: "call-miso" })]));

    await c.advanceTo(due);
    expect(sent).toEqual(channel === "line" ? [
      { path: "reply", body: expect.objectContaining({ replyToken: "fixture-reply", messages: [expect.objectContaining({ text: reply })] }) },
      { path: "push", body: expect.objectContaining({ to: user, messages: [expect.objectContaining({ text: reminder })] }) },
    ] : [
      { path: "sendMessage", body: expect.objectContaining({ chat_id: user, text: reply }) },
      { path: "sendMessage", body: expect.objectContaining({ chat_id: user, text: reminder }) },
    ]);
    expect((await c.snapshot()).outbox.filter((row) => row.status === "sent").map((row) => row.intent)).toEqual(["reply", "reply", "requested"]);
    model.assertDone();
  } finally {
    provider.mockRestore();
  }
});
