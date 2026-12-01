import { env, runInDurableObject, SELF } from "cloudflare:test";
import { expect, test } from "vitest";
import type { EpochMs } from "../src/domain";
import { chat, devChat, fakeBox, schedule, scripted, send, turn, type DevChat } from "./testkit";

const AT = "2099-11-04T10:00";
const NEW_EN = "OK, I've started a fresh conversation. Your saved notes, reminders and settings are unchanged.";
const NEW_TH = "เริ่มบทสนทนาใหม่แล้วค่ะ โน้ต การเตือน และการตั้งค่าที่บันทึกไว้ยังเหมือนเดิม";
const COMPACT_EN = "OK, I've folded this conversation into memory.";
const COMPACTED_TH = "รวมบทสนทนานี้เข้าความจำแล้วค่ะ";
const COMPACT_EMPTY_EN = "There's nothing to fold into memory yet.";
const COMPACT_EMPTY_TH = "ยังไม่มีบทสนทนาให้รวมเข้าความจำค่ะ";

async function exportJson(c: DevChat): Promise<any> {
  await c.say("/export");
  const [reply] = await c.received();
  const link = reply?.split("\n").find((line) => line.startsWith("https://"));
  if (!link) throw new Error(`no export link in ${JSON.stringify(reply)}`);
  const response = await SELF.fetch(new URL(link));
  expect(response.status).toBe(200);
  return response.json();
}

test("/new starts a fresh conversation while memory, reminders, settings and exportable history stay", async () => {
  const first = "Remember tea and set a reminder.";
  const model = scripted([
    turn({
      actions: [
        send("Saved."),
        { type: "remember", note: "Likes tea without sugar." },
        schedule("tea-reminder", "2099-11-05T09:00", "Tea with Mum"),
        { type: "set_locale", timeZone: "Asia/Bangkok", language: "en" },
      ],
    }),
    chat("Fresh answer."),
  ]);
  const c = await devChat("fresh-new", { model, at: AT });
  await c.say(first);
  expect(await c.received()).toEqual(["Saved."]);

  await c.say("/new");
  expect(await c.received()).toEqual([NEW_EN]);
  const saved = await c.snapshot();
  expect(saved.memoryNotes).toContain("Likes tea without sugar.");
  expect(saved.pendingWakeups.map((w) => w.key)).toContain("tea-reminder");
  expect(saved.agent).toMatchObject({ tz: "Asia/Bangkok", language: "en" });

  await c.say("hello after the break");
  expect(await c.received()).toEqual(["Fresh answer."]);
  const prompt = model.calls.filter((call) => call.purpose === "turn").at(-1)?.user ?? "";
  expect(prompt).not.toContain(first);
  expect(prompt).not.toContain("Saved.");
  expect(prompt).not.toContain("/new");
  expect(prompt).toContain("Likes tea without sugar.");
  expect(prompt).toContain("tea-reminder");

  const data = await exportJson(c);
  expect(data.chat).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: "person", text: first }),
    expect.objectContaining({ role: "agent", text: "Saved." }),
  ]));
  model.assertDone();
});

test("/new gives a box person a new box session", async () => {
  const box = fakeBox({ signedIn: true });
  const c = await devChat("fresh-box", { model: scripted([]), at: AT, box: box.deps });
  await c.say("/claude");
  await c.received();
  box.replies.push({ kind: "reply", step: chat("First box answer.") });
  await c.say("box hello before the break");
  expect(await c.received()).toEqual(["First box answer."]);
  expect(box.sessions.size).toBe(1);

  box.replies.push({ kind: "reply", step: chat("Second box answer.") });
  await c.say("/new");
  expect(await c.received()).toEqual([NEW_EN]);
  await c.say("box hello after the break");
  expect(await c.received()).toEqual(["Second box answer."]);

  const last = box.parses.at(-1)?.agent;
  expect(last?.session).toBeNull();
  expect(last?.resumed).toBe(false);
  expect(box.parses.at(-1)?.user ?? "").not.toContain("box hello before the break");
  expect(box.sessions.size).toBe(2);
});

test("/compact folds the chat so far into memory", async () => {
  const seed = "fold this seed";
  const model = scripted([chat("First answer."), chat("After compact.")], {
    compaction: [{ kind: "output", value: { summary: "Folded summary." } }],
  });
  const c = await devChat("fresh-compact", { model, at: AT });
  await c.say(seed);
  expect(await c.received()).toEqual(["First answer."]);

  await c.say("/compact");
  expect(await c.received()).toEqual([COMPACT_EN]);
  const compactions = model.calls.filter((call) => call.purpose === "compaction");
  expect(compactions.length).toBeGreaterThan(0);
  expect(compactions[0].user).toContain(`Person: ${seed}`);
  expect(compactions[0].user).toContain("Assistant: First answer.");

  await c.say("after compact");
  expect(await c.received()).toEqual(["After compact."]);
  const prompt = model.calls.filter((call) => call.purpose === "turn").at(-1)?.user ?? "";
  expect(prompt).toContain("Folded summary.");
  expect(prompt).not.toContain(`Person: ${seed}`);
  model.assertDone();
});

