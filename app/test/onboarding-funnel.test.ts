import { env, SELF } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import type { AgentKey } from "../src/domain";
import { erasePersonLedger } from "../src/ledger/erase";
import { d1Ledger, type LogRow } from "../src/ledger/ledger";
import { devChat, fakeBox, fakeProvider, local, scripted, send, type DevChat, type ProviderStep } from "./testkit";

const KEY = "oc_sk_live_abcdefghijklmnop0123456789";
const PROBE_OK: ProviderStep = { kind: "output", value: { ok: true } };
const reply = (text: string): ProviderStep => ({ kind: "output", value: { actions: [send(text)], tasks: [], about: "" } });
const KEY_LINK = /https:\/\/giraffes\.test\/key#t=([^&\s]+)&l=(en|th)/;
const BOX_LINK = /https:\/\/\S+\/signin#t=\S+/;
const START = Number(local("2099-11-04T10:00"));
const MINUTE = 60_000;

type Route = "claude" | "key" | "mistral";
type Step = "started" | "saved";
type Language = "en" | "th";
type Gate = { readonly route: Route; readonly language: Language; readonly started: number; readonly saved: number; readonly replied_10m: number; readonly replied_10m_rate: number };

async function keyTicket(c: DevChat): Promise<string> {
  await c.say("/key");
  const text = (await c.received()).join("\n");
  const ticket = KEY_LINK.exec(text)?.[1];
  if (!ticket) throw new Error(`no key link in: ${text}`);
  return ticket;
}

