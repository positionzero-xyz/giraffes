export const TAKEOVER_MS = 10 * 60_000;
export const TAKEOVER_ID = /^[a-f0-9]{32}$/;
export const TAKEOVER_JPEG_MAX = 600_000;

export const isRecord = (input: unknown): input is Record<string, unknown> =>
  typeof input === "object" && input !== null && !Array.isArray(input);

type Point = { readonly x: number; readonly y: number };
export type TakeoverOperation =
  | { readonly kind: "frame" | "end" }
  | ({ readonly kind: "tap" } & Point)
  | ({ readonly kind: "scroll"; readonly dx: number; readonly dy: number } & Point)
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "key"; readonly key: "Backspace" | "Enter" | "Tab" };

const fraction = (n: unknown): n is number => typeof n === "number" && n >= 0 && n < 1;
const delta = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1200;

export function takeoverOperation(value: unknown): TakeoverOperation | null {
  if (!isRecord(value)) return null;
  const { kind, x, y, dx, dy, text, key } = value;
  switch (kind) {
    case "frame":
    case "end":
      return { kind };
    case "tap":
      return fraction(x) && fraction(y) ? { kind, x, y } : null;
    case "scroll":
      return fraction(x) && fraction(y) && delta(dx) && delta(dy) ? { kind, x, y, dx, dy } : null;
    case "text":
      return typeof text === "string" && text.length > 0 && text.length <= 500 && !/[\x00-\x1f\x7f]/.test(text) ? { kind, text } : null;
    case "key":
      return key === "Backspace" || key === "Enter" || key === "Tab" ? { kind, key } : null;
    default:
      return null;
  }
}
