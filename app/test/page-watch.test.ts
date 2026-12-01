import { env, runInDurableObject } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { MIGRATIONS, migrate } from "../src/agent/schema";
import { telegramChannel } from "../src/channels/telegram";
import { devChat, local, memoryLedger, quiet, schedule, scripted, send, turn } from "./testkit";

const pageUrl = "https://fares.example.com/deals";
const watch = (url = pageUrl) => ({
  type: "start_watch",
  key: "flight",
  url,
  read: "number",
  target: "Fare:",
  condition: "below",
  value: 2000,
  end: "2099-11-04T18:00",
});

type Setup = Pick<Parameters<typeof devChat>[1], "channel" | "ledger"> & {
  at?: string;
  end?: string;
  url?: string;
  address?: string;
  actions?: unknown[];
  followups?: Parameters<typeof scripted>[0];
};

async function setup(name: string, opts: Setup = {}) {
  let price: number | null = 2500;
  let attempts = 0;
  const actions = opts.actions ?? [{ ...watch(opts.url), ...(opts.end ? { end: opts.end } : {}) }];
  const model = scripted([
    turn({ actions: [...actions, { type: "set_checkin", time: null }, quiet()] }),
    ...(opts.followups ?? []),
  ]);
  const chat = await devChat(name, { at: opts.at ?? "2099-11-04T10:00", model, channel: opts.channel, ledger: opts.ledger });
  await chat.consent();
  const stub = env.AGENT.get(env.AGENT.idFromName(chat.agent));
  await runInDurableObject(stub, (agent) => agent.withDeps({
    watchNetwork: {
      resolve: async () => [opts.address ?? "93.184.216.34"],
      fetch: async () => {
        attempts++;
        return price === null
          ? new Response("Temporarily unavailable", { status: 503 })
          : new Response(`<p>Fare: ฿${price.toLocaleString("en")}</p><script>Fare: 1</script>`, {
              headers: { "Content-Type": "text/html" },
            });
      },
    },
  }));
  return { chat, setPrice: (value: number | null) => { price = value; }, attempts: () => attempts };
}

test("a price watch checks unchanged prices without a model and delivers one alert after the fare drops", async () => {
  const { chat, setPrice, attempts } = await setup("watch-price");
  await chat.say(`Tell me when the fare drops under 2000 ${pageUrl}`);
  expect((await chat.received()).join(" ")).toContain("flight");
  expect(attempts()).toBe(1);
  await chat.advanceTo("2099-11-04T11:01");
  expect(attempts()).toBe(2);
  expect(await chat.received()).toEqual([]);
  expect(chat.logs("model_call")).toHaveLength(1);
  setPrice(1800);
  await chat.advanceTo("2099-11-04T12:01");
  expect(await chat.received()).toEqual([expect.stringContaining("1,800")]);
  expect((await chat.snapshot()).unaskedSentToday).toBe(0);
  await chat.advanceTo("2099-11-04T14:01");
  expect(attempts()).toBe(3);
  expect(await chat.received()).toEqual([]);
  expect(chat.logs("model_call")).toHaveLength(1);
});

test.each(["http://127.0.0.1/deals", "http://localhost/deals", "http://169.254.169.254/deals", "https://fares.example.com:8443/deals"])(
  "refuses to watch %s even when the person sent it",
  async (url) => {
    const { chat, attempts } = await setup("watch-refuse-" + url.replace(/\W/g, "-"), { url });
    await chat.say(`Tell me when the fare drops under 2000 ${url}`);
    expect((await chat.received()).join(" ")).toMatch(/public.*link/i);
    await chat.advanceTo("2099-11-04T12:01");
    expect(attempts()).toBe(0);
  },
);

test("refuses a link the person did not send", async () => {
  const { chat, attempts } = await setup("watch-not-sent");
  await chat.say("Tell me when the fare drops under 2000 https://other.example.com/deals");
  expect((await chat.received()).join(" ")).toMatch(/public.*link/i);
  await chat.advanceTo("2099-11-04T12:01");
  expect(attempts()).toBe(0);
});

test("a hostname resolving to a private address never receives a page request", async () => {
  const { chat, attempts } = await setup("watch-private-dns", { address: "192.168.0.1" });
  await chat.say(`Watch ${pageUrl}`);
  await chat.received();
  await chat.advanceTo("2099-11-04T13:01");
  expect(attempts()).toBe(0);
  expect(await chat.received()).toEqual([expect.stringContaining("stopped")]);
});

