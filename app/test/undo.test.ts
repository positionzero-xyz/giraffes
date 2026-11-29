import { describe, expect, test } from "vitest";
import type { EpochMs } from "../src/domain";
import { cancel, chat, devChat, schedule, scripted, send, turn } from "./testkit";

const remember = (note: string) => ({ type: "remember", note });
const plusMs = (t: EpochMs, ms: number): EpochMs => (t + ms) as EpochMs;

describe("/undo", () => {
  test("cancels a reminder and removes a memory note from the last turn without calling the model", async () => {
    const model = scripted([
      turn({ actions: [schedule("tea", "2099-11-05T09:00", "Drink tea"), remember("Likes tea"), send("Done.")] }),
    ]);
    const c = await devChat("undo-en", { model, at: "2099-11-04T10:00" });
    await c.say("remember that I like tea and remind me tomorrow at 9");
    expect(await c.received()).toEqual(["Done."]);
    expect((await c.snapshot()).pendingWakeups.filter((w) => w.kind === "reminder").map((w) => w.key)).toEqual(["tea"]);
    expect((await c.snapshot()).memoryNotes).toEqual(["Likes tea"]);

    await c.say("/undo");

    expect(await c.received()).toEqual(["Undone: cancelled 1 reminder; removed 1 memory note."]);
    expect((await c.snapshot()).pendingWakeups.filter((w) => w.kind === "reminder")).toEqual([]);
    expect((await c.snapshot()).memoryNotes).toEqual([]);
    expect(model.calls).toHaveLength(1);
    model.assertDone();
  });

  test("plain-language undo works in English and Thai", async () => {
    const englishModel = scripted([
      turn({ actions: [schedule("tea", "2099-11-05T09:00", "Drink tea"), remember("Likes tea"), send("Done.")] }),
    ]);
    const english = await devChat("undo-plain-en", { model: englishModel, at: "2099-11-04T10:00" });
    await english.say("remember tea");
    await english.received();
    await english.say("undo that");
    expect(await english.received()).toEqual(["Undone: cancelled 1 reminder; removed 1 memory note."]);
    expect((await english.snapshot()).pendingWakeups.filter((w) => w.kind === "reminder")).toEqual([]);
    expect((await english.snapshot()).memoryNotes).toEqual([]);
    englishModel.assertDone();

    const thaiModel = scripted([
      turn({ actions: [schedule("tea", "2099-11-05T09:00", "Drink tea"), remember("Likes tea"), send("Done.")] }),
    ]);
    const thai = await devChat("undo-plain-th", { model: thaiModel, at: "2099-11-04T10:00", channel: "line" });
    await thai.consent();
    await thai.say("remember tea");
    await thai.received();
    await thai.say("ยกเลิกเมื่อกี้");
    expect(await thai.received()).toEqual(["ยกเลิกแล้วค่ะ: ยกเลิก 1 เตือน; ลบ 1 โน้ตความจำ"]);
    expect((await thai.snapshot()).pendingWakeups.filter((w) => w.kind === "reminder")).toEqual([]);
    expect((await thai.snapshot()).memoryNotes).toEqual([]);
    thaiModel.assertDone();
  });

  test("a second undo says there is nothing to undo", async () => {
    const model = scripted([
      turn({ actions: [schedule("tea", "2099-11-05T09:00", "Drink tea"), send("Done.")] }),
    ]);
    const c = await devChat("undo-twice", { model, at: "2099-11-04T10:00" });
    await c.say("remind me about tea");
    await c.received();
    await c.say("/undo");
    expect(await c.received()).toEqual(["Undone: cancelled 1 reminder."]);

    await c.say("/undo");

    expect(await c.received()).toEqual(["There's nothing to undo."]);
    expect(model.calls).toHaveLength(1);
    model.assertDone();
  });

  test("leaves an earlier turn's reminder and note alone when the last turn changed nothing", async () => {
    const model = scripted([
      turn({ actions: [schedule("tea", "2099-11-05T09:00", "Drink tea"), remember("Likes tea"), send("Done.")] }),
      turn({ actions: [send("I'm well, thanks.")] }),
    ]);
    const c = await devChat("undo-plain-last", { model, at: "2099-11-04T10:00" });
    await c.say("remember that I like tea and remind me tomorrow at 9");
    await c.received();
    await c.say("How are you today?");
    expect(await c.received()).toEqual(["I'm well, thanks."]);

    await c.say("undo");

    expect(await c.received()).toEqual(["There's nothing to undo."]);
    expect((await c.snapshot()).pendingWakeups.filter((w) => w.kind === "reminder").map((w) => w.key)).toEqual(["tea"]);
    expect((await c.snapshot()).memoryNotes).toEqual(["Likes tea"]);
    model.assertDone();
  });

  test("restores a future reminder the last turn cancelled", async () => {
    const model = scripted([
      turn({ actions: [schedule("dentist", "2099-11-05T09:00", "Dentist"), send("Set.")] }),
      turn({ actions: [cancel("dentist"), send("Cancelled.")] }),
    ]);
    const c = await devChat("undo-restore", { model, at: "2099-11-04T10:00" });
    await c.say("remind me about the dentist tomorrow at 9");
    await c.received();
    await c.say("cancel the dentist reminder");
    expect(await c.received()).toEqual(["Cancelled."]);
    expect((await c.snapshot()).pendingWakeups.filter((w) => w.kind === "reminder")).toEqual([]);

    await c.say("/undo");

    expect(await c.received()).toEqual(["Undone: restored 1 reminder."]);
    expect((await c.snapshot()).pendingWakeups.filter((w) => w.kind === "reminder").map((w) => [w.key, w.note])).toEqual([["dentist", "Dentist"]]);
    expect(model.calls).toHaveLength(2);
    model.assertDone();
  });
});

describe("/retry", () => {
  test("re-runs the last person message through the model backend", async () => {
    const model = scripted([chat("First answer."), chat("Second answer.")]);
    const c = await devChat("retry-rerun", { model, at: "2099-11-04T10:00" });
    await c.say("hello");
    expect(await c.received()).toEqual(["First answer."]);

    await c.say("/retry");
    c.clock.set(plusMs(c.clock.now(), 2_000));
    await c.settle();

    expect(await c.received()).toEqual(["Second answer."]);
    expect(model.calls).toHaveLength(2);
    expect(model.calls[1].user).toContain("Person: hello");
    model.assertDone();
  });

  test("says cleanly when there is no recent message to retry", async () => {
    const model = scripted([]);
    const c = await devChat("retry-none", { model, at: "2099-11-04T10:00" });

    await c.say("/retry");

    expect(await c.received()).toEqual(["There's no recent message to retry."]);
    expect(model.calls).toHaveLength(0);
  });

  test("undoes the retried turn before running it again", async () => {
    const model = scripted([
      turn({ actions: [schedule("tea", "2099-11-05T09:00", "Drink tea"), send("Set.")] }),
      chat("Trying again."),
    ]);
    const c = await devChat("retry-undoes", { model, at: "2099-11-04T10:00" });
    await c.say("remind me about tea");
    expect(await c.received()).toEqual(["Set."]);
    expect((await c.snapshot()).pendingWakeups.filter((w) => w.kind === "reminder").map((w) => w.key)).toEqual(["tea"]);

    await c.say("/retry");
    c.clock.set(plusMs(c.clock.now(), 2_000));
    await c.settle();

    expect(await c.received()).toEqual(["Trying again."]);
    expect((await c.snapshot()).pendingWakeups.filter((w) => w.kind === "reminder")).toEqual([]);
    expect(model.calls).toHaveLength(2);
    model.assertDone();
  });
});
