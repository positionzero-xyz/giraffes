import { env, runInDurableObject } from "cloudflare:test";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { lineChannel } from "../src/channels/line";
import { telegramChannel } from "../src/channels/telegram";
import type { EpochMs, Identity, OutboundMessage, OutboxId } from "../src/domain";
import { advancePastQuietWindow, chat, devChat, postTelegramUpdate, scripted, send, turn } from "./testkit";

type Seen = { url: string; headers: Headers; body: unknown };

function stubFetch(respond: (seen: Seen) => Response): Seen[] {
  const seen: Seen[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const s = { url: req.url, headers: req.headers, body: await req.json().catch(() => null) };
    seen.push(s);
    return respond(s);
  });
  return seen;
}

afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = 4097563210000 as EpochMs;
const LINE_SECRET = "line-channel-secret-for-tests";
const LINE_USER = "U4af4980629a1b2c3d4e5f60718293a4b";
const TG_USER = "777000111";
const fresh = { token: "reply-token-1", expiresAt: (NOW + 50_000) as EpochMs };

function outbound(over: Omit<Partial<OutboundMessage>, "options"> & { readonly options?: readonly string[] } = {}): OutboundMessage {
  const to: Identity = { channel: "line", channelUserId: LINE_USER };
  return { id: "5f0c2c61-0d1e-4c3c-9a43-1d1f6c2a8b10" as OutboxId, to, texts: ["Done.", "(note)"], intent: "reply", ...over } as OutboundMessage;
}

const line = () => lineChannel({ channelSecret: LINE_SECRET, accessToken: "line-access-token" });
const telegram = () => telegramChannel({ botToken: "123:abc", webhookSecret: "tg-webhook-secret" });
const tgWebhook = (update: object) =>
  new Request("https://agent.test/webhook/telegram", {
    method: "POST",
    body: JSON.stringify(update),
    headers: { "x-telegram-bot-api-secret-token": "tg-webhook-secret" },
  });

function signedLineWebhook(events: readonly object[]): Request {
  const body = JSON.stringify({ destination: "Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", events });
  const signature = createHmac("sha256", LINE_SECRET).update(body).digest("base64");
  return new Request("https://agent.test/webhook/line", { method: "POST", body, headers: { "x-line-signature": signature } });
}

const lineReplyBody = (items: readonly object[]) => ({
  replyToken: "reply-token-1",
  messages: [
    { type: "text", text: "Done." },
    { type: "text", text: "(note)", quickReply: { items: items.map((action) => ({ type: "action", action })) } },
  ],
});

describe("choice options on LINE", () => {
  test.each([
    ["Saturday", "Sunday"],
    ["Saturday", "Sunday", "Either"],
    ["Saturday", "Sunday", "Either", "Not sure"],
  ])("%# choices go out as message quick replies under the last text", async (...options: string[]) => {
    const seen = stubFetch(() => Response.json({}));

    await line().deliver(outbound({ reply: fresh, options }), NOW);

    expect(seen[0].body).toEqual(lineReplyBody(options.map((text) => ({ type: "message", label: text, text }))));
  });

  test("a 30-character English option and a long Thai option have safe 20-character labels and full tap text", async () => {
    const english = "123456789012345678901234567890";
    const thai = "เลือกวันเสาร์ที่สองของเดือนนี้";
    const seen = stubFetch(() => Response.json({}));

    await line().deliver(outbound({ reply: fresh, options: [english, thai] }), NOW);

    expect(seen[0].body).toEqual(
      lineReplyBody([
        { type: "message", label: "1234567890123456789…", text: english },
        { type: "message", label: "เลือกวันเสาร์ที่สองของเดื…", text: thai },
      ]),
    );
    expect([...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment("เลือกวันเสาร์ที่สองของเดื…")]).toHaveLength(20);
  });

  test("a tap's full text arrives as the person's message", async () => {
    const thai = "เลือกวันเสาร์ที่สองของเดือนนี้";
    const request = signedLineWebhook([
      {
        type: "message",
        webhookEventId: "tap-full-text",
        timestamp: 4097563200000,
        source: { type: "user", userId: LINE_USER },
        replyToken: "reply-token-tap",
        message: { id: "1", type: "text", text: thai },
      },
    ]);

    const received = await line().receive(request);

    expect(received).toMatchObject({ envelopes: [{ event: { kind: "message", text: thai } }] });
  });

  test("an action button wins when a message also has options", async () => {
    const seen = stubFetch(() => Response.json({}));

    await line().deliver(outbound({ reply: fresh, button: { label: "Accept plan", data: "a:7.1" }, options: ["Saturday", "Sunday"] }), NOW);

    expect(seen[0].body).toEqual(
      lineReplyBody([{ type: "postback", label: "Accept plan", data: "a:7.1", displayText: "Accept plan" }]),
    );
  });
});