function submitKey(ticket: string): Promise<Response> {
  const body = { ticket, provider: "opencode-go", model: "", baseUrl: "", key: KEY };
  return SELF.fetch("https://giraffes.test/key", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function ship(c: DevChat): Promise<void> {
  const rows: LogRow[] = [...c.logs("onboarding"), ...c.logs("model_call")];
  await d1Ledger(env.LEDGER).append(rows);
}

async function onboardingEvent(id: string, agent: string, route: Route, step: Step, language: Language, at: number): Promise<void> {
  await env.LEDGER.prepare("INSERT INTO onboarding_event (id, agent_key, route, step, language, outcome, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, agent, route, step, language, step === "started" ? "link" : "connected", at)
    .run();
}

async function turnCall(id: string, agent: string, at: number, purpose: "turn" | "probe" = "turn"): Promise<void> {
  await env.LEDGER.prepare(
    `INSERT INTO model_call (id, agent_key, purpose, model, backend, status, estimate_micro, cost_micro, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, at)
     VALUES (?, ?, ?, '', 'key', 'settled', 1, 1, 0, 0, 0, 0, ?)`,
  ).bind(id, agent, purpose, at).run();
}

async function gate(route: Route, language: Language): Promise<Gate> {
  const row = await env.LEDGER.prepare("SELECT * FROM gate_onboarding WHERE route = ? AND language = ?").bind(route, language).first<Gate>();
  if (!row) throw new Error(`missing gate row for ${route}/${language}`);
  return row;
}

describe("the onboarding funnel", () => {
  test("a key setup that answers within ten minutes counts started, saved, and replied; its rows carry no secret or link", async () => {
    const provider = fakeProvider([PROBE_OK, reply("Hi from your key.")]);
    const c = await devChat("onboarding-key", { model: null, provider, at: "2099-11-04T10:00" });

    const ticket = await keyTicket(c);
    expect(c.logs("onboarding").map((l) => [l.route, l.step, l.language, l.outcome])).toEqual([["key", "started", "en", "link"]]);

    expect((await submitKey(ticket)).status).toBe(200);
    await c.settle();
    await c.received();
    expect(c.logs("onboarding").map((l) => [l.route, l.step, l.language, l.outcome])).toEqual([
      ["key", "started", "en", "link"],
      ["key", "saved", "en", "connected"],
    ]);
    const packed = JSON.stringify(c.logs("onboarding"));
    expect(packed).not.toContain(KEY);
    expect(packed).not.toContain(ticket);
    expect(packed).not.toContain("giraffes.test/key");

    await ship(c);
    expect(await gate("key", "en")).toMatchObject({ started: 1, saved: 1, replied_10m: 0, replied_10m_rate: 0 });

    c.clock.set(local("2099-11-04T10:05"));
    await c.say("hello");
    expect(await c.received()).toEqual(["Hi from your key."]);
    await ship(c);
    expect(await gate("key", "en")).toMatchObject({ started: 1, saved: 1, replied_10m: 1, replied_10m_rate: 1 });
  });

  test("a Claude setup counts its start and the moment sign-in makes the box ready, without carrying the sign-in link", async () => {
    const box = fakeBox();
    const c = await devChat("onboarding-claude", { model: scripted([]), at: "2099-11-04T10:00", box: box.deps });

    await c.say("/claude");
    const link = BOX_LINK.exec((await c.received()).join("\n"))?.[0];
    if (!link) throw new Error("the setup reply had no sign-in link");
    expect(c.logs("onboarding").map((l) => [l.route, l.step, l.language, l.outcome])).toEqual([["claude", "started", "en", "setting_up"]]);

    expect(await box.signInWith(link, c.clock.now())).toBe(true);
    await c.advanceTo("2099-11-04T10:01");
    expect((await c.snapshot()).box?.state).toBe("signed_in");
    expect(c.logs("onboarding").map((l) => [l.route, l.step, l.language, l.outcome])).toEqual([
      ["claude", "started", "en", "setting_up"],
      ["claude", "saved", "en", "connected"],
    ]);
    expect(JSON.stringify(c.logs("onboarding"))).not.toContain(link);
  });

  test("a reply eleven minutes after starting counts the setup but not the ten-minute reply", async () => {
    await onboardingEvent("late-start", "p:dev:late", "key", "started", "en", START);
    await onboardingEvent("late-save", "p:dev:late", "key", "saved", "en", START + MINUTE);
    await turnCall("late-turn", "p:dev:late", START + 11 * MINUTE);

    expect(await gate("key", "en")).toMatchObject({ started: 1, saved: 1, replied_10m: 0, replied_10m_rate: 0 });
  });

  test("a reply at exactly ten minutes counts, while a probe is not a reply", async () => {
    await onboardingEvent("edge-start", "p:dev:edge", "key", "started", "en", START);
    await onboardingEvent("edge-save", "p:dev:edge", "key", "saved", "en", START + MINUTE);
    await turnCall("edge-probe", "p:dev:edge", START + 30_000, "probe");
    expect(await gate("key", "en")).toMatchObject({ started: 1, saved: 1, replied_10m: 0 });

    await turnCall("edge-turn", "p:dev:edge", START + 10 * MINUTE);
    expect(await gate("key", "en")).toMatchObject({ started: 1, saved: 1, replied_10m: 1, replied_10m_rate: 1 });
  });

  test("a setup that is never saved counts only its start", async () => {
    await onboardingEvent("open-start", "p:dev:open", "claude", "started", "th", START);
    await turnCall("open-other-turn", "p:dev:open", START + 2 * MINUTE);

    expect(await gate("claude", "th")).toMatchObject({ started: 1, saved: 0, replied_10m: 0, replied_10m_rate: 0 });
  });

  test("routes and languages stay in separate rows", async () => {
    await onboardingEvent("key-en-start", "p:dev:key-en", "key", "started", "en", START);
    await onboardingEvent("key-en-save", "p:dev:key-en", "key", "saved", "en", START + MINUTE);
    await turnCall("key-en-turn", "p:dev:key-en", START + 5 * MINUTE);
    await onboardingEvent("key-th-start", "p:dev:key-th", "key", "started", "th", START);
    await onboardingEvent("key-th-save", "p:dev:key-th", "key", "saved", "th", START + MINUTE);
    await onboardingEvent("claude-en-start", "p:dev:claude-en", "claude", "started", "en", START);
    await onboardingEvent("mistral-th-start", "p:dev:mistral-th", "mistral", "started", "th", START);
    await onboardingEvent("mistral-th-save", "p:dev:mistral-th", "mistral", "saved", "th", START + MINUTE);

    expect((await env.LEDGER.prepare("SELECT * FROM gate_onboarding ORDER BY route, language").all<Gate>()).results).toEqual([
      { route: "claude", language: "en", started: 1, saved: 0, replied_10m: 0, replied_10m_rate: 0 },
      { route: "claude", language: "th", started: 0, saved: 0, replied_10m: 0, replied_10m_rate: 0 },
      { route: "key", language: "en", started: 1, saved: 1, replied_10m: 1, replied_10m_rate: 1 },
      { route: "key", language: "th", started: 1, saved: 1, replied_10m: 0, replied_10m_rate: 0 },
      { route: "mistral", language: "en", started: 0, saved: 0, replied_10m: 0, replied_10m_rate: 0 },
      { route: "mistral", language: "th", started: 1, saved: 1, replied_10m: 0, replied_10m_rate: 0 },
    ]);
  });

  test("erase removes only the person's onboarding rows", async () => {
    await onboardingEvent("erase-start", "p:dev:erase-me", "key", "started", "en", START);
    await onboardingEvent("erase-save", "p:dev:erase-me", "key", "saved", "en", START + MINUTE);
    await onboardingEvent("other-start", "p:dev:other", "key", "started", "en", START);

    await erasePersonLedger(env.LEDGER, "p:dev:erase-me" as AgentKey);

    expect((await env.LEDGER.prepare("SELECT agent_key FROM onboarding_event ORDER BY agent_key").all()).results).toEqual([{ agent_key: "p:dev:other" }]);
  });
});
