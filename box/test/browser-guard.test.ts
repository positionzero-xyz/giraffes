import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, isIP, type AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";
import { chromium } from "playwright-core";
import { guardedLaunch, internet, publicAddress, startBrowserGuard, type BrowserGuard, type Network } from "../src/browser-guard.ts";
import { findBrowser } from "./browser-bin.ts";

const browser = findBrowser();
const needsBrowser = { timeout: 120_000, ...(browser ? {} : { skip: "no headless Chromium found (set RENDER_BROWSER)" }) };

const PUBLIC_V4 = "93.184.215.14";

/** Stands in for the internet: names resolve from a table, and every dial lands on this machine's loopback at the same port. */
function fakeNetwork(names: Record<string, string[]>) {
  const looked: string[] = [];
  const dialled: { host: string; addresses: string[]; port: number }[] = [];
  const network: Network = {
    lookup: async (host) => {
      looked.push(host);
      const answers = names[host];
      if (!answers) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
      return answers.map((address) => ({ address, family: isIP(address) }));
    },
    dial: (host, addresses, port) => {
      dialled.push({ host, addresses: addresses.map(({ address }) => address), port });
      return connect(port, "127.0.0.1");
    },
  };
  return { network, looked, dialled };
}

async function guarded(t: TestContext, network?: Network): Promise<BrowserGuard> {
  const guard = await startBrowserGuard(network);
  t.after(() => guard.close());
  return guard;
}

async function echoServer(t: TestContext) {
  const connections: string[] = [];
  const server = createServer((socket) => {
    connections.push(socket.remoteAddress ?? "");
    socket.on("error", () => {});
    socket.pipe(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { port: (server.address() as AddressInfo).port, connections };
}

const domain = (host: string) => Buffer.concat([Buffer.from([3, host.length]), Buffer.from(host)]);
const ipv4 = (address: string) => Buffer.from([1, ...address.split(".").map(Number)]);
const ipv6Loopback = Buffer.from([4, ...new Array(15).fill(0), 1]);

/** A SOCKS5 CONNECT the way Chrome sends one; resolves to the guard's reply code and the open socket. */
async function socksConnect(t: TestContext, guard: BrowserGuard, target: Buffer, port: number) {
  const socket = connect(Number(new URL(guard.server).port), "127.0.0.1");
  t.after(() => socket.destroy());
  socket.on("error", () => {});
  let bytes = Buffer.alloc(0);
  let wake = () => {};
  socket.on("data", (chunk: Buffer) => {
    bytes = Buffer.concat([bytes, chunk]);
    wake();
  });
  socket.on("close", () => wake());
  const read = async (length: number) => {
    while (bytes.length < length && !socket.destroyed) await new Promise<void>((resolve) => (wake = resolve));
    const out = bytes.subarray(0, length);
    bytes = bytes.subarray(length);
    return out;
  };
  await once(socket, "connect");
  socket.write(Buffer.from([5, 1, 0]));
  assert.deepEqual([...(await read(2))], [5, 0]);
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(port);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), target, portBytes]));
  const reply = await read(10);
  return { code: reply[1], socket, read };
}

