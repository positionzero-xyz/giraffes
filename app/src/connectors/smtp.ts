import { composeMail, type OutgoingMail } from "./mail/compose";
import { base64, beforeAbort, deadline, isUsableEndpoint, MailFailure, socketOptions, type MailEndpoint, type MailLogin, type SocketConnect } from "./mail/core";

type Reply = { readonly code: number; readonly lines: readonly string[] };
type MailSocket = ReturnType<SocketConnect>;
type SubmitSession = { readonly endpoint: MailEndpoint; readonly login: MailLogin; readonly connect: SocketConnect; readonly signal?: AbortSignal };
export type MailSubmission =
  | { readonly kind: "accepted"; readonly messageId: string }
  | { readonly kind: "rejected"; readonly reason: "invalid" | "connection" | "server" }
  | { readonly kind: "uncertain" };

class SmtpStream {
  readonly #in;
  readonly #out;
  readonly #decode = new TextDecoder();
  readonly #encode = new TextEncoder();
  #buffer = "";

  constructor(readonly socket: MailSocket, readonly signal: AbortSignal) {
    this.#in = socket.readable.getReader();
    this.#out = socket.writable.getWriter();
  }

  close(): void {
    this.#in.releaseLock();
    this.#out.releaseLock();
  }

  async #line(): Promise<string> {
    for (;;) {
      const end = this.#buffer.indexOf("\r\n");
      if (end > 512 || this.#buffer.length > 16384) throw new MailFailure("protocol");
      if (end >= 0) {
        const line = this.#buffer.slice(0, end);
        this.#buffer = this.#buffer.slice(end + 2);
        return line;
      }
      const result = await beforeAbort(this.#in.read(), this.signal);
      if (result.done) throw new MailFailure("network");
      this.#buffer += this.#decode.decode(result.value, { stream: true });
    }
  }

  reply = async (): Promise<Reply> => {
    const lines: string[] = [];
    let code = 0;
    for (let i = 0; i < 32; i++) {
      const parsed = /^([2453]\d\d)([- ])(.*)$/.exec(await this.#line());
      if (!parsed || (code !== 0 && code !== Number(parsed[1]))) throw new MailFailure("protocol");
      code = Number(parsed[1]);
      lines.push(parsed[3]);
      if (parsed[2] === " ") return { code, lines };
    }
    throw new MailFailure("protocol");
  };

  async command(text: string): Promise<Reply> {
    await beforeAbort(this.#out.write(this.#encode.encode(text + "\r\n")), this.signal);
    return this.reply();
  }

  upgrade(): MailSocket {
    if (this.#buffer !== "") throw new MailFailure("tls");
    this.close();
    return this.socket.startTls();
  }
}

export async function submitMail(session: SubmitSession, mail: OutgoingMail): Promise<MailSubmission> {
  const prepared = composeMail(mail);
  if ("problem" in prepared || !isUsableEndpoint(session.endpoint) || /[\r\n\0]/.test(session.login.user + session.login.pass)) {
    return { kind: "rejected", reason: "invalid" };
  }
  const limit = deadline(15_000, session.signal);
  const rejected = { kind: "rejected", reason: "server" } as const;
  let socket: MailSocket | undefined;
  let stream: SmtpStream | undefined;
  let finalData = false;
  const stop = () => { void socket?.close().catch(() => {}); };
  limit.signal.addEventListener("abort", stop, { once: true });
  try {
    if (limit.signal.aborted) throw new MailFailure("timeout");
    const { host: hostname, port, security } = session.endpoint;
    socket = session.connect({ hostname, port }, socketOptions(session.endpoint));
    await beforeAbort(socket.opened, limit.signal);
    stream = new SmtpStream(socket, limit.signal);
    if ((await stream.reply()).code !== 220) return rejected;
    let hello = await stream.command("EHLO giraffe.invalid");
    if (hello.code !== 250) return rejected;
    if (security === "starttls") {
      if (!hello.lines.some((line) => /^STARTTLS(?:\s|$)/i.test(line)) ||
        (await stream.command("STARTTLS")).code !== 220) return rejected;
      socket = stream.upgrade();
      stream = undefined;
      await beforeAbort(socket.opened, limit.signal);
      stream = new SmtpStream(socket, limit.signal);
      hello = await stream.command("EHLO giraffe.invalid");
      if (hello.code !== 250) return rejected;
    }
    const mechanisms = hello.lines.filter((line) => /^AUTH[ =]/i.test(line)).flatMap((line) => line.slice(5).toUpperCase().split(/\s+/));
    const { user, pass } = session.login;
    if (mechanisms.includes("PLAIN")) {
      if ((await stream.command("AUTH PLAIN " + base64(`\0${user}\0${pass}`))).code !== 235) return rejected;
    } else {
      if (!mechanisms.includes("LOGIN") || (await stream.command("AUTH LOGIN")).code !== 334 ||
        (await stream.command(base64(user))).code !== 334 || (await stream.command(base64(pass))).code !== 235) return rejected;
    }
    if ((await stream.command(`MAIL FROM:<${prepared.sender}>`)).code !== 250) return rejected;
    for (const to of prepared.recipients) {
      const { code } = await stream.command(`RCPT TO:<${to}>`);
      if (code !== 250 && code !== 251) return rejected;
    }
    if ((await stream.command("DATA")).code !== 354) return rejected;
    if (limit.signal.aborted) throw new MailFailure("timeout");
    finalData = true;
    const { code } = await stream.command(prepared.data.replace(/^\./gm, "..") + ".");
    if (code === 250) return { kind: "accepted", messageId: mail.messageId };
    if (code >= 400 && code < 600) return rejected;
    return { kind: "uncertain" };
  } catch {
    return finalData ? { kind: "uncertain" } : { kind: "rejected", reason: "connection" };
  } finally {
    limit.dispose();
    if (!limit.signal.aborted) stream?.close();
    stop();
  }
}