test("/compact folds the whole visible chat, beyond one automatic page", async () => {
  const model = scripted([], { compaction: [{ kind: "output", value: { summary: "Folded summary." } }] });
  const c = await devChat("fresh-compact-long", { model, at: AT });
  await runInDurableObject(env.AGENT.get(env.AGENT.idFromName(c.agent)), (_agent, state) => {
    for (let i = 1; i <= 40; i++) {
      state.storage.sql.exec("INSERT INTO turn (role, text, at, event_key) VALUES ('person', ?, ?, ?)", `seed ${i}`, Date.parse(`${AT}Z`), `seed-${i}`);
    }
  });

  await c.say("/compact");
  expect(await c.received()).toEqual([COMPACT_EN]);
  const compactions = model.calls.filter((call) => call.purpose === "compaction");
  expect(compactions).toHaveLength(1);
  expect(compactions[0].user).toContain("Person: seed 1");
  expect(compactions[0].user).toContain("Person: seed 40");
  model.assertDone();
});

test("/compact says the real backoff wait in English", async () => {
  const model = scripted([chat("First answer.")], {
    compaction: [
      { kind: "fail", failure: "in_doubt" },
      { kind: "fail", failure: "in_doubt" },
    ],
  });
  const c = await devChat("fresh-compact-backoff-en", { model, at: AT });
  await c.say("hello");
  expect(await c.received()).toEqual(["First answer."]);

  await c.say("/compact");
  expect(await c.received()).toEqual(["I couldn't fold this conversation just now. Please try /compact again in 5 minutes."]);
  const firstFailureAt = c.clock.now();
  await c.say("/compact");
  expect(await c.received()).toEqual(["I couldn't fold this conversation just now. Please try /compact again in 5 minutes."]);

  c.clock.set((firstFailureAt + 4 * 60_000 + 30_000) as EpochMs);
  await c.say("/compact");
  expect(await c.received()).toEqual(["I couldn't fold this conversation just now. Please try /compact again in 1 minute."]);

  c.clock.set((firstFailureAt + 5 * 60_000 + 1_000) as EpochMs);
  await c.say("/compact");
  expect(await c.received()).toEqual(["I couldn't fold this conversation just now. Please try /compact again in 10 minutes."]);
  await c.say("/compact");
  expect(await c.received()).toEqual(["I couldn't fold this conversation just now. Please try /compact again in 10 minutes."]);
  model.assertDone();
});

test("/compact says the real backoff wait in Thai", async () => {
  const model = scripted(
    [turn({ actions: [{ type: "set_locale", timeZone: "Asia/Bangkok", language: "th" }, send("รับทราบค่ะ")] })],
    { compaction: [{ kind: "fail", failure: "in_doubt" }] },
  );
  const c = await devChat("fresh-compact-backoff-th", { model, at: AT });
  await c.say("speak Thai");
  expect(await c.received()).toEqual(["รับทราบค่ะ"]);

  await c.say("/compact");
  expect(await c.received()).toEqual(["ตอนนี้รวมบทสนทนาเข้าความจำไม่ได้ ลองพิมพ์ /compact อีกครั้งในอีก 5 นาทีนะคะ"]);
  model.assertDone();
});

test("/compact with no history says there is nothing to fold", async () => {
  const c = await devChat("fresh-compact-empty", { model: null, at: AT });
  await c.say("/compact");
  expect(await c.received()).toEqual([COMPACT_EMPTY_EN]);
});

test("/new and /compact answer in Thai for a Thai speaker, with nothing to fold after /new", async () => {
  const model = scripted(
    [turn({ actions: [{ type: "set_locale", timeZone: "Asia/Bangkok", language: "th" }, send("รับทราบค่ะ")] })],
    { compaction: [{ kind: "output", value: { summary: "สรุปบทสนทนา" } }] },
  );
  const c = await devChat("fresh-thai", { model, at: AT });
  await c.say("speak Thai");
  expect(await c.received()).toEqual(["รับทราบค่ะ"]);

  await c.say("/compact");
  expect(await c.received()).toEqual([COMPACTED_TH]);
  await c.say("/new");
  expect(await c.received()).toEqual([NEW_TH]);
  await c.say("/compact");
  expect(await c.received()).toEqual([COMPACT_EMPTY_TH]);
  expect(model.calls.filter((call) => call.purpose === "compaction")).toHaveLength(1);
  model.assertDone();
});
