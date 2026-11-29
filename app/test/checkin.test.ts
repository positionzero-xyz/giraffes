import { describe, expect, test } from "vitest";
import { CHECKIN_KEY, type LocalDateTime, type TimeZone } from "../src/domain";
import { NOTICES } from "../src/notices";
import { fromLocal, parseTimeZone, toLocal } from "../src/policy/time";
import { chat, devChat, local, quiet, scripted, send, turn } from "./testkit";

const setCheckin = (time: string | null) => ({ type: "set_checkin", time });
const setLocale = (timeZone: string, language: string) => ({ type: "set_locale", timeZone, language });
const checkinDays = (c: Awaited<ReturnType<typeof devChat>>) => c.logs("turn").filter((l) => l.eventKind === "checkin").map((l) => l.id.split("|")[1]);

async function pendingCheckin(c: Awaited<ReturnType<typeof devChat>>) {
  return (await c.snapshot()).pendingWakeups.find((w) => w.kind === "checkin");
}

describe("daily check-in control", () => {
  test("moving the check-in to 07:00 moves every later check-in to 07:00 and delivers at 07:00", async () => {
    const model = scripted([
      turn({ actions: [setCheckin("07:00"), send("I'll check in at 7.")] }),
      turn({ actions: [send("Good morning!")] }),
      turn({ actions: [quiet()] }),
    ]);
    const c = await devChat("checkin-move", { model, at: "2099-11-04T10:00" });

    await c.say("check in at 7 instead");
    expect(await c.received()).toEqual(["I'll check in at 7."]);

    expect((await pendingCheckin(c))?.dueAt).toBe(local("2099-11-05T07:00"));
    await c.advanceTo("2099-11-05T07:00");
    expect(await c.received()).toEqual(["Good morning!"]);
    expect((await pendingCheckin(c))?.dueAt).toBe(local("2099-11-06T07:00"));

    await c.advanceTo("2099-11-06T07:00");

    expect(checkinDays(c)).toEqual(["checkin:2099-11-05", "checkin:2099-11-06"]);
    expect((await pendingCheckin(c))?.dueAt).toBe(local("2099-11-07T07:00"));
    model.assertDone();
  });

  test("turning check-ins off keeps them off across days, messages, follows and a zone change", async () => {
    const model = scripted([
      turn({ actions: [setCheckin(null), send("I'll stop the morning check-ins.")] }),
      chat("Still here."),
      chat("Welcome back!"),
      turn({ actions: [setLocale("Europe/London", "en"), send("London time it is.")] }),
    ]);
    const c = await devChat("checkin-off", { model, at: "2099-11-04T10:00" });

    await c.say("stop the morning check-ins");
    expect(await pendingCheckin(c)).toBeUndefined();

    await c.advanceTo("2099-11-05T12:00");
    expect(checkinDays(c)).toEqual([]);

    await c.say("are you still there?");
    expect(await pendingCheckin(c)).toBeUndefined();

    await c.event({ kind: "lifecycle", change: "follow", at: c.clock.now() });
    expect(await pendingCheckin(c)).toBeUndefined();

    await c.say("I live in London now");
    expect((await c.snapshot()).agent?.tz).toBe("Europe/London");
    expect(await pendingCheckin(c)).toBeUndefined();

    await c.advanceTo("2099-11-06T12:00");
    expect(checkinDays(c)).toEqual([]);
    model.assertDone();
  });

  test("a custom 07:00 check-in stays at 07:00 when the time zone changes", async () => {
    const london = parseTimeZone("Europe/London")!;
    const bangkok = parseTimeZone("Asia/Bangkok")!;
    const atLondon = (s: string) => fromLocal(s as LocalDateTime, london);
    const model = scripted([
      turn({ actions: [setCheckin("07:00"), send("I'll check in at 7.")] }),
      turn({ actions: [setLocale("Europe/London", "en"), send("London time it is.")] }),
      turn({ actions: [quiet()] }),
    ]);
    const c = await devChat("checkin-zone", { model, at: "2099-11-04T10:00" });

    await c.say("check in at 7 instead");
    await c.say("I live in London now");

    expect(toLocal((await pendingCheckin(c))!.dueAt, london)).toBe("2099-11-04T07:00");
    await c.advanceTo(toLocal(atLondon("2099-11-04T07:00"), bangkok));

    expect(checkinDays(c)).toEqual(["checkin:2099-11-04"]);
    expect(toLocal((await pendingCheckin(c))!.dueAt, london)).toBe("2099-11-05T07:00");
    model.assertDone();
  });

  test("turning check-ins back on schedules the next one cleanly", async () => {
    const model = scripted([
      turn({ actions: [setCheckin(null), send("I'll stop them.")] }),
      turn({ actions: [setCheckin("07:00"), send("I'll check in at 7 again.")] }),
      turn({ actions: [quiet()] }),
    ]);
    const c = await devChat("checkin-back-on", { model, at: "2099-11-04T10:00" });

    await c.say("stop the morning check-ins");
    expect(await pendingCheckin(c)).toBeUndefined();

    await c.say("actually, check in at 7");
    expect((await pendingCheckin(c))?.dueAt).toBe(local("2099-11-05T07:00"));

    await c.advanceTo("2099-11-05T07:00");
    expect(checkinDays(c)).toEqual(["checkin:2099-11-05"]);
    model.assertDone();
  });

  test("an invalid check-in time is rejected without changing the saved setting", async () => {
    const model = scripted([turn({ actions: [setCheckin("25:99"), send("I could not read that time.")] })]);
    const c = await devChat("checkin-invalid", { model, at: "2099-11-04T10:00" });

    await c.say("check in at 25:99");

    expect(await c.received()).toEqual([`I could not read that time.\n${NOTICES.en.checkinBadTime}`]);
    expect(c.logs("rejection").map((l) => l.reason)).toEqual(["bad_time"]);
    expect((await pendingCheckin(c))?.dueAt).toBe(local("2099-11-05T09:00"));
    model.assertDone();
  });

  test("the invalid-time correction exists in English and Thai", () => {
    expect(NOTICES.en.checkinBadTime).toContain("check-in");
    expect(NOTICES.th.checkinBadTime).toContain("ทักทายประจำวัน");
  });

  test("the check-in key still cannot be cancelled like a reminder", async () => {
    const model = scripted([turn({ actions: [{ type: "cancel_wakeup", key: CHECKIN_KEY }, send("Done.")] })]);
    const c = await devChat("checkin-reserved", { model, at: "2099-11-04T10:00" });

    await c.say("cancel the daily check-in reminder");

    expect((await pendingCheckin(c))?.dueAt).toBe(local("2099-11-05T09:00"));
    model.assertDone();
  });
});