describe("the browser guard", () => {
  it("counts only public internet addresses as public", () => {
    const refused = [
      "0.0.0.0", "0.1.2.3", "10.0.0.1", "100.64.0.1", "127.0.0.1", "127.255.255.254", "169.254.169.254", "172.16.0.1", "172.31.255.255",
      "192.0.0.8", "192.0.2.1", "192.88.99.1", "192.168.1.1", "198.18.0.1", "198.51.100.7", "203.0.113.9", "224.0.0.1", "240.0.0.1", "255.255.255.255",
      "::", "::1", "::1%lo", "fe80::1", "fe80::1%eth0", "fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:8.8.8.8", "::127.0.0.1",
      "64:ff9b::7f00:1", "2001::1", "2001:db8::1", "2002:7f00:1::1", "3fff::1", "ff02::1",
      "localhost", "", "127.1", "2130706433", "0x7f.0.0.1", "0177.0.0.1", "1.2.3.4.5", "[::1]",
    ];
    const allowed = ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", PUBLIC_V4, "2606:4700:4700::1111", "2a00:1450:4001:81a::200e"];
    assert.deepEqual(refused.filter(publicAddress), []);
    assert.deepEqual(allowed.filter((address) => !publicAddress(address)), []);
  });

  it("connects a public name only to the addresses it checked, and checks the name again on the next connection", async (t) => {
    const echo = await echoServer(t);
    const answers = { "rebind.test": [PUBLIC_V4, "2606:4700:4700::1111"] };
    const net = fakeNetwork(answers);
    const guard = await guarded(t, net.network);

    const first = await socksConnect(t, guard, domain("rebind.test"), echo.port);
    assert.equal(first.code, 0);
    first.socket.write("ping");
    assert.equal((await first.read(4)).toString(), "ping");
    assert.deepEqual(net.dialled, [{ host: "rebind.test", addresses: [PUBLIC_V4, "2606:4700:4700::1111"], port: echo.port }]);

    answers["rebind.test"] = ["127.0.0.1"];
    const second = await socksConnect(t, guard, domain("rebind.test"), echo.port);
    assert.equal(second.code, 2);
    assert.equal(net.dialled.length, 1);
    assert.deepEqual(net.looked, ["rebind.test", "rebind.test"]);
  });

  it("refuses a name when any of its answers is private, and never dials it", async (t) => {
    const echo = await echoServer(t);
    const net = fakeNetwork({
      "loopback.test": ["127.0.0.1"], "metadata.test": ["169.254.169.254"], "mixed.test": [PUBLIC_V4, "10.0.0.1"],
      "v6.test": ["2606:4700:4700::1111", "fd00::1"], "mapped.test": ["::ffff:127.0.0.1"], "none.test": [],
    });
    const guard = await guarded(t, net.network);
    for (const host of ["loopback.test", "metadata.test", "mixed.test", "v6.test", "mapped.test", "none.test"]) {
      assert.equal((await socksConnect(t, guard, domain(host), echo.port)).code, 2, host);
    }
    assert.equal((await socksConnect(t, guard, domain("unknown.test"), echo.port)).code, 4);
    assert.deepEqual(net.dialled, []);
    assert.deepEqual(echo.connections, []);
  });

  it("refuses loopback and private addresses written as addresses, without a lookup", async (t) => {
    const echo = await echoServer(t);
    const net = fakeNetwork({});
    const guard = await guarded(t, net.network);
    const targets = [
      domain("127.0.0.1"), domain("::1"), domain("0.0.0.0"), domain("169.254.169.254"), domain("::ffff:127.0.0.1"), domain("fe80::1"),
      ipv4("127.0.0.1"), ipv4("10.1.2.3"), ipv6Loopback,
    ];
    for (const target of targets) assert.equal((await socksConnect(t, guard, target, echo.port)).code, 2, target.toString("hex"));
    assert.deepEqual(net.looked, []);
    assert.deepEqual(net.dialled, []);
    assert.deepEqual(echo.connections, []);
  });

  it("refuses other spellings of loopback through this machine's real resolver", async (t) => {
    const echo = await echoServer(t);
    const guard = await guarded(t);
    for (const host of ["localhost", "localhost.", "127.1", "2130706433", "0x7f.0.0.1", "0177.0.0.1"]) {
      assert.notEqual((await socksConnect(t, guard, domain(host), echo.port)).code, 0, host);
    }
    assert.deepEqual(echo.connections, []);
  });

  it("dials the checked addresses without asking DNS again and falls back to the next one", async (t) => {
    const echo = await echoServer(t);
    for (const addresses of [["127.0.0.1"], ["127.0.0.2", "127.0.0.1"], ["::1", "127.0.0.1"]]) {
      const socket = internet.dial("nowhere.invalid", addresses.map((address) => ({ address, family: isIP(address) })), echo.port);
      t.after(() => socket.destroy());
      await once(socket, "connect");
      assert.equal(socket.remoteAddress, "127.0.0.1");
    }
  });

  it("keeps a public page's redirects, sub-requests, private names and WebRTC away from loopback", needsBrowser, async (t) => {
    const secret: string[] = [];
    const service = createHttpServer((req, res) => {
      secret.push(req.url ?? "");
      res.end("LOOPBACK-SECRET");
    });
    service.on("connection", () => secret.push("tcp"));
    service.listen(0, "127.0.0.1");
    await once(service, "listening");
    const S = (service.address() as AddressInfo).port;
    const udp = createSocket("udp4");
    udp.on("message", () => secret.push("udp"));
    udp.bind(0, "127.0.0.1");
    await once(udp, "listening");
    const U = udp.address().port;
    const relay = createServer((socket) => {
      secret.push("turn");
      socket.destroy();
    });
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const T = (relay.address() as AddressInfo).port;
    t.after(() => {
      service.closeAllConnections();
      service.close();
      udp.close();
      relay.close();
    });

    const gate: string[] = [];
    const site = createHttpServer((req, res) => {
      gate.push(req.url ?? "");
      if (req.url === "/redirect") return void res.writeHead(302, { location: `http://127.0.0.1:${S}/redirected` }).end();
      if (req.url === "/to-name") return void res.writeHead(302, { location: `http://rebind.test:${S}/by-name` }).end();
      res.writeHead(200, { "content-type": "text/html" });
      res.end(req.url !== "/page" ? "ok" : `<title>gate</title>
<img src="http://127.0.0.1:${S}/img"><img src="http://localhost:${S}/img-name"><img src="http://[::1]:${S}/img-v6">
<img src="http://rebind.test:${S}/img-rebind"><img src="http://mixed.test:${S}/img-mixed"><iframe src="http://127.0.0.1:${S}/frame"></iframe>
<script>
fetch("http://127.0.0.1:${S}/fetch").catch(() => {});
fetch("http://rebind.test:${S}/fetch-rebind").catch(() => {});
new WebSocket("ws://127.0.0.1:${S}/socket");
const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${U}" }, { urls: "turn:127.0.0.1:${T}?transport=tcp", username: "probe", credential: "probe" }] });
peer.createDataChannel("probe");
peer.createOffer().then((offer) => peer.setLocalDescription(offer));
setTimeout(() => fetch("/done"), 2000);
</script>`);
    });
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    const G = (site.address() as AddressInfo).port;
    t.after(() => {
      site.closeAllConnections();
      site.close();
    });

    const net = fakeNetwork({ "gate.test": [PUBLIC_V4], "rebind.test": ["127.0.0.1"], "mixed.test": [PUBLIC_V4, "10.0.0.1"] });
    const guard = await guarded(t, net.network);
    const chrome = await chromium.launch({ executablePath: browser, headless: true, ...guardedLaunch(guard) });
    t.after(() => chrome.close());
    const visit = async (path: string) => {
      const page = await chrome.newPage();
      return page.goto(`http://gate.test:${G}${path}`, { timeout: 15_000 }).then(() => page, () => page);
    };

    await visit("/redirect");
    await visit("/to-name");
    await visit("/page");
    for (let i = 0; i < 50 && !gate.includes("/done"); i++) await new Promise((resolve) => setTimeout(resolve, 200));
    await new Promise((resolve) => setTimeout(resolve, 500));

    assert.deepEqual(gate.filter((url) => url !== "/favicon.ico"), ["/redirect", "/to-name", "/page", "/done"], "each first hop and the page's own script reached the public site");
    assert.deepEqual(secret, [], "a loopback service was reached");
  });

  it("leaves the browser with no way out once the guard is gone", needsBrowser, async (t) => {
    const echo = await echoServer(t);
    const guard = await startBrowserGuard(fakeNetwork({ "gate.test": [PUBLIC_V4] }).network);
    const chrome = await chromium.launch({ executablePath: browser, headless: true, ...guardedLaunch(guard) });
    t.after(() => chrome.close());
    guard.close();
    const page = await chrome.newPage();
    for (const url of [`http://127.0.0.1:${echo.port}/`, `http://localhost:${echo.port}/`, `http://gate.test:${echo.port}/`]) {
      await assert.rejects(page.goto(url, { timeout: 15_000 }), /ERR_PROXY_CONNECTION_FAILED/, url);
    }
    assert.deepEqual(echo.connections, []);
  });
});