describe("choice options on Telegram", () => {
  const privateChat = { id: 777000111, type: "private", first_name: "Ann" };
  const from = { id: 777000111, is_bot: false, first_name: "Ann" };
  const date = 4097563200;

  test("choices go out as inline buttons, one per row, with short callback data", async () => {
    const options = ["Saturday", "Sunday", "Either"];
    const seen = stubFetch(() => Response.json({ ok: true, result: {} }));

    await telegram().deliver(outbound({ to: { channel: "telegram", channelUserId: TG_USER }, options }), NOW);

    expect(seen[0].body).toEqual({
      chat_id: TG_USER,
      text: "Done.\n\n(note)",
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: {
        inline_keyboard: options.map((text, i) => [{ text, callback_data: `opt:${i}` }]),
      },
    });
    for (const row of (seen[0].body as { reply_markup: { inline_keyboard: { callback_data: string }[][] } }).reply_markup.inline_keyboard) {
      expect(new TextEncoder().encode(row[0].callback_data).length).toBeLessThanOrEqual(64);
    }
  });

  test("a tap round trip comes back as the full chosen text", async () => {
    const options = ["Saturday", "เลือกวันเสาร์ที่สองของเดือนนี้"];
    const seen = stubFetch(() => Response.json({ ok: true, result: true }));
    await telegram().deliver(outbound({ to: { channel: "telegram", channelUserId: TG_USER }, options }), NOW);
    const sent = seen[0].body as { reply_markup: unknown };

    const received = await telegram().receive(
      tgWebhook({
        update_id: 31,
        callback_query: {
          id: "cb31",
          from,
          message: { message_id: 9, date, chat: privateChat, reply_markup: sent.reply_markup },
          data: "opt:1",
        },
      }),
    );

    expect(received).toMatchObject({
      kind: "accepted",
      ignored: 0,
      envelopes: [{ event: { kind: "message", text: options[1] } }],
    });
  });

  test("an unknown or stale tap is ignored and never becomes invented text", async () => {
    const tap = (update_id: number, data: string, reply_markup?: unknown) => ({
      update_id,
      callback_query: { id: `cb${update_id}`, from, message: { message_id: 9, date, chat: privateChat, ...(reply_markup === undefined ? {} : { reply_markup }) }, data },
    });
    const markup = { inline_keyboard: [[{ text: "Saturday", callback_data: "opt:0" }], [{ text: "Sunday", callback_data: "opt:1" }]] };

    for (const update of [tap(41, "opt:9", markup), tap(42, "opt:0"), tap(43, "nonsense", markup)]) {
      await expect(telegram().receive(tgWebhook(update))).resolves.toEqual({ kind: "accepted", envelopes: [], ignored: 1 });
    }
  });

  test("a Telegram option token in the wrong button position is ignored", async () => {
    stubFetch(() => Response.json({ ok: true, result: true }));
    const received = await telegram().receive(
      tgWebhook({
        update_id: 44,
        callback_query: {
          id: "cb44",
          from,
          message: {
            message_id: 9,
            date,
            chat: privateChat,
            reply_markup: {
              inline_keyboard: [[{ text: "Sunday", callback_data: "opt:1" }], [{ text: "Saturday", callback_data: "opt:0" }]],
            },
          },
          data: "opt:1",
        },
      }),
    );

    expect(received).toEqual({ kind: "accepted", envelopes: [], ignored: 1 });
  });

  test("an action button wins when a message also has options", async () => {
    const seen = stubFetch(() => Response.json({ ok: true, result: {} }));

    await telegram().deliver(
      outbound({ to: { channel: "telegram", channelUserId: TG_USER }, button: { label: "Accept plan", data: "a:7.1" }, options: ["Saturday", "Sunday"] }),
      NOW,
    );

    expect(seen[0].body).toEqual({
      chat_id: TG_USER,
      text: "Done.\n\n(note)",
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[{ text: "Accept plan", callback_data: "a:7.1" }]] },
    });
  });
});

