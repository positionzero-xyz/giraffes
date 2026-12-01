import { SELF } from "cloudflare:test";
import { expect, test } from "vitest";
import type { BoxClient } from "../src/box/client";
import { telegramChannel } from "../src/channels/telegram";
import { TAKEOVER_MS, type TakeoverOperation } from "../../box/src/takeover-wire.ts";
import { chat, devChat, fakeBox, local } from "./testkit";

const ORIGIN = "https://giraffes.test";

async function offer(user: string) {
  const box = fakeBox({ signedIn: true });
  const offered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<"completed" | "timed_out">();
  const operations: TakeoverOperation[] = [];
  let aborted = false;
  const client: BoxClient = {
    ...box.deps.client,
    async agent(url, token, req, { stop, takeover } = {}) {
      if (takeover) {
        const abort = () => release.resolve("completed");
        stop?.addEventListener("abort", abort, { once: true });
        try {
          await takeover.offer();
          offered.resolve();
          const ending = await release.promise;
          if (stop?.aborted) {
            aborted = true;
            return { kind: "stopped" };
          }
          if (ending === "timed_out") await takeover.ended(true);
        } finally {
          stop?.removeEventListener("abort", abort);
        }
      }
      return box.deps.client.agent(url, token, req, { stop });
    },
    async browser(_url, _token, _id, op) {
      operations.push(op);
      if (op.kind === "end") release.resolve("completed");
      return op.kind === "frame"
        ? new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { headers: { "content-type": "image/jpeg" } })
        : new Response(null, { status: 204 });
    },
  };
  const channel = await devChat(user, { at: "2099-11-04T10:00", model: null, box: { ...box.deps, client } });
  await channel.say("/claude");
  box.replies.push({ kind: "reply", step: chat("Turn complete.") });
  await channel.post("Look at https://example.com/ and let me help.");
  const turn = channel.alarm();
  await offered.promise;
  try {
    const offer = (await channel.snapshot()).browserNotice?.url;
    if (!offer) throw new Error("The owner never got a browser link");
    const link = new URL(offer);
    const token = link.hash.slice(1);
    link.hash = "";
    const post = (body: object, cookie?: string) => SELF.fetch(link.href, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    const open = async () => {
      const response = await post({ kind: "open", token });
      expect(response.status).toBe(200);
      const setCookie = response.headers.get("set-cookie");
      expect(setCookie).toContain("; HttpOnly; SameSite=Strict; Secure");
      if (!setCookie) throw new Error("The viewer was not bound to a cookie");
      const { code } = await response.json<{ code: string }>();
      return { code, cookie: setCookie.split(";")[0] };
    };
    const approve = (code: string, as = user) => SELF.fetch(ORIGIN + "/webhook/dev", {
      method: "POST", body: JSON.stringify({ user: as, text: "/browser " + code, id: crypto.randomUUID() }),
    });
    return { channel, operations, post, open, approve, token, get aborted() { return aborted; }, release: () => release.resolve("completed"), timeOut: () => release.resolve("timed_out"), turn };
  } catch (error) {
    release.resolve("completed");
    await turn;
    throw error;
  }
}

test("the chat owner unlocks exactly one browser and only in-page input gets through", async () => {
  const s = await offer("takeover-owner");
  try {
    const { code, cookie } = await s.open();
    expect((await s.post({ kind: "open", token: s.token })).status).toBe(404);
    expect((await s.post({ kind: "open", token: s.token }, cookie)).status).toBe(404);
    expect((await s.post({ kind: "frame" })).status).toBe(404);
    expect((await s.approve(code, "takeover-stranger")).status).toBe(200);
    expect((await s.post({ kind: "frame" }, cookie)).status).toBe(425);
    expect(s.operations).toEqual([]);
    expect((await s.approve(code)).status).toBe(200);
    const frame = await s.post({ kind: "frame" }, cookie);
    expect(frame.headers.get("content-type")).toBe("image/jpeg");
    expect((await frame.arrayBuffer()).byteLength).toBe(4);
    expect((await s.post({ kind: "tap", x: -0.01, y: 0.2 }, cookie)).status).toBe(400);
    expect((await s.post({ kind: "tap", x: 0.01, y: 1 }, cookie)).status).toBe(400);
    expect((await s.post({ kind: "key", key: "Control+L" }, cookie)).status).toBe(400);
    expect((await s.post({ kind: "tap", x: 0.99, y: 0.2 }, cookie)).status).toBe(204);
    expect((await s.post({ kind: "end" }, cookie)).status).toBe(204);
    expect((await s.post({ kind: "frame" }, cookie)).status).toBe(404);
    expect(s.operations).toEqual([{ kind: "frame" }, { kind: "tap", x: 0.99, y: 0.2 }, { kind: "end" }]);
  } finally {
    s.release();
    await s.turn;
  }
});

