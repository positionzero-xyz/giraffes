import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { MIGRATIONS, migrate } from "../src/agent/schema";
import { type EpochMs } from "../src/domain";
import { admitReminder, nextOccurrence } from "../src/policy/schedule";
import { DEFAULT_TIME_ZONE, parseTimeZone } from "../src/policy/time";
import { chat, devChat, local, quiet, schedule, scripted, send, turn, wall } from "./testkit";

const unix = (iso: string) => Date.parse(iso) as EpochMs;

test.each([
  ["2028-01-31T09:00", "2028-01-31T02:00Z", "2028-02-29T02:00Z"],
  ["2027-01-31T09:00", "2027-01-31T02:00Z", "2027-02-28T02:00Z"],
  ["2027-01-31T09:00", "2027-03-31T02:00Z", "2027-04-30T02:00Z"],
  ["2027-01-31T09:00", "2027-04-30T02:00Z", "2027-05-31T02:00Z"],
  ["2027-01-29T09:00", "2027-01-29T02:00Z", "2027-02-28T02:00Z"],
  ["2028-01-30T09:00", "2028-01-30T02:00Z", "2028-02-29T02:00Z"],
])("monthly from %s after %s next fires at %s", (anchor, after, next) => {
  const tz = DEFAULT_TIME_ZONE;
  const result = admitReminder({ key: "bill", at: anchor, note: "Pay the bill", origin: "person", repeat: "monthly" },
    { now: unix(`${anchor.slice(0, 4)}-01-01T00:00Z`), tz, pending: new Map() });
  if (!result.ok || result.wakeup.repeat === null) throw new Error("monthly reminder was rejected");
  expect(nextOccurrence(result.wakeup.repeat, unix(after), tz)).toBe(unix(next));
});

test.each([
  [2, "2027-10-30T09:00", "2027-10-30T13:00Z", "2027-11-01T13:00Z"],
  [2, "2027-10-30T09:00", "2027-11-06T19:00Z", "2027-11-07T14:00Z"],
  [7, "2027-10-28T09:00", "2027-10-28T13:00Z", "2027-11-04T13:00Z"],
  [7, "2027-10-28T09:00", "2027-11-04T13:00Z", "2027-11-11T14:00Z"],
  [7, "2027-03-07T02:30", "2027-03-07T07:30Z", "2027-03-14T07:00Z"],
])("every %i days from %s after %s next fires at %s", (repeat, anchor, after, next) => {
  const tz = parseTimeZone("America/New_York")!;
  const result = admitReminder({ key: "plants", at: anchor, note: "Water the plants", origin: "person", repeat },
    { now: unix("2027-02-28T00:00Z"), tz, pending: new Map() });
  if (!result.ok || result.wakeup.repeat === null) throw new Error("interval reminder was rejected");
  expect(nextOccurrence(result.wakeup.repeat, unix(after), tz)).toBe(unix(next));
});

test("the turn accepts both repeats, lists them and keeps the date through a fire", async () => {
  const model = scripted([
    turn({ actions: [
      { ...schedule("bill", "2099-02-31T09:00", "Pay the electricity bill"), repeat: "monthly" },
      { ...schedule("plants", "2099-02-28T09:05", "Water the plants"), repeat: 2 },
      { type: "set_checkin", time: null },
      send("Set both reminders."),
    ] }),
    turn({ actions: [quiet()] }),
    chat("Pay the electricity bill."),
    chat("Water the plants."),
  ]);
  const c = await devChat("new-repeats", { model, at: "2099-02-28T08:00" });
  await c.say("เตือนจ่ายค่าไฟวันที่ 31 ทุกเดือนตอนเก้าโมง และเตือนรดน้ำต้นไม้วันเว้นวันตอนเก้าโมงห้านาที");
  expect(await c.received()).toEqual(["Set both reminders."]);
  const pending = async () => (await c.snapshot()).pendingWakeups.map((w) => [w.key, wall(w.dueAt)]);
  expect(await pending()).toEqual([["bill", "2099-02-28T09:00"], ["plants", "2099-02-28T09:05"]]);

  await c.say("List my reminders");
  expect(model.calls[1].user).toMatch(/- bill .* repeats monthly on the 31st/);
  expect(model.calls[1].user).toMatch(/- plants .* repeats every 2 days/);

  await c.advanceTo("2099-02-28T09:05");
  expect(await c.received()).toEqual(["Pay the electricity bill.", "Water the plants."]);
  expect(model.calls[2].user).toContain("It repeats monthly on the 31st at 09:00");
  expect(model.calls[3].user).toContain("It repeats every 2 days at 09:05");
  expect(await pending()).toEqual([["plants", "2099-03-02T09:05"], ["bill", "2099-03-31T09:00"]]);
  await c.say("/memory");
  const memory = (await c.received()).join("\n");
  expect(memory).toContain("Repeat: monthly on the 31st");
  expect(memory).toContain("Repeat: every 2 days");
  model.assertDone();
});

