import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { devChat, fakeBox, scripted, send, turn, type DevChat } from "./testkit";

const AT = "2099-11-04T10:00";
const sql = (c: DevChat, query: string, ...params: (number | string)[]) =>
  runInDurableObject(env.AGENT.get(env.AGENT.idFromName(c.agent)), (_agent, state) => state.storage.sql.exec(query, ...params).toArray());

// Memory saved by a later release with larger caps: a 4,000-character Thai summary and 40 notes of 300 Thai characters.
test("a box session keeps replying when stored memory is larger than this release saves", async () => {
  const box = fakeBox({ signedIn: true });
  const c = await devChat("memory-fit-box", { model: scripted([]), at: AT, box: box.deps });
  await c.say("/claude");
  await c.received();
  box.replies.push({ kind: "reply", step: turn({ actions: [send("Warm-up.")] }) });
  await c.say("Warm up the session.");
  expect(await c.received()).toContain("Warm-up.");

  const summary = "ก".repeat(4_000);
  await sql(c, "UPDATE memory SET summary = ?", summary);
  for (let i = 0; i < 40; i++) {
    await sql(c, "INSERT INTO memory_note (text, created_at, event_key) VALUES (?, 0, 'test')", String(i).padStart(3, "0") + "ข".repeat(297));
  }

  const replies: string[] = [];
  for (let i = 1; i <= 3; i++) {
    box.replies.push({ kind: "reply", step: turn({ actions: [send(`R${i}.`)] }) });
    await c.say(`Message ${i}.`);
    replies.push(...(await c.received()));
  }

  expect(replies).toEqual(["R1.", "R2.", "R3."]);
  const [memory] = await sql(c, "SELECT summary, (SELECT COUNT(*) FROM memory_note) AS notes FROM memory");
  expect(memory).toMatchObject({ summary, notes: 40 });
});
