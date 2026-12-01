import { expect, test } from "vitest";
import { NOTICES } from "../src/notices";

test("the Thai signed-out notice says เข้าสู่ระบบ, the same word as the /claude replies", () => {
  expect(NOTICES.th.boxSignedOut).toBe(
    "ตอนนี้ Claude ของคุณยังไม่ได้เข้าสู่ระบบค่ะ เมื่อเข้าสู่ระบบแล้ว จะตอบคำขอที่คุณส่งมาในช่วง 24 ชั่วโมงที่ผ่านมานะคะ ส่ง /claude เพื่อรับลิงก์เข้าสู่ระบบค่ะ",
  );
});

test("no fixed Thai notice uses ลงชื่อเข้าใช้ for signing in", () => {
  const fixed = Object.entries(NOTICES.th).filter((e): e is [string, string] => typeof e[1] === "string");
  expect(fixed.length).toBeGreaterThan(10);
  expect(fixed.filter(([, text]) => text.includes("ลงชื่อเข้า")).map(([key]) => key)).toEqual([]);
});

test("the Thai /stop replies end politely, like the other Thai notices", () => {
  expect(NOTICES.th.stopped).toBe("หยุดแล้วค่ะ");
  expect(NOTICES.th.nothingRunning).toBe("ไม่มีอะไรกำลังทำงานอยู่ค่ะ");
});