test("repeated fetch failures stop the watch and send one notice", async () => {
  const { chat, setPrice, attempts } = await setup("watch-fails");
  setPrice(null);
  await chat.say(`Watch ${pageUrl}`);
  await chat.received();
  await chat.advanceTo("2099-11-04T11:01");
  expect(await chat.received()).toEqual([]);
  await chat.advanceTo("2099-11-04T12:01");
  expect(await chat.received()).toEqual([expect.stringContaining("stopped")]);
  await chat.advanceTo("2099-11-04T14:01");
  expect(attempts()).toBe(3);
  expect(await chat.received()).toEqual([]);
  expect(chat.logs("model_call")).toHaveLength(1);
});

test("all five requested watches that match on the same day deliver", async () => {
  const watches = Array.from({ length: 5 }, (_, i) => ({ ...watch(`${pageUrl}/${i + 1}`), key: `flight${i + 1}` }));
  const { chat, setPrice } = await setup("watch-five", { actions: watches });
  await chat.say(`Watch these fares: ${watches.map((w) => w.url).join(" ")}`);
  await chat.received();
  setPrice(1800);
  await chat.advanceTo("2099-11-04T11:01");
  expect(await chat.received()).toEqual(watches.map((w) => expect.stringContaining(`${w.key} reached 1,800`)));
  expect((await chat.snapshot()).unaskedSentToday).toBe(0);
});

test("a watch delivers after three nudges and a fourth nudge still hits the daily cap", async () => {
  const nudges = [1, 2, 3, 4].map((n) => `Nudge ${n}`);
  const actions = nudges.map((n, i) => schedule(`nudge-${i + 1}`, i === 3 ? "2099-11-04T13:00" : "2099-11-04T11:00", n, false));
  const { chat, setPrice } = await setup("watch-after-nudges", {
    actions: [watch(), ...actions],
    followups: nudges.map((n) => turn({ actions: [send(n)] })),
  });
  await chat.say(`Watch ${pageUrl}`);
  await chat.received();
  await chat.advanceTo("2099-11-04T11:01");
  expect(await chat.received()).toEqual(nudges.slice(0, 3));
  setPrice(1800);
  await chat.advanceTo("2099-11-04T12:01");
  const alert = await chat.received();
  await chat.advanceTo("2099-11-04T13:01");
  expect(await chat.received()).toEqual([]);
  expect(chat.logs("unasked").map((r) => r.status)).toEqual(["sent", "sent", "sent", "dropped_budget"]);
  expect(alert).toEqual([expect.stringContaining("1,800")]);
});

test("a watch that matches during quiet hours sends in the morning at the LINE quota reserve", async () => {
  const ledger = memoryLedger();
  ledger.lineQuotaReading = { at: local("2099-11-04T21:30"), month: "2099-11", limit: 1000, used: 950 };
  const { chat, setPrice, attempts } = await setup("watch-quiet", {
    at: "2099-11-04T21:30", end: "2099-11-05T12:00", channel: "line", ledger,
  });
  await chat.say(`Watch ${pageUrl}`);
  await chat.received();
  setPrice(1800);
  await chat.advanceTo("2099-11-04T23:00");
  expect(attempts()).toBe(2);
  expect(await chat.received()).toEqual([]);
  await chat.advanceTo("2099-11-05T07:59");
  expect(await chat.received()).toEqual([]);
  await chat.advanceTo("2099-11-05T08:00");
  expect(await chat.received()).toEqual([expect.stringContaining("1,800")]);
  expect(chat.logs("model_call")).toHaveLength(1);
});

test.each(["502", "network"])("Telegram retries a watch alert after a %s error", async (failure) => {
  const { chat, setPrice } = await setup(`watch-telegram-${failure}`, { channel: "telegram" });
  await chat.say(`Watch ${pageUrl}`);
  const telegram = telegramChannel({ botToken: "123:abc", webhookSecret: "test" });
  const stub = env.AGENT.get(env.AGENT.idFromName(chat.agent));
  await runInDurableObject(stub, (agent) => agent.withDeps({
    channels: { line: chat.channel, dev: chat.channel, telegram: { receive: telegram.receive, deliver: telegram.deliver } },
  }));
  const attempts: string[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    attempts.push(String(JSON.parse(String(init?.body)).text));
    if (attempts.length === 1) {
      if (failure === "network") throw new TypeError("Network connection lost");
      return Response.json({ ok: false, description: "Bad Gateway" }, { status: 502 });
    }
    return Response.json({ ok: true, result: { message_id: 1 } });
  });
  try {
    setPrice(1800);
    await chat.advanceTo("2099-11-04T11:01");
  } finally {
    fetch.mockRestore();
  }
  expect(attempts).toEqual([expect.stringContaining("1,800"), expect.stringContaining("1,800")]);
  const { outbox, pendingWatches } = await chat.snapshot();
  expect(outbox.filter((o) => o.texts.some((text) => text.includes("1,800")))).toEqual([
    expect.objectContaining({ status: "sent" }),
  ]);
  expect(pendingWatches).toEqual([]);
});

