import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isRecord, TAKEOVER_JPEG_MAX, TAKEOVER_MS, type TakeoverOperation } from "./takeover-wire.ts";

export type TakeoverEnd = "handed_back" | "timed_out" | "page_closed" | "unavailable";

type Pending = { readonly resolve: (result: Buffer | boolean) => void; readonly timeout: ReturnType<typeof setTimeout> };

export class BoxTakeover {
  readonly #dir = mkdtempSync(join(tmpdir(), "giraffe-view-"));
  readonly socket = join(this.#dir, "browser.sock");
  readonly #server = createServer((socket) => this.#connect(socket));
  #browser: Socket | null = null;
  readonly #connections = new Set<Socket>();
  #pending: Pending | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #used = false;
  #closed = false;
  setWaiting: (waiting: boolean) => void = () => {};

  readonly #offer: () => void;
  readonly #ended: (reason: TakeoverEnd) => void;
  readonly #ttl: number;

  constructor(offer: () => void, ended: (reason: TakeoverEnd) => void, ttl = TAKEOVER_MS) {
    this.#offer = offer;
    this.#ended = ended;
    this.#ttl = ttl;
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(this.socket, resolve);
    });
  }

  #connect(socket: Socket): void {
    this.#connections.add(socket);
    socket.on("error", () => socket.destroy());
    const lines = createInterface({ input: socket });
    socket.once("close", () => {
      this.#connections.delete(socket);
      if (this.#browser === socket) this.finish("page_closed");
      lines.close();
    });
    lines.on("line", (line) => {
      if (line.length > TAKEOVER_JPEG_MAX * 2 || this.#closed) return socket.destroy();
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return socket.destroy();
      }
      if (!isRecord(message)) return socket.destroy();
      if (message.kind === "offer" && !this.#used) {
        this.#used = true;
        this.#browser = socket;
        this.#timer = setTimeout(() => this.finish("timed_out"), this.#ttl);
        this.setWaiting(true);
        this.#offer();
      } else if (this.#browser === socket && message.kind === "page_closed") {
        this.finish("page_closed");
      } else if (this.#browser === socket && message.kind === "reply" && this.#pending !== null) {
        const jpeg = typeof message.jpeg === "string" ? Buffer.from(message.jpeg, "base64") : null;
        this.#resolve(jpeg && jpeg.length <= TAKEOVER_JPEG_MAX ? jpeg : message.ok === true);
      } else {
        socket.end(JSON.stringify({ kind: "unavailable" }) + "\n");
      }
    });
  }

  #resolve(result: Buffer | boolean): void {
    const pending = this.#pending;
    this.#pending = null;
    if (!pending) return;
    clearTimeout(pending.timeout);
    pending.resolve(result);
  }

  async operate(op: TakeoverOperation): Promise<Buffer | boolean | null> {
    const socket = this.#browser;
    if (socket === null) return null;
    if (op.kind === "end") {
      this.finish("handed_back");
      return true;
    }
    if (this.#pending !== null) return null;
    return new Promise((resolve) => {
      const timeout = setTimeout(() => this.finish("unavailable"), 4_000);
      this.#pending = { resolve, timeout };
      socket.write(JSON.stringify(op) + "\n");
    });
  }

  finish(reason: TakeoverEnd): void {
    const socket = this.#browser;
    if (!socket) return;
    this.#browser = null;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#resolve(false);
    socket.end(JSON.stringify({ kind: reason }) + "\n");
    this.setWaiting(false);
    this.#ended(reason);
  }

  close(): void {
    this.#closed = true;
    this.finish("unavailable");
    for (const socket of this.#connections) socket.destroy();
    this.#server.close();
    rmSync(this.#dir, { recursive: true, force: true });
  }
}
