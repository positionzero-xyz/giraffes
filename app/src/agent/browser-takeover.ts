import { TAKEOVER_ID, TAKEOVER_MS } from "../../../box/src/takeover-wire.ts";
import type { AgentKey } from "../domain";
import { newForgetCode } from "./forget";

export const BROWSER_PATH = /^\/browser\/([0-9a-f]{64})$/;
export const BROWSER_COOKIE = "giraffe_browser";
export const BROWSER_HEADERS = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

export const browserSecret = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

type State =
  | { readonly kind: "invited"; readonly token: string }
  | { readonly kind: "bound"; readonly viewer: string; readonly code: string }
  | { readonly kind: "approved"; readonly viewer: string }
  | { readonly kind: "closed" };

export type BrowserCommand = { readonly kind: "stop" } | { readonly kind: "approve"; readonly code: string };

export function browserCommand(text: string): BrowserCommand | null {
  const words = /^\/browser\s+(stop|[A-Z2-9]{6})$/i.exec(text.trim());
  if (!words) return null;
  return words[1].toLowerCase() === "stop" ? { kind: "stop" } : { kind: "approve", code: words[1].toUpperCase() };
}

export class BrowserTakeover {
  readonly #owner: AgentKey;
  readonly #expires: number;
  #state: State;
  #opened = false;

  constructor(owner: AgentKey, token: string, now: number) {
    this.#owner = owner;
    this.#expires = now + TAKEOVER_MS;
    this.#state = { kind: "invited", token };
  }

  get opened(): boolean { return this.#opened; }

  live(now: number): boolean {
    if (now >= this.#expires) this.close();
    return this.#state.kind !== "closed";
  }

  open(token: unknown, now: number): { readonly viewer: string; readonly code: string; readonly seconds: number } | null {
    if (!this.live(now) || this.#state.kind !== "invited" || this.#state.token !== token) return null;
    const viewer = browserSecret();
    const code = newForgetCode().slice(1);
    this.#state = { kind: "bound", viewer, code };
    this.#opened = true;
    return { viewer, code, seconds: Math.ceil((this.#expires - now) / 1000) };
  }

  approve(owner: AgentKey, code: string, now: number): boolean {
    if (!this.live(now) || this.#owner !== owner || this.#state.kind !== "bound" || this.#state.code !== code) return false;
    this.#state = { kind: "approved", viewer: this.#state.viewer };
    return true;
  }

  viewer(viewer: string | null, now: number): { readonly kind: "waiting"; readonly code: string } | { readonly kind: "approved" | "missing" } {
    if (!this.live(now) || (this.#state.kind !== "bound" && this.#state.kind !== "approved") || this.#state.viewer !== viewer) return { kind: "missing" };
    return this.#state.kind === "bound" ? { kind: "waiting", code: this.#state.code } : { kind: "approved" };
  }

  close(): void { this.#state = { kind: "closed" }; }
}

export function browserViewer(cookie: string): string | null {
  const value = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(BROWSER_COOKIE + "="))?.slice(BROWSER_COOKIE.length + 1);
  return value && TAKEOVER_ID.test(value) ? value : null;
}

export function browserOrigin(publicUrl: string | null, devMode: boolean): string | null {
  const url = publicUrl !== null ? URL.parse(publicUrl) : null;
  if (!url) return null;
  return url.protocol === "https:" || (devMode && url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    ? url.origin : null;
}
