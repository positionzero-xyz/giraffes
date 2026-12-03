import { createConnection } from "@playwright/mcp";
import { chromium } from "playwright";
import { StdioServerTransport } from "playwright-core/lib/utilsBundle";
import { createConnection as connectSocket } from "node:net";
import { createInterface } from "node:readline";
import { guardedLaunch, startBrowserGuard } from "./browser-guard.ts";
import { isRecord, takeoverOperation } from "./takeover-wire.ts";
import { allowsBrowserUrl } from "./web.ts";

const TAKEOVER_TOOL = {
  name: "browser_takeover",
  description: "Pause on the open public page and ask the person to operate it in their private chat. Call when a page needs a human, then continue after they hand it back.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const [executablePath, path] = process.argv.slice(2);
const guard = await startBrowserGuard();
let browser;
let context;
const mcp = await createConnection({
  browser: { browserName: "chromium" },
  outputDir: "/tmp",
  ignoreRoots: true,
  webmcp: false,
}, async () => {
  if (!browser?.isConnected()) browser = await chromium.launch({ executablePath, headless: true, ...guardedLaunch(guard) });
  context = await browser.newContext({ viewport: { width: 880, height: 720 }, acceptDownloads: false, serviceWorkers: "block" });
  return context;
});

const result = (text, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
const finishText = {
  handed_back: "The person handed the browser back. Continue on the same page.",
  timed_out: "Browser control expired. Check the page before continuing and tell the person if the task is still blocked.",
  page_closed: "The original page is no longer available for browser control.",
  unavailable: "Browser control is unavailable.",
};

async function requestControl() {
  const pages = context?.pages() ?? [];
  const page = pages[0];
  const publicFrame = (url) => url === "about:blank" || url === "about:srcdoc" || allowsBrowserUrl(url, []);
  const open = () => page && !page.isClosed() && allowsBrowserUrl(page.url(), []) && page.frames().every((frame) => publicFrame(frame.url()));
  if (pages.length !== 1 || !open()) return result("Open a single public page before asking the person to take control.", true);
  const staysPublic = (route) => route.request().isNavigationRequest() && !publicFrame(route.request().url()) ? route.abort() : route.continue();
  await page.route("**/*", staysPublic);
  const socket = connectSocket(path);
  const lines = createInterface({ input: socket });
  const write = (message) => { if (!socket.destroyed) socket.write(JSON.stringify(message) + "\n"); };
  let active = true;
  let operation = Promise.resolve();

  async function act(op) {
    if (!active || !open()) return { kind: "page_closed" };
    if (op.kind === "frame") {
      const jpeg = await page.screenshot({ type: "jpeg", quality: 70, timeout: 2500, scale: "css" });
      return open() ? { kind: "reply", jpeg: jpeg.toString("base64") } : { kind: "page_closed" };
    }
    if (op.kind === "text") await page.keyboard.insertText(op.text);
    if (op.kind === "key") await page.keyboard.press(op.key);
    if (op.kind === "tap" || op.kind === "scroll") {
      const bounds = page.viewportSize();
      if (!bounds) return { kind: "reply", ok: false };
      const x = Math.floor(op.x * bounds.width);
      const y = Math.floor(op.y * bounds.height);
      if (op.kind === "tap") await page.mouse.click(x, y);
      else {
        await page.mouse.move(x, y);
        await page.mouse.wheel(op.dx, op.dy);
      }
    }
    return open() ? { kind: "reply", ok: true } : { kind: "page_closed" };
  }

  // Browser actions can only address the page instance held when the person was asked.
  const onClose = () => write({ kind: "page_closed" });
  page.once("close", onClose);
  const reason = await new Promise((resolve) => {
    const done = (kind) => {
      active = false;
      socket.destroy();
      resolve(kind);
    };
    socket.once("connect", () => write({ kind: "offer" }));
    socket.once("error", () => done("unavailable"));
    socket.once("close", () => done("unavailable"));
    lines.on("line", (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return done("unavailable"); }
      if (!isRecord(msg)) return done("unavailable");
      if (Object.hasOwn(finishText, msg.kind)) return done(msg.kind);
      const op = takeoverOperation(msg);
      if (!active || !op || op.kind === "end") return done("unavailable");
      operation = operation.then(async () => {
        if (active) write(await act(op));
      }).catch(() => write({ kind: "reply", ok: false }));
    });
  });
  lines.close();
  page.off("close", onClose);
  await operation;
  await page.unroute("**/*", staysPublic).catch(() => {});
  return result(finishText[reason], reason !== "handed_back" && reason !== "timed_out");
}

class TakeoverTransport extends StdioServerTransport {
  #listing = new Set();
  #running = new Set();
  #held = false;

  start() {
    const forward = this.onmessage;
    this.onmessage = (message) => {
      if (message.method === "tools/list") this.#listing.add(message.id);
      if (message.method !== "tools/call") return forward(message);
      const send = (payload) => this.send({ jsonrpc: "2.0", id: message.id, result: payload });
      if (this.#held) return void send(result("Wait until the person hands the browser back.", true));
      if (message.params?.name === TAKEOVER_TOOL.name) {
        if (this.#running.size > 0) return void send(result("Wait for the page action to finish, then ask again.", true));
        this.#held = true;
        void requestControl().catch(() => result(finishText.unavailable, true)).then((payload) => {
          this.#held = false;
          return send(payload);
        }).catch(() => {});
        return;
      }
      this.#running.add(message.id);
      forward(message);
    };
    return super.start();
  }

  send(message) {
    this.#running.delete(message.id);
    if (this.#listing.delete(message.id) && Array.isArray(message.result?.tools)) {
      message.result.tools.push(TAKEOVER_TOOL);
    }
    return super.send(message);
  }
}

process.stdin.once("end", () => void browser?.close().catch(() => {}));
await mcp.connect(path ? new TakeoverTransport() : new StdioServerTransport());
