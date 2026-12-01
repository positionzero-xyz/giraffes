import { env, runInDurableObject, SELF } from "cloudflare:test";
import { createHmac } from "node:crypto";
import { expect, test, vi } from "vitest";
import { lineChannel } from "../src/channels/line";
import { telegramChannel } from "../src/channels/telegram";
import type { EpochMs, OutboxId } from "../src/domain";
import worker from "../src/worker";
import { chat, devChat, fakeBox, turn } from "./testkit";

const AT = "2099-11-04T10:00";
const LINE_OWNER = "U" + "a".repeat(32);
const LINE_OTHER = "U" + "b".repeat(32);
const LINE_SECRET = "mock-webhook-key";
const line = lineChannel({ channelSecret: LINE_SECRET, accessToken: "unused" });
const telegram = telegramChannel({ botToken: "123:abc", webhookSecret: "unused" });
const csv = { fileName: "report.csv", mimeType: "text/csv" as const, data: btoa("day,total\nMon,25\n"), caption: "Sales" };
const png = {
  fileName: "chart.png", mimeType: "image/png" as const,
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2cAAAAASUVORK5CYII=",
};

async function account(channel: "line" | "telegram" | undefined, user: string) {
  const box = fakeBox({ signedIn: true, volume: "9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b" });
  const c = await devChat(user, { channel, model: null, box: box.deps, at: AT });
  if (channel) await c.consent();
  await c.say("/claude");
  expect((await c.snapshot()).box?.state).toBe("signed_in");
  const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
  await runInDurableObject(stub, (agent) => agent.withDeps({ channels: { line, telegram, dev: c.channel } }));
  const file = async (file: typeof csv | typeof png) => {
    box.replies.push({ kind: "reply", step: chat("Here it is."), file });
    await c.say("Send the file.");
  };
  return { c, stub, file };
}

test("the box's chart appears after its text in the dev delivery record and the bytes are cleared", async () => {
  const { c, stub, file } = await account(undefined, "file-dev");
  await file(png);
  expect((await c.snapshot()).outbox.at(-1)).toMatchObject({ status: "sent", texts: ["Here it is."], attachment: "image" });
  await runInDurableObject(stub, (_agent, state) => {
    expect(state.storage.sql.exec("SELECT count(*) AS n FROM outbox_file").one().n).toBe(0);
  });
});

test("Telegram says when an upload fails for good and never sends the file twice", async () => {
  const { c, file } = await account("telegram", "7001236");
  const calls: { path: string; text?: string }[] = [];
  let uploads = 0;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const path = request.url.split("/").at(-1) ?? "";
    if (path === "sendChatAction") return Response.json({});
    if (path === "sendMessage") {
      const body = await request.json() as { text?: string };
      calls.push({ path, text: body.text });
      return Response.json({ ok: true, result: { message_id: calls.length } });
    }
    if (path === "sendDocument") {
      calls.push({ path });
      uploads++;
      if (uploads === 1) return Response.json({ parameters: { retry_after: 0 } }, { status: 429 });
      return Response.json({ description: "Bad Request: file rejected" }, { status: 400 });
    }
    return Response.json({ ok: true, result: { message_id: 99 } });
  });
  try {
    await file(csv);
    expect(calls.map((call) => call.path)).toEqual(["sendMessage", "sendDocument", "sendDocument", "sendMessage"]);
    expect(calls.map((call) => call.text).filter(Boolean)).toEqual([
      "Here it is.",
      "I couldn't send the file. The delivery failed.",
    ]);
    await c.advanceTo("2099-11-04T10:05");
    expect(uploads).toBe(2);
    expect((await c.snapshot()).outbox.at(-1)?.status).toBe("sent");
  } finally {
    fetch.mockRestore();
  }
});

test("an oversize file from the box gets the size reason instead of disappearing", async () => {
  const { c, file } = await account(undefined, "file-oversize");
  const oversized = { ...csv, data: btoa("A".repeat(1_000_001)) };
  await file(oversized);
  expect((await c.snapshot()).outbox.at(-1)).toMatchObject({
    status: "sent",
    texts: ["Here it is.", "I couldn't send the file because it is over 1 MB."],
  });
  expect((await c.snapshot()).outbox.at(-1)?.attachment).toBeUndefined();
});