test("a link that was never opened expires and the person gets a plain message", async () => {
  const s = await offer("takeover-expiry");
  try {
    s.channel.clock.set((s.channel.clock.now() + TAKEOVER_MS) as ReturnType<typeof local>);
    expect((await s.post({ kind: "open", token: s.token })).status).toBe(404);
    // The authenticated box normally emits this event when its own timer elapses.
    s.timeOut();
    await s.turn;
    expect((await s.channel.snapshot()).browserNotice).toEqual({ text: "The browser link expired before it was opened." });
    expect(s.operations).toEqual([]);
  } finally {
    s.release();
    await s.turn;
  }
});

test("turn completion revokes even an approved browser", async () => {
  const s = await offer("takeover-end-turn");
  try {
    const { code, cookie } = await s.open();
    await s.approve(code);
    expect((await s.post({ kind: "frame" }, cookie)).status).toBe(200);
    s.release();
    await s.turn;
    expect((await s.post({ kind: "frame" }, cookie)).status).toBe(404);
    expect((await s.channel.snapshot()).browserNotice).toBeUndefined();
  } finally {
    s.release();
    await s.turn;
  }
});

test("/stop ends the turn and revokes the browser takeover", async () => {
  const s = await offer("takeover-stop");
  try {
    const { code, cookie } = await s.open();
    await s.approve(code);
    expect((await s.post({ kind: "frame" }, cookie)).status).toBe(200);

    await s.channel.post("/stop");
    expect((await s.post({ kind: "frame" }, cookie)).status).toBe(404);
    expect(s.operations).toEqual([{ kind: "frame" }, { kind: "end" }]);
    await s.turn;
    expect(s.aborted).toBe(true);
    expect((await s.channel.snapshot()).browserNotice).toBeUndefined();
    expect((await s.channel.snapshot()).outbox.map((reply) => reply.texts[0])).toContain("Stopped.");
    expect((await s.channel.snapshot()).outbox.map((reply) => reply.texts[0])).not.toContain("Turn complete.");
  } finally {
    s.release();
    await s.turn;
  }
});

test("a Telegram group message cannot reach a private agent or trigger a link", async () => {
  const adapter = telegramChannel({ botToken: "123:abc", webhookSecret: "fixture" });
  const receive = (chat: { id: number; type: string }, from: number, text: string) => adapter.receive(new Request(ORIGIN + "/webhook/telegram", {
    method: "POST", headers: { "x-telegram-bot-api-secret-token": "fixture" },
    body: JSON.stringify({ update_id: 100, message: {
      message_id: 1, date: 4097563200, chat, from: { id: from }, text,
    } }),
  }));
  const ignored = { kind: "accepted", envelopes: [], ignored: 1 };
  expect(await receive({ id: -153, type: "group" }, 777000111, "Open a page and give me control")).toEqual(ignored);
  expect(await receive({ id: -153, type: "group" }, 777000111, "/browser ABCDEF")).toEqual(ignored);
  expect(await receive({ id: 777000111, type: "private" }, 777000112, "/browser ABCDEF")).toEqual(ignored);
  expect(await receive({ id: 777000111, type: "private" }, 777000111, "/browser ABCDEF")).toMatchObject({
    kind: "accepted", envelopes: [{ agent: "p:telegram:777000111", event: { kind: "message", text: "/browser ABCDEF" } }],
  });
});
