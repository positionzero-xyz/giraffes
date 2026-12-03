import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { BlockList, connect, createServer, isIP, type AddressInfo, type Socket } from "node:net";

const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) NOT_PUBLIC.addSubnet(network, prefix, "ipv4");
// BlockList also matches IPv4 against IPv6 rules that cover ::ffff:0:0/96, so IPv6 rules here stay inside 2000::/3.
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) NOT_PUBLIC.addSubnet(network, prefix, "ipv6");
const GLOBAL_UNICAST = new BlockList();
GLOBAL_UNICAST.addSubnet("2000::", 3, "ipv6");

/** True only for an IP address on the public internet: not loopback, private, link-local, shared, reserved or IPv4-mapped. */
export function publicAddress(address: string): boolean {
  if (isIP(address) === 4) return !NOT_PUBLIC.check(address, "ipv4");
  if (isIP(address) === 6) return GLOBAL_UNICAST.check(address, "ipv6") && !NOT_PUBLIC.check(address, "ipv6");
  return false;
}

/** How the guard reaches the internet: one lookup per connection, then a dial to exactly the addresses it checked. */
export type Network = {
  lookup(host: string): Promise<readonly LookupAddress[]>;
  dial(host: string, addresses: readonly LookupAddress[], port: number): Socket;
};

export const internet: Network = {
  lookup: (host) => lookup(host, { all: true }),
  // A name dials every checked answer in turn, so an IPv6 answer without a route falls back to IPv4.
  dial: (host, addresses, port) => connect({
    host, port, autoSelectFamily: true,
    lookup: (_host, options, done) => (options.all ? done(null, [...addresses]) : done(null, addresses[0].address, addresses[0].family)),
  }),
};

const HANDSHAKE_MS = 10_000;
const DIAL_MS = 15_000;
const reply = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
const SOCKS = { ok: 0, failed: 1, notAllowed: 2, unreachable: 4, refused: 5, unsupported: 7 } as const;

type Target = { readonly host: string; readonly port: number; readonly rest: Buffer };

/** Parses a SOCKS5 request; undefined means more bytes are needed and null means a request the guard won't serve. */
function socksRequest(bytes: Buffer): Target | null | undefined {
  if (bytes.length < 5) return undefined;
  if (bytes[0] !== 5 || bytes[1] !== 1 || bytes[2] !== 0) return null;
  const type = bytes[3];
  const length = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? 1 + bytes[4] : -1;
  if (length < 0) return null;
  if (bytes.length < 4 + length + 2) return undefined;
  const raw = bytes.subarray(4, 4 + length);
  const host = type === 1 ? raw.join(".")
    : type === 4 ? Array.from({ length: 8 }, (_, i) => raw.readUInt16BE(i * 2).toString(16)).join(":")
    : raw.subarray(1).toString("latin1");
  return { host, port: bytes.readUInt16BE(4 + length), rest: bytes.subarray(4 + length + 2) };
}

async function open(client: Socket, { host, port, rest }: Target, network: Network): Promise<void> {
  let addresses: readonly LookupAddress[];
  try {
    addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await network.lookup(host);
  } catch {
    return void client.end(reply(SOCKS.unreachable));
  }
  if (addresses.length === 0 || !addresses.every(({ address }) => publicAddress(address))) return void client.end(reply(SOCKS.notAllowed));
  if (client.destroyed) return;
  const upstream = network.dial(host, addresses, port);
  let connected = false;
  upstream.setTimeout(DIAL_MS, () => upstream.destroy());
  upstream.once("connect", () => {
    connected = true;
    upstream.setTimeout(0);
    client.setTimeout(0);
    client.write(reply(SOCKS.ok));
    if (rest.length > 0) upstream.write(rest);
    client.pipe(upstream).pipe(client);
  });
  upstream.on("error", () => upstream.destroy());
  upstream.once("close", () => (connected ? client.destroy() : client.end(reply(SOCKS.refused))));
  client.once("close", () => upstream.destroy());
}

function serve(client: Socket, network: Network): void {
  let bytes = Buffer.alloc(0);
  let greeted = false;
  client.setTimeout(HANDSHAKE_MS, () => client.destroy());
  client.on("error", () => client.destroy());
  const read = (chunk: Buffer) => {
    bytes = Buffer.concat([bytes, chunk]);
    if (!greeted) {
      if (bytes.length < 2 || bytes.length < 2 + bytes[1]) return;
      if (bytes[0] !== 5 || !bytes.subarray(2, 2 + bytes[1]).includes(0)) {
        client.off("data", read);
        return void client.end(Buffer.from([5, 0xff]));
      }
      bytes = bytes.subarray(2 + bytes[1]);
      greeted = true;
      client.write(Buffer.from([5, 0]));
    }
    const target = socksRequest(bytes);
    if (target === undefined) return;
    client.off("data", read);
    client.pause();
    if (target === null) return void client.end(reply(SOCKS.unsupported));
    open(client, target, network).catch(() => client.end(reply(SOCKS.failed)));
  };
  client.on("data", read);
}

export type BrowserGuard = { readonly server: string; close(): void };

/**
 * A SOCKS5 proxy on loopback for the box browser. Chrome hands it every connection by host name, loopback included, so
 * each first page, redirect and sub-request is resolved here once, refused unless every answer is public, and dialled
 * only at the addresses that were checked.
 */
export async function startBrowserGuard(network: Network = internet): Promise<BrowserGuard> {
  const clients = new Set<Socket>();
  const server = createServer((client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    serve(client, network);
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  server.unref();
  return {
    server: `socks5://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.close();
      for (const client of clients) client.destroy();
    },
  };
}

/** Launch options that send all of the browser's traffic through the guard. WebRTC would otherwise send UDP around any proxy. */
export const guardedLaunch = (guard: BrowserGuard) => ({
  proxy: { server: guard.server },
  args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
});