test("a box turn that reads mail and attaches a file delivers both", async () => {
  const box = fakeBox({ signedIn: true, volume: "9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b" });
  const c = await devChat("file-read-connection", { channel: undefined, model: null, box: box.deps, at: AT });
  await c.say("/claude");
  expect((await c.snapshot()).box?.state).toBe("signed_in");
  const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
  await runInDurableObject(stub, (agent) => {
    agent.withDeps({
      channels: { line, telegram, dev: c.channel },
      readConnection: async () => ({ kind: "evidence", text: "one unread message", current: () => true }),
    });
  });
  box.replies.push(
    {
      kind: "reply",
      step: turn({ actions: [{ type: "read_connection", operation: "mail_search", account: "", query: "unread" }] }),
      file: csv,
    },
    { kind: "reply", step: { kind: "output", value: { text: "One unread message about the appointment." } } },
  );
  await c.say("Anything urgent in my inbox?");
  expect(box.parses.filter((p) => p.agent === null)).toHaveLength(1);
  expect((await c.snapshot()).outbox.at(-1)).toMatchObject({ status: "sent", attachment: "document" });
});

test.each([{ file: csv, method: "sendDocument", field: "document" }, { file: png, method: "sendPhoto", field: "photo" }])(
  "Telegram uses $method after the reply and only retries a rejected upload",
  async ({ file: given, method, field }) => {
    const { c, file } = await account("telegram", "7001234");
    const sends: string[] = [];
    let attempts = 0;
    let accepted = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const path = request.url.split("/").at(-1) ?? "";
      if (path === "sendChatAction") return Response.json({});
      sends.push(path);
      if (path === method) {
        const form = await request.formData();
        const upload = form.get(field);
        expect(upload).toBeInstanceOf(File);
        if (!(upload instanceof File)) throw new Error("missing upload");
        expect(upload.name).toBe(given.fileName);
        expect(upload.type).toBe(given.mimeType);
        expect(await upload.bytes()).toEqual(Uint8Array.from(atob(given.data), (c) => c.charCodeAt(0)));
        if (++attempts === 1) return Response.json({ parameters: { retry_after: 30 } }, { status: 429 });
        accepted++;
      }
      return Response.json({ ok: true, result: { message_id: sends.length } });
    });
    try {
      await file(given);
      await c.advanceTo("2099-11-04T10:02");
      expect(sends).toEqual(["sendMessage", method, method]);
      expect(accepted).toBe(1);
      expect((await c.snapshot()).outbox.at(-1)?.status).toBe("sent");
    } finally {
      fetch.mockRestore();
    }
  },
);

test("an interrupted Telegram upload cannot run again after outbox recovery", async () => {
  const { c, stub, file } = await account("telegram", "7001235");
  const seen: string[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input).split("/").at(-1) ?? "";
    if (path === "sendChatAction") return Response.json({});
    seen.push(path);
    return path === "sendDocument"
      ? new Response(null, { status: 500 })
      : Response.json({ ok: true, result: { message_id: 1 } });
  });
  try {
    // A rate limit on the text leaves a pending file. Seed the durable state as it is immediately
    // after the file request has started and before Telegram's acceptance could be recorded.
    fetch.mockImplementationOnce(async () => Response.json({}));
    fetch.mockImplementationOnce(async () => Response.json({ parameters: { retry_after: 30 } }, { status: 429 }));
    await file(csv);
    const id = (await c.snapshot()).outbox.at(-1)?.id;
    await runInDurableObject(stub, (_agent, state) => {
      state.storage.sql.exec("UPDATE outbox SET status = 'sending', sent_parts = '[null]' WHERE id = ?", id);
      state.storage.sql.exec("UPDATE outbox_file SET upload_started = 1 WHERE outbox_id = ?", id);
      // A revived instance runs recovery first. Its recovered state is pending + in doubt.
      state.storage.sql.exec("UPDATE outbox SET status = 'pending', in_doubt = 1 WHERE id = ? AND status = 'sending'", id);
    });
    await c.advanceTo("2099-11-04T10:02");
    expect(seen).toEqual(["sendMessage"]);
    expect((await c.snapshot()).outbox.find((row) => row.id === id)?.status).toBe("dropped");
  } finally {
    fetch.mockRestore();
  }
});

async function approval(userId: string, id: string, nonce: string): Promise<Response> {
  const body = JSON.stringify({ events: [{
    type: "message", webhookEventId: crypto.randomUUID(), timestamp: Date.now(),
    source: { type: "user", userId }, message: { type: "text", text: "/download " + id + "." + nonce },
  }] });
  const signature = createHmac("sha256", LINE_SECRET).update(body).digest("base64");
  const request = new Request("https://giraffes.test/webhook/line", {
    method: "POST", headers: { "x-line-signature": signature }, body,
  });
  return worker.fetch(request, { ...env, LINE_CHANNEL_SECRET: LINE_SECRET, LINE_CHANNEL_ACCESS_TOKEN: "unused" });
}

function download(token: string, nonce: string): Promise<Response> {
  return SELF.fetch("https://giraffes.test/file", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, nonce }),
  });
}

