import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { devChat, local, quiet, scripted, turn } from "./testkit";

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

async function setup(name: string, opts: { at?: string; end?: string; url?: string; address?: string } = {}) {
  let price: number | null = 2500;
  let attempts = 0;
  const model = scripted([turn({
    actions: [{ ...watch(opts.url), ...(opts.end ? { end: opts.end } : {}) }, { type: "set_checkin", time: null }, quiet()],
  })]);
  const chat = await devChat(name, { at: opts.at ?? "2099-11-04T10:00", model });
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
  expect((await chat.snapshot()).unaskedSentToday).toBe(1);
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

test("a watch can match during quiet hours and sends once when they end", async () => {
  const { chat, setPrice, attempts } = await setup("watch-quiet", { at: "2099-11-04T21:30", end: "2099-11-05T12:00" });
  await chat.say(`Watch ${pageUrl}`);
  await chat.received();
  setPrice(1800);
  await chat.advanceTo("2099-11-04T23:00");
  expect(attempts()).toBe(2);
  expect(await chat.received()).toEqual([]);
  expect((await chat.snapshot()).outbox).toContainEqual(expect.objectContaining({ intent: "unasked", status: "pending" }));
  await chat.advanceTo("2099-11-05T08:00");
  expect(await chat.received()).toEqual([expect.stringContaining("1,800")]);
  expect(chat.logs("model_call")).toHaveLength(1);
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