test.each([1, 31, 2.5])("the turn refuses an interval of %s days with a clear reply", async (repeat) => {
  const model = scripted([turn({ actions: [{ ...schedule("plants", "2099-11-04T09:00", "Water the plants"), repeat }] })]);
  const c = await devChat(`bad-repeat-${String(repeat).replace(".", "-")}`, { model, at: "2099-11-04T08:00" });
  await c.say("Remind me to water the plants");
  expect(await c.received()).toEqual(["(For a reminder that repeats every few days, choose a whole number from 2 to 30.)"]);
  expect((await c.snapshot()).pendingWakeups.some((w) => w.kind === "reminder")).toBe(false);
  expect(c.logs("rejection")).toMatchObject([{ reason: "bad_repeat" }]);
  model.assertDone();
});

test("the repeat migration preserves existing IDs and a weekly reminder still fires after a retry", async () => {
  const model = scripted([turn({ actions: [{ type: "set_checkin", time: null }, quiet()] }), chat("Take out the bins.")]);
  const c = await devChat("migrate-repeats", { model, at: "2099-11-04T07:00" });
  await c.say("Turn off daily check-ins");
  const stub = env.AGENT.get(env.AGENT.idFromName(c.agent));
  const due = local("2099-11-04T08:00");
  await runInDurableObject(stub, (_, { storage }) => {
    const { sql } = storage;
    const oldSchema = MIGRATIONS[0].match(/CREATE TABLE wakeup \([\s\S]*?CREATE INDEX wakeup_due [^;]*;/)?.[0];
    if (oldSchema === undefined) throw new Error("missing legacy wake-up schema");
    const oldColumns = MIGRATIONS.flatMap((m) => m.match(/ALTER TABLE wakeup ADD COLUMN [^;]+;/g) ?? []);
    const oldVersion = MIGRATIONS.findIndex((m) => m.includes("WHERE event_key GLOB 'watch:*' AND intent = 'unasked'")) + 1;
    const triggers = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE tbl_name = 'wakeup' AND type = 'trigger'").toArray();
    sql.exec("DROP TABLE wakeup");
    sql.exec(`${oldSchema}\n${oldColumns.join("\n")}\n${triggers.map((r) => `${r.sql};`).join("\n")}`);
    sql.exec("UPDATE meta SET v = ? WHERE k = 'schema_version'", String(oldVersion));
    sql.exec(`INSERT INTO wakeup (id, key, kind, origin, note, due_at, created_at, created_by, repeat, repeat_anchor)
      VALUES (41, 'bins', 'reminder', 'person', 'Take out the bins', ?, 0, 'dev:before', 'weekly', '2099-11-04T08:00'),
             (52, 'removed', 'reminder', 'person', 'Deleted reminder', ?, 0, 'dev:before', NULL, NULL)`, due, due);
    sql.exec("DELETE FROM wakeup WHERE id = 52");
    const insertMonthly = () => sql.exec(`INSERT INTO wakeup (key, kind, origin, note, due_at, created_at, created_by, repeat, repeat_anchor)
      VALUES ('bill', 'reminder', 'person', 'Pay the bill', ?, 0, 'dev:after', 'monthly', '2099-11-30T08:00') RETURNING id`,
    local("2099-11-30T08:00")).one();
    expect(insertMonthly).toThrow("CHECK constraint failed");
    const savedRevision = () => sql.exec("SELECT revision FROM saved_items").one().revision;
    const revision = savedRevision();

    sql.exec(`CREATE TRIGGER fail_repeat_migration BEFORE UPDATE ON meta
      WHEN NEW.k = 'schema_version' BEGIN SELECT RAISE(ABORT, 'checkpoint write failed'); END`);
    expect(() => migrate(storage)).toThrow("checkpoint write failed");
    expect(insertMonthly).toThrow("CHECK constraint failed");
    expect(sql.exec("SELECT id, repeat FROM wakeup").toArray()).toEqual([{ id: 41, repeat: "weekly" }]);
    expect(savedRevision()).toBe(revision);
    sql.exec("DROP TRIGGER fail_repeat_migration");

    migrate(storage);
    migrate(storage);
    expect(savedRevision()).toBe(revision);
    expect(insertMonthly()).toEqual({ id: 53 });
    expect(savedRevision()).toBe(Number(revision) + 1);
  });

  await c.advanceTo("2099-11-04T08:00");
  expect(await c.received()).toEqual(["Take out the bins."]);
  const next = (await c.snapshot()).pendingWakeups.find((w) => w.key === "bins");
  expect(next).toMatchObject({ dueAt: local("2099-11-11T08:00"), repeat: { every: "weekly", anchor: "2099-11-04T08:00" } });
  expect(c.logs("turn").some(({ id }) => id.endsWith("|wake:41"))).toBe(true);
  model.assertDone();
});
