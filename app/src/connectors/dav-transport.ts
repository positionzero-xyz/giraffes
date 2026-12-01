import { connect } from "cloudflare:sockets";
import { Buffer } from "node:buffer";
import { beforeAbort } from "./mail/core";
import type { CaldavFetch } from "./caldav";

const MAX_HEADER = 16_384;
const MAX_BODY = 1_048_576;
const HEADER_END = Buffer.from("\r\n\r\n");
const LINE_END = Buffer.from("\r\n");

class HttpStream {
  #unread: Buffer = Buffer.alloc(0);
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>, private readonly signal: AbortSignal) {}

  async #more(): Promise<boolean> {
    const read = await beforeAbort(this.reader.read(), this.signal);
    if (read.done) return false;
    if (read.value.length + this.#unread.length > MAX_BODY + MAX_HEADER) throw new Error("DAV response too large");
    this.#unread = Buffer.concat([this.#unread, Buffer.from(read.value)]);
    return true;
  }

  async until(delimiter: Buffer, cap: number): Promise<string> {
    for (;;) {
      const at = this.#unread.indexOf(delimiter);
      if (at >= 0 && at <= cap) {
        const text = this.#unread.subarray(0, at).toString("latin1");
        this.#unread = this.#unread.subarray(at + delimiter.length);
        return text;
      }
      if (this.#unread.length > cap || !await this.#more()) throw new Error("Invalid DAV response");
    }
  }

  async exact(size: number): Promise<Buffer> {
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BODY) throw new Error("DAV response too large");
    const parts: Buffer[] = [];
    let left = size;
    while (left > 0) {
      if (this.#unread.length === 0 && !await this.#more()) throw new Error("Incomplete DAV response");
      const used = Math.min(left, this.#unread.length);
      parts.push(this.#unread.subarray(0, used));
      this.#unread = this.#unread.subarray(used);
      left -= used;
    }
    return Buffer.concat(parts);
  }

  async all(): Promise<Buffer> {
    while (await this.#more()) {}
    if (this.#unread.length > MAX_BODY) throw new Error("DAV response too large");
    return this.#unread;
  }
}

async function responseBody(stream: HttpStream, headers: Headers): Promise<Buffer> {
  const encoding = headers.get("transfer-encoding");
  const length = headers.get("content-length");
  if (encoding === null) {
    if (length === null) return stream.all();
    if (!/^\d+$/.test(length)) throw new Error("Invalid DAV response");
    return stream.exact(Number(length));
  }
  if (encoding.toLowerCase() !== "chunked" || length !== null) throw new Error("Invalid DAV response");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    const line = await stream.until(LINE_END, 512);
    const hex = line.split(";", 1)[0];
    if (!/^[0-9a-f]{1,8}$/i.test(hex)) throw new Error("Invalid DAV response");
    const size = Number.parseInt(hex, 16);
    if (size === 0) return Buffer.concat(chunks, bytes);
    bytes += size;
    if (bytes > MAX_BODY || chunks.length >= 4096) throw new Error("DAV response too large");
    chunks.push(await stream.exact(size));
    if (!(await stream.exact(2)).equals(LINE_END)) throw new Error("Invalid DAV response");
  }
}

// The Workers TCP service rejects private destinations on the dial itself. TLS verifies the hostname we dial.
export const davFetch: CaldavFetch = async (raw, init) => {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Invalid DAV endpoint");
  const method = init.method ?? "GET";
  if (!["GET", "PUT", "REPORT", "PROPFIND"].includes(method)) throw new Error("Unsupported DAV method");
  const signal = init.signal ?? AbortSignal.timeout(12_000);
  if (signal.aborted) throw new Error("DAV request stopped");
  const body = typeof init.body === "string" ? init.body : "";
  const headers = new Headers(init.headers);
  for (const name of ["transfer-encoding", "upgrade", "trailer", "expect"]) headers.delete(name);
  headers.set("host", url.host);
  headers.set("connection", "close");
  headers.set("accept-encoding", "identity");
  headers.set("content-length", String(Buffer.byteLength(body)));
  const message = [`${method} ${url.pathname} HTTP/1.1`, ...Array.from(headers, ([name, value]) => `${name}: ${value}`), "", body].join("\r\n");
  const socket = connect({ hostname: url.hostname, port: Number(url.port || 443) }, { secureTransport: "on", allowHalfOpen: false });
  const stop = () => { void socket.close().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  void socket.closed.catch(() => {});
  try {
    await beforeAbort(socket.opened, signal);
    const writer = socket.writable.getWriter();
    try { await beforeAbort(writer.write(Buffer.from(message)), signal); }
    finally { writer.releaseLock(); }
    const reader = socket.readable.getReader();
    try {
      const stream = new HttpStream(reader, signal);
      const [statusLine, ...fields] = (await stream.until(HEADER_END, MAX_HEADER)).split("\r\n");
      const status = Number(/^HTTP\/1\.[01] ([2-5]\d{2})(?: |$)/.exec(statusLine)?.[1]);
      if (!status) throw new Error("Invalid DAV response");
      const received = new Headers();
      for (const header of fields) {
        const colon = header.indexOf(":");
        if (colon <= 0) throw new Error("Invalid DAV response");
        received.append(header.slice(0, colon), header.slice(colon + 1));
      }
      if (status === 204 || status === 205 || status === 304 || (status >= 300 && status <= 399)) {
        return new Response(null, { status, headers: received });
      }
      if (received.has("content-encoding") && received.get("content-encoding") !== "identity") throw new Error("Invalid DAV response");
      const bytes = await responseBody(stream, received);
      return new Response(new Uint8Array(bytes), { status, headers: received });
    } finally { reader.releaseLock(); }
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
};