describe("choice options from the model", () => {
  test.each([
    { user: "options-count-2", options: ["Saturday", "Sunday"], kept: ["Saturday", "Sunday"] },
    { user: "options-count-3", options: ["Saturday", "Sunday", "Either"], kept: ["Saturday", "Sunday", "Either"] },
    { user: "options-count-4", options: ["Saturday", "Sunday", "Either", "Not sure"], kept: ["Saturday", "Sunday", "Either", "Not sure"] },
    { user: "options-count-1", options: ["Only one"], kept: undefined },
    { user: "options-count-5", options: ["One", "Two", "Three", "Four", "Five"], kept: undefined },
  ])("the turn output carries only a valid list of 2 to 4 options: %#", async ({ user, options, kept }) => {
    const model = scripted([turn({ actions: [send("Which one?")], options })]);
    const c = await devChat(user, { model, at: "2099-11-04T10:00" });

    await c.say("hi");

    expect(c.channel.delivered[0]?.options).toEqual(kept);
    model.assertDone();
  });

  test("empty and duplicate options drop out, and a long option is capped at 60 graphemes", async () => {
    const long = `${"x".repeat(65)}🙂‍👍`;
    const capped = "x".repeat(60);
    const model = scripted([turn({ actions: [send("Which one?")], options: [long, " yes ", "yes", ""] })]);
    const c = await devChat("options-clean", { model, at: "2099-11-04T10:00" });

    await c.say("hi");

    expect(c.channel.delivered[0]?.options).toEqual([capped, "yes"]);
    model.assertDone();
  });

  test("a Telegram tap reaches the next turn as the person's full chosen text", async () => {
    const chosen = "เลือกวันเสาร์ที่สองของเดือนนี้";
    const model = scripted([turn({ actions: [send("Which day?")], options: ["Saturday", chosen] }), chat("Booked.")]);
    const c = await devChat("777000222", { model, at: "2099-11-04T10:00", channel: "telegram" });
    await c.consent();
    await c.say("when can we meet?");
    expect(await c.received()).toEqual(["Which day?"]);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true, result: true }));
    try {
      const response = await postTelegramUpdate({
        update_id: 51,
        callback_query: {
          id: "cb51",
          from: { id: 777000222, is_bot: false, first_name: "Pim" },
          message: {
            message_id: 9,
            date: 4097563200,
            chat: { id: 777000222, type: "private" },
            reply_markup: { inline_keyboard: [[{ text: "Saturday", callback_data: "opt:0" }], [{ text: chosen, callback_data: "opt:1" }]] },
          },
          data: "opt:1",
        },
      });
      expect(response.status).toBe(200);
      await c.settle();
    } finally {
      fetchMock.mockRestore();
    }

    expect(model.calls[1].user).toContain(`Person: ${chosen}`);
    expect(await c.received()).toEqual(["Booked."]);
    model.assertDone();
  });
});

test("a Telegram tap after /forget ignores erased options and accepts new ones", async () => {
  const user = 777000335;
  const oldOption = "Private option from old chat";
  const newOption = "New appointment";
  const model = scripted([
    turn({ actions: [send("Choose an old option.")], options: ["Saturday", oldOption] }),
    turn({ actions: [send("Choose a new option.")], options: ["Sunday", newOption] }),
    chat("Booked."),
  ]);
  const c = await devChat(String(user), { model, at: "2099-11-04T10:00", channel: "telegram" });
  await c.consent();
  const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
  const seen = stubFetch(() => Response.json({ ok: true, result: true }));
  const adapter = telegram();
  await runInDurableObject(stub, (agent) => agent.withDeps({
    channels: { line: c.channel, dev: c.channel, telegram: { receive: adapter.receive, deliver: adapter.deliver } },
  }));
  vi.spyOn(Date, "now").mockImplementation(c.clock.now);

  await c.say("What are my options?");
  const oldDate = Math.floor(c.clock.now() / 1000);
  const oldKeyboard = keyboard();
  c.clock.set((c.clock.now() + 2000) as EpochMs);
  await c.say("/forget all");
  expect((await c.snapshot()).outbox.every((row) => row.options === undefined)).toBe(true);

  await tap(21051, oldDate, oldKeyboard);
  const rows = await runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec("SELECT event_key FROM inbox WHERE event_key = ?", "tg:21051").toArray());
  expect({
    modelCalls: model.calls.length,
    inboxRows: rows.length,
    restoredText: (await c.snapshot()).turns.some((item) => item.text === oldOption),
  }).toEqual({ modelCalls: 1, inboxRows: 0, restoredText: false });

  await c.say("What are my new options?");
  await tap(21052, Math.floor(c.clock.now() / 1000), keyboard());
  expect(model.calls[2]?.user).toContain(`Person: ${newOption}`);
  model.assertDone();

  type Keyboard = { inline_keyboard: { text: string; callback_data: string }[][] };

  function keyboard(): Keyboard {
    const sent = seen.findLast(({ url }) => url.endsWith("/sendMessage"));
    return (sent?.body as { reply_markup: Keyboard }).reply_markup;
  }

  async function tap(updateId: number, date: number, replyMarkup: Keyboard) {
    const button = replyMarkup.inline_keyboard[1][0];
    const at = c.clock.now();
    const response = await postTelegramUpdate({
      update_id: updateId,
      callback_query: {
        id: `cb${updateId}`,
        from: { id: user, is_bot: false, first_name: "Pim" },
        message: { message_id: updateId, date, chat: { id: user, type: "private" }, reply_markup: replyMarkup },
        data: button.callback_data,
      },
    });
    expect(response.status).toBe(200);
    advancePastQuietWindow(c.clock, button.text, at);
    await c.settle();
  }
});