test("LINE appends a native image and retries the same accepted push without duplicates", async () => {
  const { c, file } = await account("line", LINE_OWNER);
  const pushes: { key: string | null; path: string; body: { messages: Record<string, string>[] } }[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/loading/start")) return Response.json({});
    pushes.push({ key: request.headers.get("x-line-retry-key"), path: request.url, body: await request.json() });
    // LINE accepted the first push, but the Worker lost the response.
    if (pushes.length === 1) throw new Error("lost reply");
    return Response.json({ message: "The retry key is already accepted" }, { status: 409 });
  });
  try {
    await file(png);
    await c.advanceTo("2099-11-04T10:02");
    expect(pushes).toHaveLength(2);
    expect(pushes[0]).toEqual(pushes[1]);
    expect(pushes[0].key).toMatch(/^[0-9a-f-]{36}$/);
    expect(pushes[0].path).toMatch(/\/push$/);
    const [text, image] = pushes[0].body.messages;
    expect(text).toEqual({ type: "text", text: "Here it is." });
    expect(image).toEqual({ type: "image", originalContentUrl: image.previewImageUrl, previewImageUrl: expect.stringContaining("/file/image/") });
    const response = await SELF.fetch(image.originalContentUrl);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.from(atob(png.data), (c) => c.charCodeAt(0)));
    expect((await c.snapshot()).outbox.at(-1)?.status).toBe("sent");
    expect(JSON.stringify(await c.snapshot())).not.toContain(image.originalContentUrl);
  } finally {
    fetch.mockRestore();
  }
});

test("LINE documents require approval from the original signed chat and expire or disappear after use", async () => {
  const { c, file } = await account("line", LINE_OWNER);
  const pushed: string[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/push")) {
      const body: { messages: { text: string }[] } = await request.json();
      pushed.push(body.messages.at(-1)?.text ?? "");
    }
    return Response.json({});
  });
  const nonce = "a".repeat(24);
  const newLink = async () => {
    await file(csv);
    const link = new URL(pushed.at(-1)?.split("\n").at(-1) ?? "");
    expect(link.pathname).toBe("/file");
    return { token: link.hash.slice(1), id: (await c.snapshot()).outbox.at(-1)?.id ?? "" };
  };
  try {
    const { token, id } = await newLink();
    expect(pushed[0]).toContain("report.csv");
    expect(JSON.stringify(await c.snapshot())).not.toContain(token);
    expect((await download("", nonce)).status).toBe(404);
    expect((await download(token, nonce)).status).toBe(404);
    expect((await approval(LINE_OTHER, id, nonce)).status).toBe(200);
    expect((await download(token, nonce)).status).toBe(404);
    expect((await approval(LINE_OWNER, id, nonce)).status).toBe(200);
    const ok = await download(token, nonce);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-disposition")).toBe('attachment; filename="report.csv"');
    expect(await ok.text()).toBe(atob(csv.data));
    expect((await download(token, nonce)).status).toBe(404);

    const another = await newLink();
    const secret = env.REMOVAL_MARK_SECRET ?? "";
    const { attachmentToken } = await import("../src/agent/attachment");
    const expired = await attachmentToken(secret, env.AGENT.idFromName(c.agent).toString(), another.id as OutboxId, (Date.now() - 1) as EpochMs, "download");
    await approval(LINE_OWNER, another.id, nonce);
    expect((await download(expired, nonce)).status).toBe(404);
    await c.advanceTo("2099-11-04T10:16");
    expect((await download(another.token, nonce)).status).toBe(404);

    const forgotten = await newLink();
    await approval(LINE_OWNER, forgotten.id, nonce);
    await c.say("/forget all");
    expect((await download(forgotten.token, nonce)).status).toBe(404);

  } finally {
    fetch.mockRestore();
  }
});


test("confirming account erase revokes an approved LINE file", async () => {
  const { c, stub, file } = await account("line", LINE_OWNER);
  let fileUrl = "";
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/push")) {
      const body: { messages: { text: string }[] } = await request.json();
      fileUrl = body.messages.at(-1)?.text.split("\n").at(-1) ?? "";
    }
    return Response.json({});
  });
  try {
    await file(csv);
    const token = new URL(fileUrl).hash.slice(1);
    const id = (await c.snapshot()).outbox.at(-1)?.id ?? "";
    const nonce = "c".repeat(24);
    await approval(LINE_OWNER, id, nonce);
    await runInDurableObject(stub, (agent) => agent.withDeps({ channels: { line: c.channel, telegram, dev: c.channel } }));
    await c.say("/erase");
    const confirm = c.channel.delivered.at(-1)?.button;
    if (!confirm) throw new Error("The erase confirmation was missing");
    await c.tap(confirm.data);
    expect((await c.snapshot()).agent).toBeNull();
    expect((await download(token, nonce)).status).toBe(404);
  } finally {
    fetch.mockRestore();
  }
});
