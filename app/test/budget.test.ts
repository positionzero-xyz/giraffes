import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { COMPACTION, CompactionOutputSchema, compactionCommit, planCompaction } from "../src/agent/compaction";
import { productFacts } from "../src/agent/product-facts";
import { COMPACTION_SYSTEM, TURN_SYSTEM } from "../src/agent/prompt";
import { OUTPUTS, outputOf } from "../src/agent/purposes";
import { AgentStore } from "../src/agent/store";
import { TASKS } from "../src/agent/tasks";
import { memoryBlock, planTurn, renderBoxTurn, renderUser, TURN, type TurnView } from "../src/agent/turn";
import { clipBytes, eventKey, type AgentKey, type EpochMs, type TaskId, type TaskRef, type WakeupId, type WakeupKey } from "../src/domain";
import { jsonSchemaOf, looseUser, runParse, type Meter, type ModelClient, type WireResult } from "../src/model/client";
import { bytesOf, fitPrompt, renderPrompt } from "../src/model/prompt";
import { PROVIDER_IDS, PROVIDERS } from "../src/model/providers";
import { routeFor } from "../src/model/routes";
import { NOTICES } from "../src/notices";
import { SCHEDULE } from "../src/policy/schedule";
import { DEFAULT_TIME_ZONE } from "../src/policy/time";
import { billingOn, devChat, fakeBox, giveKey, local, scripted, send } from "./testkit";

const THAI = "ก";
const NOW = local("2099-11-04T10:00");
const ALIBABA = routeFor({ kind: "key", provider: "alibaba", model: "qwen3.7-flash" }, "turn");
const ALIBABA_KEY = { provider: "alibaba", key: "sk-alibaba-0123456789", mode: "loose" } as const;
const turnBudget = (route = ALIBABA) => route.promptBytes - bytesOf(TURN_SYSTEM) - bytesOf(looseUser("", jsonSchemaOf(OUTPUTS.turn)));

/** Every section a turn keeps whole at its cap in Thai, and memory at its caps. */
function fullThai(over: Partial<TurnView> = {}): TurnView {
  const pending = Array.from({ length: SCHEDULE.maxPendingReminders }, (_, i) => ({
    id: i as WakeupId,
    key: `reminder-${i}-with-a-long-key` as WakeupKey,
    kind: "reminder" as const,
    origin: "person" as const,
    note: THAI.repeat(TURN.maxReminderNoteBytes / 3),
    dueAt: NOW,
    task: null,
    bookkeeping: false,
    repeat: null,
  }));
  const openTasks = Array.from({ length: TASKS.maxOpen }, (_, i) => ({
    id: i as TaskId,
    ref: `task-${i}` as TaskRef,
    kind: "plan" as const,
    title: THAI.repeat(TASKS.maxTitleBytes / 3),
    proposal: null,
  }));
  const notes = Array.from({ length: TURN.recentNotes }, (_, i) => `${String(i).padStart(2, "0")} ${THAI.repeat(TURN.maxNoteChars - 3)}`);
  return view({ summary: THAI.repeat(COMPACTION.maxSummaryChars), notes, pending, openTasks, batch: { items: [message("")] }, ...over });
}

let n = 0;
function view(over: Partial<TurnView> = {}): TurnView {
  return {
    now: NOW,
    tz: DEFAULT_TIME_ZONE,
    language: "th",
    status: "active",
    statusAt: 0 as EpochMs,
    checkinLocal: "09:00",
    summary: "",
    notes: [],
    recent: [],
    historyLeftOut: 0,
    pending: [],
    batch: { items: [{ key: eventKey.dev(`b${++n}`), event: { kind: "message", text: "hi" }, attempts: 1, receivedAt: NOW }] },
    unaskedLeftToday: 3,
    openTasks: [],
    acceptable: null,
    tapped: [],
    admission: { state: "admitted", seat: { cohort: "staff", half: null, code: null, inviter: null }, at: 0 as EpochMs },
    ...over,
  };
}

const message = (text: string) => ({ key: eventKey.dev(`m${++n}`), event: { kind: "message", text } as const, attempts: 1, receivedAt: NOW });

/**
 * A provider on the OpenAI wire that answers turns and compactions alike, and records what each was sent.
 * `malformedFirst`: each turn first gets a Thai reply with a misnamed remember field.
 */
