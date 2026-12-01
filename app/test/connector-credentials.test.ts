import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { Connections } from "../src/connectors/connections";
import { base64, secretScrubber } from "../src/connectors/mail/core";
import type { EpochMs } from "../src/domain";
import { devChat, holding } from "./testkit";

test("the saved credential is opaque to storage scans and revoke aborts an active use", async () => {
  const chat = await devChat("credential-boundary", { model: null, at: "2099-11-04T10:00" });
  await chat.say("Hello");
  const object = env.AGENT.getByName(chat.agent);
  const password = "fixture-password-with-quote-\"-and-backslash-\\";
  const marker = "fixture-password-with-quote";
  const nonceHash = crypto.randomUUID();
  const now = chat.clock.now();
  await runInDurableObject(object, async (_agent, state) => {
    const connections = new Connections(state.storage);
    const secrets = { current: "fixture-password-sealing-value", previous: null };
    connections.issueTicket(nonceHash, (now + 60_000) as EpochMs, now);
    expect(await connections.add({
      owner: chat.agent, nonceHash, secret: secrets.current, now: () => now, allowed: () => true,
      form: { label: "Fixture", password, settings: { kind: "calendar", username: "fixture", url: "https://example.test/" } },
    })).toBe(true);
    expect(connections.hasTicket(nonceHash, now)).toBe(false);
    const connection = connections.list()[0];
    expect(connection).toMatchObject({ kind: "calendar", state: "active" });
    expect(JSON.stringify(connection)).not.toContain(marker);
    const row = state.storage.sql.exec<{ settings: string; ciphertext: ArrayBuffer }>("SELECT settings,ciphertext FROM connection").one();
    const findBytes = (value: BufferSource) => new TextDecoder().decode(value).includes(marker);
    expect(findBytes(new TextEncoder().encode(password))).toBe(true);
    expect(findBytes(row.ciphertext)).toBe(false);
    expect(row.settings).not.toContain(marker);

    const entered = Promise.withResolvers<void>();
    const captured = connections.use(chat.agent, connection, secrets, AbortSignal.timeout(5000), async (_settings, raw, signal) => {
      expect(raw).toBe(password);
      const stopped = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      entered.resolve();
      await stopped;
      return "late result";
    });
    await entered.promise;
    expect(connections.update(connection.id, "revoke")).toBe(true);
    expect(await captured).toBeNull();
    expect(await connections.use(chat.agent, connection, secrets, AbortSignal.timeout(1000), async () => {
      throw new Error("revoked connection was called");
    })).toBeNull();
  });
  expect(await holding(chat.agent, marker)).toEqual([]);
});

test("provider content cannot echo the configured password in raw, JSON or base64 form", () => {
  const user = "fixture@example.test";
  const pass = 'fixture\"configured\\password';
  const clean = secretScrubber({ user, pass });
  const raw = JSON.stringify({ password: pass, basic: base64(`${user}:${pass}`), plain: base64(`\0${user}\0${pass}`) });
  expect(clean(raw)).toBe('{"password":"[hidden]","basic":"[hidden]","plain":"[hidden]"}');
  expect(clean(pass)).toBe("[hidden]");
});