test("a pending alert saved by the old version delivers after the upgrade", async () => {
  const ledger = memoryLedger();
  ledger.lineQuotaReading = { at: local("2099-11-04T21:30"), month: "2099-11", limit: 1000, used: 950 };
  const { chat, setPrice } = await setup("watch-old-outbox", {
    at: "2099-11-04T21:30", end: "2099-11-05T12:00", channel: "line", ledger,
  });
  await chat.say(`Watch ${pageUrl}`);
  await chat.received();
  setPrice(1800);
  await chat.advanceTo("2099-11-04T23:00");
  expect(await chat.received()).toEqual([]);

  const stub = env.AGENT.get(env.AGENT.idFromName(chat.agent));
  await runInDurableObject(stub, (_agent, state) => {
    const sql = state.storage.sql;
    sql.exec("UPDATE outbox SET intent = 'unasked', trigger_kind = 'wakeup', purpose = 'unlinked' WHERE event_key GLOB 'watch:*'");
    const beforeRequestedWatchNotices = MIGRATIONS.findIndex((m) => m.includes("event_key GLOB 'watch:*' AND intent = 'unasked'"));
    expect(beforeRequestedWatchNotices).toBeGreaterThan(0);
    sql.exec("UPDATE meta SET v = ? WHERE k = 'schema_version'", String(beforeRequestedWatchNotices));
    migrate(state.storage);
  });
  await chat.advanceTo("2099-11-05T08:00");
  expect(await chat.received()).toEqual([expect.stringContaining("1,800")]);
});

test.each([
  ["en", "page watches"],
  ["th", "รายการติดตามหน้าเว็บ"],
])("/forget all names deleted page watches in %s", async (language, copy) => {
  const { chat } = await setup(`watch-forget-${language}`, {
    actions: [watch(), { type: "set_locale", timeZone: "Asia/Bangkok", language }],
  });
  await chat.say(`Watch ${pageUrl}`);
  await chat.received();
  expect((await chat.snapshot()).pendingWatches).toEqual([{ key: "flight" }]);
  await chat.say("/forget all");
  expect(await chat.received()).toEqual([expect.stringContaining(copy)]);
  expect((await chat.snapshot()).pendingWatches).toEqual([]);
});

test("the person can list and stop a watch without a model", async () => {
  const { chat, setPrice, attempts } = await setup("watch-stop");
  await chat.say(`Watch ${pageUrl}`);
  await chat.received();
  await chat.say("/watch");
  expect((await chat.received()).join(" ")).toContain("fares.example.com");
  await chat.say("/watch stop flight");
  expect((await chat.received()).join(" ")).toContain("Stopped");
  setPrice(1800);
  await chat.advanceTo("2099-11-04T12:01");
  expect(await chat.received()).toEqual([]);
  expect(attempts()).toBe(1);
  expect(chat.logs("model_call")).toHaveLength(1);
});

test("an outbox write failure keeps a matched watch active until its single alert can be saved", async () => {
  const { chat, setPrice } = await setup("watch-outbox-failure");
  await chat.say(`Watch ${pageUrl}`);
  await chat.received();
  const stub = env.AGENT.get(env.AGENT.idFromName(chat.agent));
  await runInDurableObject(stub, (_agent, state) => {
    state.storage.sql.exec(`CREATE TRIGGER reject_watch_outbox BEFORE INSERT ON outbox
      WHEN NEW.event_key GLOB 'watch:*' BEGIN SELECT RAISE(ABORT, 'watch outbox unavailable'); END`);
  });
  setPrice(1800);
  chat.clock.set(local("2099-11-04T11:01"));
  for (let attempt = 0; attempt < 2; attempt++) {
    await chat.alarm();
    expect((await chat.snapshot()).pendingWatches).toEqual([{ key: "flight" }]);
    expect(await chat.received()).toEqual([]);
  }
  await runInDurableObject(stub, (_agent, state) => {
    state.storage.sql.exec("DROP TRIGGER reject_watch_outbox");
  });
  await Promise.all([chat.alarm(), chat.alarm()]);
  expect(await chat.received()).toEqual([expect.stringContaining("1,800")]);
  expect((await chat.snapshot()).pendingWatches).toEqual([]);
  await chat.advanceTo("2099-11-04T13:00");
  expect(await chat.received()).toEqual([]);
});