function answering(opts: { readonly failCompaction?: boolean; readonly malformedFirst?: boolean; readonly compactedSummary?: string } = {}) {
  const seen: { purpose: "turn" | "compaction"; user: string; bytes: number; repair: boolean }[] = [];
  let turns = 0;
  const f = async (_url: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const [system, user] = body.messages;
    const purpose = system.content === COMPACTION_SYSTEM ? "compaction" : "turn";
    const repair = body.messages.length > 2;
    seen.push({ purpose, user: user.content, bytes: bytesOf(system.content) + bytesOf(user.content), repair });
    if (purpose === "compaction" && opts.failCompaction) return Response.json({ error: "down" }, { status: 500 });
    if (purpose === "turn" && opts.malformedFirst && !repair) {
      const content = JSON.stringify({
        actions: [send(THAI.repeat(600)), { type: "remember", text: THAI.repeat(120) }],
        tasks: [], about: "",
      });
      return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 400 } });
    }
    const value = purpose === "compaction" ? { summary: opts.compactedSummary ?? `สรุป ${seen.length}` } : { actions: [send(`Reply ${turns++}.`)], tasks: [], about: "" };
    return Response.json({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 100 } });
  };
  return Object.assign(f, { seen });
}

function doTurns(agent: AgentKey): Promise<string[]> {
  return runInDurableObject(env.AGENT.get(env.AGENT.idFromName(agent)), (_a, state) =>
    state.storage.sql.exec<{ text: string }>("SELECT text FROM turn ORDER BY seq").toArray().map((r) => r.text),
  );
}

