import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { describe, it, type TestContext } from "node:test";
import { agentArgs, type AgentRequest } from "../src/claude.ts";
import { BoxTakeover } from "../src/takeover.ts";
import { BOX_BROWSER, findBrowser } from "./browser-bin.ts";

const browser = findBrowser();
const needsBrowser = { timeout: 120_000, ...(browser ? {} : { skip: "no headless Chromium found (set RENDER_BROWSER)" }) };
const BOX = { workspace: "/data/me/work", home: "/data/me", configDir: "/data/claude" };
const request: AgentRequest = {
  model: "claude-haiku-5-5", append: "You are Giraffe.", session: null, sessionOwner: undefined, turn: "New\nPerson: hi", fresh: null, tools: [], at: null,
  web: { privateTerms: [], links: [] },
};

/** The browser server command the box hands Claude Code, without the bubblewrap wall and with this machine's browser. */
function browserServer(takeover?: BoxTakeover): string[] {
  const args = agentArgs(request, "tools.json", { id: "123e4567-e89b-42d3-a456-426614174000", resume: false }, BOX, takeover);
  const server = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.browser;
  return server.args.slice(server.args.indexOf("--") + 1).map((arg: string) => (arg === BOX_BROWSER ? browser : arg));
}

async function startMcp(t: TestContext, argv: string[]) {
  const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
  t.after(async () => {
    child.stdin.end();
    const exited = once(child, "exit");
    const timer = setTimeout(() => child.kill(), 10_000);
    await exited;
    clearTimeout(timer);
  });
  const waiting = new Map<number, (message: { result?: { content?: { text?: string }[] } }) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  let next = 0;
  const send = (method: string, params: object, id?: number) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...(id ? { id } : {}), method, params }) + "\n");
  const call = (method: string, params: object) => new Promise<{ result?: { content?: { text?: string }[] } }>((resolve) => {
    const id = ++next;
    waiting.set(id, resolve);
    send(method, params, id);
  });
  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "browser-test", version: "1" } });
  send("notifications/initialized", {});
  return async (name: string, args: object) => {
    const reply = await call("tools/call", { name, arguments: args });
    return (reply.result?.content ?? []).map((part) => part.text ?? "").join("\n");
  };
}

async function loopbackServices(t: TestContext) {
  const hits: string[] = [];
  const http = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>LOOPBACK-SECRET</title><p>LOOPBACK-SECRET</p>");
  });
  http.on("connection", () => hits.push("tcp"));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const udp = createSocket("udp4");
  udp.on("message", () => hits.push("udp"));
  udp.bind(0, "127.0.0.1");
  await once(udp, "listening");
  t.after(() => {
    http.closeAllConnections();
    http.close();
    udp.close();
  });
  return { hits, http: (http.address() as AddressInfo).port, udp: udp.address().port };
}

const page = (html: string) => `data:text/html,${encodeURIComponent(html)}`;

describe("the box browser", () => {
  for (const mode of ["plain", "takeover"] as const) {
    it(`refuses loopback by name, by address, from a page's own requests and from a page that moves itself there (${mode})`, needsBrowser, async (t) => {
      const local = await loopbackServices(t);
      let takeover: BoxTakeover | undefined;
      if (mode === "takeover") {
        takeover = new BoxTakeover(() => {}, () => {});
        t.after(() => takeover?.close());
      }
      const tool = await startMcp(t, browserServer(takeover));
      const seen: string[] = [];
      const open = async (url: string) => seen.push(await tool("browser_navigate", { url }));

      await open(`http://localhost:${local.http}/by-name`);
      await open(`http://127.0.0.1:${local.http}/by-address`);
      await open(page(`<title>requests</title>
<img src="http://127.0.0.1:${local.http}/img"><iframe src="http://localhost:${local.http}/frame"></iframe>
<script>
fetch("http://127.0.0.1:${local.http}/fetch").catch(() => {});
new WebSocket("ws://127.0.0.1:${local.http}/socket");
const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${local.udp}" }, { urls: "turn:127.0.0.1:${local.http}?transport=tcp", username: "probe", credential: "probe" }] });
peer.createDataChannel("probe");
peer.createOffer().then((offer) => peer.setLocalDescription(offer));
document.title = "requests sent";
</script>`));
      seen.push(await tool("browser_wait_for", { time: 3 }));
      await open(page(`<title>moving</title><script>location.href = "http://127.0.0.1:${local.http}/moved";</script>`));
      seen.push(await tool("browser_wait_for", { time: 2 }));
      seen.push(await tool("browser_snapshot", {}));

      const text = seen.join("\n");
      assert.match(text, /Page Title: requests sent/, "the page that made the requests ran its script");
      assert.deepEqual(local.hits, [], `a loopback service was reached:\n${text}`);
      assert.doesNotMatch(text, /LOOPBACK-SECRET/);
    });
  }
});