describe("caps that guard a prompt budget", () => {
  test("a Thai memory note is cut to its cap in characters, the same as English, and a reminder note to its cap in bytes", () => {
    const thai = THAI.repeat(TURN.maxNoteChars + 1);
    const commit = planTurn(
      {
        actions: [
          { type: "remember", note: thai },
          { type: "schedule_wakeup", key: "bins", at: "2099-11-04T23:00", note: thai, asked: true, task: "" },
          { type: "send", text: "ok" },
        ],
        tasks: [],
        about: "",
      },
      view(),
    );
    expect(commit.notes[0]).toBe(`${THAI.repeat(TURN.maxNoteChars - 1)}…`);
    expect(bytesOf(commit.wakeupsAdd[0].note)).toBeLessThanOrEqual(TURN.maxReminderNoteBytes);
  });

  test("a Thai note cut to its cap keeps each letter with its vowel and tone marks", () => {
    const note = `ก${"กี่".repeat(TURN.maxNoteChars)}`;
    const commit = planTurn({ actions: [{ type: "remember", note }, { type: "send", text: "ok" }], tasks: [], about: "" }, view());

    const kept = commit.notes[0].slice(0, -1);
    expect(commit.notes[0].endsWith("…")).toBe(true);
    expect(commit.notes[0].length).toBeLessThanOrEqual(TURN.maxNoteChars);
    expect(note.startsWith(kept)).toBe(true);
    expect(note[kept.length]).toBe("ก");
  });

  test("the compaction prompt leaves a margin below the Thai and English summary cap", () => {
    expect(CompactionOutputSchema.safeParse({ summary: THAI.repeat(COMPACTION.maxSummaryChars) }).success).toBe(true);
    expect(CompactionOutputSchema.safeParse({ summary: THAI.repeat(COMPACTION.maxSummaryChars + 1) }).success).toBe(false);
    expect(COMPACTION_SYSTEM).toContain("Keep it under 3,000 characters.");
    expect(JSON.stringify(jsonSchemaOf(OUTPUTS.compaction))).toContain("At most 4,000 characters.");
  });

  test("a task title is cut to its cap in bytes", () => {
    const commit = planTurn({ actions: [{ type: "send", text: "ok" }], tasks: [{ op: "open", ref: "trip", kind: "plan", title: THAI.repeat(200), plan: "" }], about: "" }, view());
    expect(bytesOf(commit.tasks.open[0].title)).toBeLessThanOrEqual(TASKS.maxTitleBytes);
  });

  test("the sections a turn keeps whole, at their caps in Thai, leave room for a message on every route", () => {
    // A budget of 0 leaves only what no route can drop: the summary cut as far as it may be, and every kept section.
    const fixed = bytesOf(fitPrompt(renderUser(fullThai()), 0));
    for (const provider of PROVIDER_IDS) {
      for (const model of Object.keys(PROVIDERS[provider].models)) {
        const route = routeFor({ kind: "key", provider, model }, "turn");
        expect(turnBudget(route) - fixed, `${provider}:${model}`).toBeGreaterThanOrEqual(1_000);
      }
    }
    const said = THAI.repeat(333);
    const fitted = fitPrompt(renderUser(fullThai({ batch: { items: [message(said)] } })), turnBudget());
    expect(bytesOf(fitted)).toBeLessThanOrEqual(turnBudget());
    expect(fitted).toContain(said);
  });

  test("the smallest loose route keeps the connected account catalog and the person's request at full memory", () => {
    const catalog = JSON.stringify(Array.from({ length: 20 }, (_, id) => ({
      id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`, label: THAI.repeat(40), kind: "calendar",
    })));
    const request = THAI.repeat(333);
    const budget = ALIBABA.promptBytes - bytesOf(TURN_SYSTEM) - bytesOf(looseUser("", jsonSchemaOf(outputOf("turn", true))));
    const prompt = fitPrompt(renderUser(fullThai({ batch: { items: [message(request)] } }), catalog), budget);
    expect(bytesOf(prompt)).toBeLessThanOrEqual(budget);
    expect(prompt).toContain(catalog);
    expect(prompt).toContain(request);
    expect(JSON.stringify(jsonSchemaOf(OUTPUTS.turn))).not.toContain("read_connection");
  });

  test("the box leaves room for a message when memory at its caps in Thai travels twice, with every kept section at its caps", () => {
    const facts = Math.max(...(["th", "en"] as const).flatMap((language) => [true, false].map((devChannel) => bytesOf(productFacts({
      language, billing: billingOn().config, privacyUrl: "https://giraffes.test/privacy", canConnectPlan: true, canConnectKey: true, devChannel,
    })))));
    const v = fullThai({ batch: { items: [message(THAI.repeat(700)), message(THAI.repeat(700)), message("")] } });
    const memory = memoryBlock(v.summary, v.notes);
    expect(memory).toContain(v.summary);
    expect(bytesOf(memory)).toBeLessThanOrEqual(TURN.boxMemoryBytes);
    const box = renderBoxTurn(v, { id: "s", seenSeq: 0, memory: "older", replyBackfill: [] }, "f".repeat(facts));
    const room = routeFor({ kind: "box", provider: "claude" }, "turn").promptBytes - bytesOf(box.append);
    expect(renderPrompt(box.turn)).toContain(`## Memory (replaces the memory you had)\n${memory.slice("## Memory\n".length)}\n\n`);
    expect(room - bytesOf(fitPrompt(box.turn, 0))).toBeGreaterThanOrEqual(1_000);
    expect(room - bytesOf(fitPrompt(box.fresh, 0))).toBeGreaterThanOrEqual(1_000);
    const fresh = renderBoxTurn(v, null, "f".repeat(facts));
    expect(renderPrompt(fresh.turn)).toBe(renderPrompt(fresh.fresh));
  });

  test.each([
    { id: 1, resumed: true, messages: [THAI.repeat(660), THAI.repeat(660), THAI.repeat(200)] },
    { id: 2, resumed: true, messages: [THAI.repeat(1_500)] },
    { id: 3, resumed: false, messages: [THAI.repeat(660), THAI.repeat(660), THAI.repeat(200)] },
    { id: 4, resumed: false, messages: [THAI.repeat(1_500)] },
  ])("the box answers with full Thai memory (resumed: $resumed, case $id)", async ({ id, resumed, messages }) => {
    const box = fakeBox({ signedIn: true });
    const c = await devChat(`U0000000000000000000000000000040${id}`, { model: scripted([]), at: "2099-11-04T10:00", channel: "line", box: box.deps, billing: billingOn().deps });
    await c.consent();
    await c.say("/claude");
    await c.received();
    const reply = (text: string) => ({ kind: "reply" as const, step: { kind: "output" as const, value: { actions: [send(text)], tasks: [], about: "" } } });
    if (resumed) {
      box.replies.push(reply("Warm-up."));
      await c.say("Warm up the session.");
      expect(await c.received()).toContain("Warm-up.");
    }

    const v = fullThai();
    await runInDurableObject(env.AGENT.get(env.AGENT.idFromName(c.agent)), (_a, state) => {
      state.storage.sql.exec("UPDATE agent SET language = 'th'");
      state.storage.sql.exec("UPDATE memory SET summary = ?", v.summary);
      for (const note of v.notes.slice(0, COMPACTION.maxNotes)) {
        state.storage.sql.exec("INSERT INTO memory_note (text, created_at, event_key) VALUES (?, 0, 'test')", note);
      }
      for (const [i, w] of v.pending.entries()) {
        state.storage.sql.exec(
          `INSERT INTO wakeup (key, kind, origin, note, due_at, status, created_at, created_by)
           VALUES (?, 'reminder', 'person', ?, ?, 'pending', 0, 'test')`,
          w.key, w.note, NOW + 3_600_000 * (i + 1),
        );
      }
      for (const t of v.openTasks) {
        state.storage.sql.exec(
          `INSERT INTO task (ref, kind, title, status, opened_at, cause_key, touched_at)
           VALUES (?, 'plan', ?, 'open', 0, 'test', 0)`,
          t.ref, t.title,
        );
      }
    });

    const before = box.parses.length;
    box.replies.push(reply("Answered."));
    for (const message of messages.slice(0, -1)) await c.post(message, { advanceClock: false });
    await c.say(messages[messages.length - 1]);

    expect(await c.received()).toEqual(["Answered."]);
    const [call] = box.parses.slice(before);
    expect(call.agent?.resumed).toBe(resumed);
    expect(call.user.includes("## Memory (replaces the memory you had)")).toBe(resumed);
    expect(c.logs("turn").at(-1)?.outcome).toBe("acted");
  });

  test.each([20, 30, 40, 49, 50])("the box includes all %i Thai notes, keeping as much of the newest as fits", (count) => {
    const summary = THAI.repeat(COMPACTION.maxSummaryChars);
    const notes = Array.from({ length: count }, (_, i) =>
      String.fromCharCode(0x0e01 + Math.floor(i / 10), 0x0e01 + (i % 10)) + THAI.repeat(TURN.maxNoteChars - 2),
    );
    const memory = memoryBlock(summary, notes);
    const [heading, shownSummary, ...shown] = memory.split("\n");
    expect(heading).toBe("## Memory");
    expect(shownSummary).toBe(summary);
    expect(shown).toHaveLength(count);
    for (const [i, note] of notes.entries()) {
      expect(shown[i]).toContain(`- ${note.slice(0, 99)}`);
    }
    if (count < 50) {
      expect(shown.at(-1)).toBe(`- ${notes.at(-1)}`);
    } else {
      expect(shown.at(-1)).toBe(`- ${clipBytes(notes[count - 1], 640)}`);
    }
  });

  test("English memory at its caps reaches the box whole", () => {
    const summary = "s".repeat(COMPACTION.maxSummaryChars);
    const notes = Array.from({ length: TURN.recentNotes }, (_, i) => `${i} ${"n".repeat(TURN.maxNoteChars - 3)}`);
    expect(memoryBlock(summary, notes)).toBe(`## Memory\n${[summary, ...notes.map((n) => `- ${n}`)].join("\n")}`);
  });

  test("the newest message is shown whole, however long, and earlier ones in its batch are cut to the batch cap in bytes", () => {
    const newest = `newest ${"x".repeat(5_000)} end`;
    const earlier = Array.from({ length: 5 }, (_, i) => message(`${i} ${THAI.repeat(1_500)}`));
    const prompt = renderPrompt(renderUser(view({ batch: { items: [...earlier, message(newest)] as never } })));
    expect(prompt).toContain(newest);
    const newSection = prompt.slice(prompt.indexOf("## New"));
    expect(bytesOf(newSection) - bytesOf(newest)).toBeLessThanOrEqual(TURN.batchBytes + 200);
  });

  test("a clipped earlier batch message is not marked as seen by the box, so it can be backfilled whole", () => {
    const clipped = `clipped fact ${"x".repeat(2_500)} end`;
    const commit = planTurn({ actions: [{ type: "send", text: "ok" } as const], tasks: [], about: "" }, view({ batch: { items: [message(clipped), message("newest")] as never } }));

    expect(commit.turns[0].text).toBe(clipped);
    expect(commit.turns[0].boxView).toBeUndefined();
    expect(commit.turns[1].boxView).toEqual({ kind: "input" });
  });
});

describe("a message too long for the route", () => {
  test("gets a code-written notice in the person's language, and no model is called", async () => {
    const provider = answering();
    const c = await devChat("U00000000000000000000000000000b01", { model: null, provider, at: "2099-11-04T10:00", channel: "line" });
    await c.consent();
    await giveKey(c.agent, ALIBABA_KEY);

    await c.say(THAI.repeat(8_000));

    expect(await c.received()).toEqual([NOTICES.th.tooLong]);
    expect(provider.seen).toEqual([]);
    expect(c.logs("turn").map((l) => l.outcome)).toEqual(["not_admitted", "too_long"]);
  });
});

describe("compaction folds only what it saw", () => {
  const turn = (seq: number, text: string) => ({ seq, role: "person" as const, text, at: NOW, transient: false });

  test("a turn is sent whole or not at all, and the fold ends at the last turn sent", () => {
    const fact = "the clinic code is 4471";
    const oldestTurns = [turn(1, "short"), turn(2, `${"x".repeat(2_100)} ${fact}`), turn(3, "y".repeat(18_000))];
    const plan = planCompaction({ summary: "", throughSeq: 0, oldestTurns, turnCount: 61, noteCount: 0, oldestNotes: [] }, 20_000)!;
    const text = renderPrompt(plan.prompt);
    expect(text).toContain(fact);
    expect(plan.foldThroughSeq).toBe(2);
    expect(bytesOf(text)).toBeLessThanOrEqual(20_000);
  });

  test("notes are folded whole, only as many as fit", () => {
    const oldestNotes = Array.from({ length: 42 }, (_, i) => ({ id: i + 1, text: `${i} ${THAI.repeat(95)}` }));
    const plan = planCompaction({ summary: THAI.repeat(1_000), throughSeq: 0, oldestTurns: [], turnCount: 0, noteCount: 42, oldestNotes }, 6_000)!;
    const text = renderPrompt(plan.prompt);
    expect(bytesOf(text)).toBeLessThanOrEqual(6_000);
    expect(plan.foldNoteIds.length).toBeGreaterThan(0);
    for (const id of plan.foldNoteIds) expect(text).toContain(oldestNotes[id - 1].text);
    expect(plan.foldNoteIds.length).toBeLessThan(42);
  });

  test("a turn larger than the whole budget is folded as a placeholder, and its row survives the commit", async () => {
    const c = await devChat("tlb", { model: null, at: "2099-11-04T10:00" });
    await c.say("hello");
    const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
    const huge = `${THAI.repeat(10_000)} the end`;

    const kept = await runInDurableObject(stub, (_a, state) => {
      const store = new AgentStore(state.storage);
      state.storage.sql.exec("DELETE FROM turn");
      state.storage.sql.exec("INSERT INTO turn (role, text, at, event_key) VALUES ('person', ?, ?, 'dev:huge')", huge, NOW);
      for (let i = 0; i < 70; i++) state.storage.sql.exec("INSERT INTO turn (role, text, at, event_key) VALUES ('person', ?, ?, ?)", `short ${i}`, NOW, `dev:s${i}`);
      const plan = planCompaction(store.compactionInput(), 20_000)!;
      const text = renderPrompt(plan.prompt);
      store.commitCompaction(compactionCommit(plan, { summary: "summary" }), NOW, store.forget().epoch);
      return { text, rows: state.storage.sql.exec<{ text: string }>("SELECT text FROM turn").toArray().map((r) => r.text) };
    });

    expect(kept.text).toMatch(/\[long message on 2099-11-04, 30\d{3} bytes, not summarized\]/);
    expect(kept.text).not.toContain("the end");
    expect(kept.rows).toContain(huge);
    expect(kept.rows).not.toContain("short 0");
  });
});

describe("compaction before a turn on the smallest route", () => {
  const say = (i: number) => `${i} ${THAI.repeat(1_200)}`;

  test.each([
    { result: "succeeds", failCompaction: false },
    { result: "fails", failCompaction: true },
  ])("forty Thai notes that fill the route trigger one compaction that $result", async ({ failCompaction }) => {
    const summary = THAI.repeat(1_333) + "a";
    const note = (i: number) => String(i).padStart(3, "0") + "ข".repeat(99);
    const provider = answering({ compactedSummary: summary, failCompaction });
    const c = await devChat(`qwen-forty-notes-${failCompaction}`, { model: null, provider, at: "2099-11-04T10:00" });
    await giveKey(c.agent, ALIBABA_KEY);
    await c.say("Recent conversation.");
    expect(await c.received()).toEqual(["Reply 0."]);
    provider.seen.length = 0;

    const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
    await runInDurableObject(stub, (_a, state) => {
      state.storage.sql.exec("UPDATE memory SET summary = ?", summary);
      for (let i = 0; i < COMPACTION.maxNotes; i++) {
        state.storage.sql.exec("INSERT INTO memory_note (text, created_at, event_key) VALUES (?, 0, 'test')", note(i));
      }
    });

    await c.say("ข้อความแรก");
    await c.say("ข้อความถัดมา");
    await c.say("ข้อความสุดท้าย");

    expect(await c.received()).toEqual(["Reply 1.", "Reply 2.", "Reply 3."]);
    expect(provider.seen.map((call) => call.purpose)).toEqual(["compaction", "turn", "turn", "turn"]);
    expect(provider.seen[0].user).toContain(note(0));
    const notes = await runInDurableObject(stub, (_a, state) =>
      state.storage.sql.exec<{ text: string }>("SELECT text FROM memory_note ORDER BY id").toArray().map((row) => row.text),
    );
    const allNotes = Array.from({ length: COMPACTION.maxNotes }, (_, i) => note(i));
    if (failCompaction) {
      expect(notes).toEqual(allNotes);
      expect(await doTurns(c.agent)).toContain("Recent conversation.");
    } else {
      expect(notes).toEqual(allNotes.slice(COMPACTION.maxNotes / 2));
      expect(provider.seen[1].user).toContain("Recent conversation.");
      expect(provider.seen[3].user).toContain("ข้อความถัดมา");
      expect(c.logs("turn").slice(-3).map((row) => row.historyTrimmed)).toEqual([false, false, false]);
    }
  });

  test("a Thai conversation that outgrows the budget is compacted first, so the turn shows its whole history and deletes nothing unseen", async () => {
    const provider = answering();
    const c = await devChat("tlc", { model: null, provider, at: "2099-11-04T10:00" });
    await giveKey(c.agent, ALIBABA_KEY);

    for (let i = 0; i < 12; i++) await c.say(say(i));

    const turns = provider.seen.filter((s) => s.purpose === "turn");
    const compactions = provider.seen.filter((s) => s.purpose === "compaction");
    expect(turns).toHaveLength(12);
    expect(compactions.length).toBeGreaterThan(0);
    for (const s of provider.seen) expect(s.bytes).toBeLessThanOrEqual(ALIBABA.promptBytes);
    for (const t of turns) expect(t.user).not.toContain("earlier line");
    expect(c.logs("turn").map((l) => l.historyTrimmed)).toEqual(Array(12).fill(false));
    const rows = await doTurns(c.agent);
    const folded = compactions.map((s) => s.user).join("\n");
    for (let i = 0; i < 12; i++) expect(folded.includes(say(i)) || rows.includes(say(i)), `message ${i}`).toBe(true);
  });

  test("while compaction fails, the turn shows the newest history that fits and the turn log says it was trimmed", async () => {
    const provider = answering({ failCompaction: true });
    const c = await devChat("tld", { model: null, provider, at: "2099-11-04T10:00" });
    await giveKey(c.agent, ALIBABA_KEY);

    for (let i = 0; i < 8; i++) await c.say(say(i));

    const last = provider.seen.filter((s) => s.purpose === "turn").at(-1)!;
    expect(last.user).toContain("earlier line");
    expect(last.user).toContain(say(7));
    expect(c.logs("turn").at(-1)?.historyTrimmed).toBe(true);
    expect(c.logs("turn")[0].historyTrimmed).toBe(false);
  });
});

describe("Thai memory at its caps on the smallest route", () => {
  const longNote = (i: number) => `${String(i).padStart(2, "0")} ${THAI.repeat(TURN.maxNoteChars - 3)}`;
  const withSummary = async (user: string, notes = 0, opts: Parameters<typeof answering>[0] = {}) => {
    const provider = answering(opts);
    const c = await devChat(user, { model: null, provider, at: "2099-11-04T10:00" });
    await giveKey(c.agent, ALIBABA_KEY);
    await runInDurableObject(env.AGENT.get(env.AGENT.idFromName(c.agent)), (_a, state) => {
      state.storage.sql.exec("UPDATE memory SET summary = ?", THAI.repeat(COMPACTION.maxSummaryChars));
      for (let i = 0; i < notes; i++) state.storage.sql.exec("INSERT INTO memory_note (text, created_at, event_key) VALUES (?, 0, 'test')", longNote(i));
    });
    return { provider, c };
  };

  test("leaves room to repair three full Thai replies with a misnamed remember field", async () => {
    const { provider, c } = await withSummary("tsr", 0, { malformedFirst: true });
    for (let i = 0; i < 3; i++) await c.say(`${i} ${THAI.repeat(700)}`);

    expect(await c.received()).toEqual(["Reply 0.", "Reply 1.", "Reply 2."]);
    expect(provider.seen.map((s) => [s.purpose, s.repair])).toEqual([0, 1, 2].flatMap(() => [["turn", false], ["turn", true]]));
    for (const s of provider.seen) expect(s.user.split("## Memory\n")[1].split("\n")[0].endsWith("…")).toBe(true);
  });

  test("long notes are cut to their first 300 bytes before the conversation is dropped, so it stays whole and no compaction runs", async () => {
    const { provider, c } = await withSummary("tsn", 20);
    for (let i = 0; i < 3; i++) await c.say(`${i} ${THAI.repeat(300)}`);

    expect(provider.seen.map((s) => s.purpose)).toEqual(["turn", "turn", "turn"]);
    expect(c.logs("turn").map((l) => l.historyTrimmed)).toEqual([false, false, false]);
    const last = provider.seen[2];
    expect(last.bytes).toBeLessThanOrEqual(ALIBABA.promptBytes);
    expect(last.user).toContain(`0 ${THAI.repeat(300)}`);
    const shown = last.user.split("\n").filter((line) => /^- \d\d /.test(line));
    expect(shown).toHaveLength(20);
    expect(shown[0].endsWith("…")).toBe(true);
    expect(bytesOf(shown[0])).toBeLessThanOrEqual(2 + TURN.noteShownBytes);
    for (const [i, line] of shown.entries()) {
      const whole = `- ${longNote(i)}`;
      expect(line === whole || (line.endsWith("…") && whole.startsWith(line.slice(0, -1))), `note ${i}`).toBe(true);
      expect(bytesOf(line)).toBeGreaterThan(TURN.noteShownBytes - 3);
    }
  });

  test("gives way to a long message: its end is cut, its first 4,000 bytes stay, and the message is answered", async () => {
    const { provider, c } = await withSummary("tsm");
    const long = THAI.repeat(1_500);
    await c.say(long);

    expect(await c.received()).toEqual(["Reply 0."]);
    const [sent] = provider.seen;
    expect(sent.bytes).toBeLessThanOrEqual(ALIBABA.promptBytes);
    expect(sent.user).toContain(long);
    const shown = sent.user.split("## Memory\n")[1].split("\n")[0];
    expect(shown.endsWith("…")).toBe(true);
    expect(bytesOf(shown)).toBeGreaterThan(TURN.summaryShownBytes);
    expect(bytesOf(shown)).toBeLessThan(bytesOf(THAI.repeat(COMPACTION.maxSummaryChars)));
  });

  test("gives way to the conversation, so no compaction runs while the conversation fits beside its first 4,000 bytes", async () => {
    const { provider, c } = await withSummary("tsc");
    for (let i = 0; i < 3; i++) await c.say(`${i} ${THAI.repeat(1_000)}`);

    expect(provider.seen.map((s) => s.purpose)).toEqual(["turn", "turn", "turn"]);
    expect(c.logs("turn").map((l) => l.historyTrimmed)).toEqual([false, false, false]);
    for (const s of provider.seen) expect(s.bytes).toBeLessThanOrEqual(ALIBABA.promptBytes);
    expect(provider.seen[2].user).toContain(`0 ${THAI.repeat(1_000)}`);
  });
});

describe("a repair counts against the budget", () => {
  test("a repair whose prompt would exceed the budget isn't sent, and the call fails as invalid output", async () => {
    const sent: string[] = [];
    const client: ModelClient = {
      async send(req): Promise<WireResult> {
        sent.push(req.user);
        return { kind: "reply", text: "x".repeat(ALIBABA.promptBytes), stop: "end", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, reportedMicro: null };
      },
    };
    const meter: Meter = { reserve: () => ({ id: "r", estimate: 1 as never }), settle: () => {} };
    const out = await runParse(client, { route: ALIBABA, mode: "loose", system: TURN_SYSTEM, user: "hi", schema: OUTPUTS.turn }, meter);
    expect(sent).toHaveLength(1);
    expect(out.last?.kind).toBe("invalid");
  });
});
