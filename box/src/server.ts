import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readTicket, verifyBearer, type SigninTicket } from "./auth.ts";
import { agentTurn, authStatus, cliVersion, deleteSessionTranscripts, parseTurn, readAgentRequest, readEraseRequest, readParseRequest, spawnClaude, stopClaude, type At, type BoxTools, type Cli } from "./claude.ts";
import { diagnostic, errorCode } from "./diagnostics.ts";
import { leftovers, loadOrCreateState, saveState, sessionFileFor, sweep, writeDurably, type PersonFiles } from "./erase.ts";
import { readJson, readSigninJson, sendJson } from "./http.ts";
import { BoxTakeover } from "./takeover.ts";
import { isRecord, takeoverOperation } from "./takeover-wire.ts";

export type BoxOptions = {
  readonly token: string;
  readonly cli: Cli;
  readonly sessionFile: string;
  readonly home: string;
  readonly configDir: string;
  readonly scratchDirs: readonly string[];
  readonly stateFile: string;
  readonly requireEpoch?: boolean;
  /** Bash, the file tools and the browser, in a workspace under home. Only where the sandbox works. */
  readonly tools?: boolean;
  readonly now?: () => number;
};

const STALE = { status: 412, body: { error: "stale" } } as const;
const DRAIN_MS = 30_000;

const SIGNIN_TTL_MS = 10 * 60_000;
const URL_WAIT_MS = 30_000;
const CODE_EXIT_WAIT_MS = 60_000;
const KILL_WAIT_MS = 5_000;
const SIGNIN_HOSTS = new Set(["claude.com", "claude.ai", "platform.claude.com"]);
const MAX_CODE_LENGTH = 1024;
const PAGE = readFileSync(new URL("./signin.html", import.meta.url));
const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
type Login = { readonly proc: ChildProcessWithoutNullStreams; readonly ticket: string; readonly expiresAt: number; output: string; exited: boolean; completing: boolean };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(done: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await sleep(50);
}

function signinUrl(output: string): string | undefined {
  for (const [link] of output.matchAll(/https:\/\/[^\s"'<>\x1b]+(?=\s)/g)) {
    if (URL.canParse(link) && SIGNIN_HOSTS.has(new URL(link).hostname)) return link;
  }
  return undefined;
}

export function createBox({ token, cli, sessionFile, home, configDir, scratchDirs, stateFile, requireEpoch = false, tools = false, now = Date.now }: BoxOptions): Server {
  let login: Login | null = null;
  let takeover: { readonly id: string; readonly room: BoxTakeover } | null = null;
  const usedTickets = new Map<string, number>();
  let turns: Promise<unknown> = Promise.resolve();
  const unrecordedSessions = new Map<string, string>();
  const resumableSessions = new Map<string, string>();
  let version: string | null = null;
  const files: PersonFiles = { home, configDir, scratchDirs, sessionFile, stateFile };
  const boxTools: BoxTools | undefined = tools ? { workspace: join(home, "work"), home, configDir } : undefined;
  let state = loadOrCreateState(stateFile);
  const requireEpochs = () => {
    if (state.epochs) return;
    const next = { ...state, epochs: true };
    saveState(stateFile, next);
    state = next;
  };
  if (requireEpoch) requireEpochs();
  const cliRuns = new Set<AbortController>();
  let wiping: Promise<boolean> | null = null;
  let erasesStarted = 0;

  function oneTurnAtATime<R>(run: () => Promise<R>): Promise<R> {
    const next = turns.then(run);
    turns = next.catch(() => {});
    return next;
  }

  async function withCli<R>(abort: AbortController, run: () => Promise<R>): Promise<R> {
    while (wiping) await wiping;
    cliRuns.add(abort);
    try {
      return await run();
    } finally {
      cliRuns.delete(abort);
    }
  }

  const admits = (at: At): boolean => !state.erasing && !state.retired && (at === null ? !state.epochs : at.box === state.box && at.epoch >= state.floor);

  function turnAt<R>(at: At, arrivedAfter: number, abort: AbortController, run: () => Promise<R>): Promise<R | typeof STALE> {
    const current = () => admits(at) && erasesStarted === arrivedAfter;
    if (!current()) return Promise.resolve(STALE);
    if (at !== null) requireEpochs();
    return oneTurnAtATime(() => withCli(abort, async () => (current() ? run() : STALE)));
  }

  function wipe(): Promise<boolean> {
    const run = (async () => {
      for (const abort of cliRuns) abort.abort();
      const signingIn = login;
      stopLogin();
      await waitUntil(() => cliRuns.size === 0 && (signingIn === null || signingIn.exited), DRAIN_MS);
      if (cliRuns.size > 0 || (signingIn !== null && !signingIn.exited)) {
        console.error("erase stopped: a Claude Code process outlived its kill");
        return false;
      }
      try {
        sweep(files, state.retired === true);
        const left = leftovers(files, state.retired === true);
        if (left.length > 0) {
          diagnostic({ code: "erase_leftovers", count: left.length });
          return false;
        }
        const done = { ...state, erasing: false };
        saveState(stateFile, done);
        state = done;
        unrecordedSessions.clear();
        resumableSessions.clear();
        return true;
      } catch (err) {
        console.error(`erase failed: ${errorCode(err)}`);
        return false;
      }
    })();
    wiping = run;
    void run.then(() => {
      if (wiping === run) wiping = null;
    });
    return run;
  }

  if (state.erasing) void wipe().then((done) => console.log(`erase resumed at start: ${done ? "done" : "not done"}`));

  function stopLogin(): void {
    if (login) stopClaude(login.proc);
    login = null;
  }

  function startLogin(ticket: SigninTicket): Login {
    stopLogin();
    const proc = spawnClaude(cli, ["auth", "login", "--claudeai"], { ...process.env, BROWSER: "true" });
    const started: Login = { proc, ticket: ticket.value, expiresAt: now() + SIGNIN_TTL_MS, output: "", exited: false, completing: false };
    const append = (c: Buffer) => (started.output += c.toString("utf8"));
    proc.stdout.on("data", append);
    proc.stderr.on("data", append);
    const exited = () => {
      started.exited = true;
      if (login === started && !started.completing) login = null;
    };
    proc.on("error", exited);
    proc.on("close", (code) => {
      exited();
      diagnostic({ code: "signin_exit", exit: code });
    });
    const timeout = setTimeout(() => stopClaude(proc), SIGNIN_TTL_MS).unref();
    proc.once("close", () => clearTimeout(timeout));
    login = started;
    return started;
  }

  async function health(res: ServerResponse): Promise<void> {
    const abort = new AbortController();
    const status = await withCli(abort, async () => {
      if (state.retired) return { loggedIn: false };
      const auth = await authStatus(cli, abort.signal);
      if (auth) version ??= await cliVersion(cli, abort.signal);
      return auth;
    });
    if (!status) return sendJson(res, 502, { error: "claude_failed" });
    sendJson(res, 200, { ok: true, signedIn: status.loggedIn, authMethod: "authMethod" in status ? status.authMethod : undefined, version: version ?? "unknown", box: state.box, tools });
  }

  async function parse(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const arrivedAfter = erasesStarted;
    const parsed = readParseRequest(await readJson(req));
    if (!parsed) return sendJson(res, 400, { error: "bad_request" });
    const abandoned = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abandoned.abort();
    });
    const reply = await turnAt(parsed.at, arrivedAfter, abandoned, () => parseTurn(cli, parsed, abandoned.signal));
    sendJson(res, reply.status, reply.body);
  }

  function writeLegacySession(owner: string | undefined, id: string): boolean {
    try {
      writeDurably(sessionFileFor(sessionFile, owner), id);
      return true;
    } catch (err) {
      diagnostic({ code: "legacy_session_write_failed", error: errorCode(err) });
      return false;
    }
  }

  function legacySession(owner: string | undefined): string | null {
    const file = sessionFileFor(sessionFile, owner);
    try {
      return existsSync(file) ? readFileSync(file, "utf8").trim() || null : null;
    } catch (err) {
      diagnostic({ code: "legacy_session_read_failed", error: errorCode(err) });
      return null;
    }
  }

  async function agent(req: IncomingMessage, res: ServerResponse, once = false, files = false): Promise<void> {
    const arrivedAfter = erasesStarted;
    const parsed = readAgentRequest(await readJson(req), once, files);
    if (!parsed) return sendJson(res, 400, { error: "bad_request" });
    const abandoned = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abandoned.abort();
    });
    const stream = (event: unknown) => {
      if (res.destroyed) return;
      if (!res.headersSent) res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
      res.write(JSON.stringify(event) + "\n");
    };
    const reply = await turnAt(parsed.at, arrivedAfter, abandoned, async () => {
      const owner = parsed.sessionOwner;
      const ownerKey = owner ?? "";
      if (parsed.ephemeral === true) return agentTurn(cli, parsed, abandoned.signal, configDir);
      const before = legacySession(owner);
      // Only a completed clean turn in this process can authorize a resume. A failed run or a restart
      // cannot make an old transcript eligible, even if the CLI left it on disk.
      const eligible = resumableSessions.get(ownerKey);
      resumableSessions.delete(ownerKey);
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const room = boxTools && parsed.takeoverId ? new BoxTakeover(
        () => {
          stream({ type: "takeover", event: "offer" });
          heartbeat = setInterval(() => stream({ type: "ping" }), 15_000);
        },
        (reason) => stream({ type: "takeover", event: "ended", reason }),
      ) : undefined;
      const run = (control?: BoxTakeover) =>
        agentTurn(cli, { ...parsed, session: eligible === parsed.session ? eligible : null }, abandoned.signal, configDir, boxTools, control);
      let result;
      try {
        const ready = room && await room.listen().then(() => room, () => undefined);
        if (ready && parsed.takeoverId) takeover = { id: parsed.takeoverId, room: ready };
        result = await run(ready);
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        takeover = null;
        room?.close();
      }
      if (result.status === 200 && result.body.webOutcome === undefined) {
        const { id } = result.body.session;
        const written = writeLegacySession(owner, id);
        const replaced = [before, unrecordedSessions.get(ownerKey) ?? null].filter((prior): prior is string => prior !== null && prior !== id);
        const deleted = deleteSessionTranscripts(configDir, replaced);
        if (!written && !deleted) return { status: 502, body: { error: "claude_failed" } };
        if (written) unrecordedSessions.delete(ownerKey);
        else unrecordedSessions.set(ownerKey, id);
        resumableSessions.set(ownerKey, id);
      }
      return result;
    });
    if (res.headersSent) {
      stream({ type: "result", status: reply.status, body: reply.body });
      res.end();
    } else if (!res.destroyed) {
      sendJson(res, reply.status, reply.body);
    }
  }

  async function controlBrowser(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readSigninJson(req);
    if (body.kind !== "json" || !isRecord(body.body)) return sendJson(res, 400, { error: "bad_request" });
    const op = takeoverOperation(body.body);
    if (!op) return sendJson(res, 400, { error: "bad_request" });
    const current = takeover;
    if (!current || current.id !== body.body.id || state.erasing || state.retired) return sendJson(res, 404, { error: "not_found" });
    const result = await current.room.operate(op);
    if (takeover !== current && op.kind !== "end") return sendJson(res, 404, { error: "not_found" });
    if (Buffer.isBuffer(result) && op.kind === "frame") {
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" }).end(result);
    } else if (result === true && op.kind !== "frame") {
      res.writeHead(204).end();
    } else {
      sendJson(res, 409, { error: "unavailable" });
    }
  }

  async function erase(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const request = readEraseRequest(await readJson(req));
    if (request === null) return sendJson(res, 400, { error: "bad_request" });
    while (wiping) await wiping;
    if ((request.box !== undefined && request.box !== state.box) || (request.scope === "workspace" && state.retired)) {
      return sendJson(res, 412, { error: "stale" });
    }
    const erasing = {
      ...state,
      floor: Math.max(state.floor, request.epoch),
      erasing: true,
      epochs: true,
      ...(request.scope === "account" ? { retired: true as const } : {}),
    };
    saveState(stateFile, erasing);
    state = erasing;
    erasesStarted += 1;
    if (!(await wipe())) return sendJson(res, 500, { error: "erase_incomplete" });
    console.log(`erased to epoch ${state.floor}`);
    sendJson(res, 200, { box: state.box, floor: state.floor, ...(request.scope === "account" ? { scope: request.scope } : {}) });
  }

  async function signinStart(ticket: SigninTicket, res: ServerResponse): Promise<void> {
    while (wiping) await wiping;
    if (state.erasing || state.retired) return sendJson(res, 412, { error: "stale" });
    if (login?.completing) return sendJson(res, 409, { error: "busy" });
    const at = now();
    for (const [used, expiresAt] of usedTickets) if (expiresAt <= at) usedTickets.delete(used);
    if (usedTickets.has(ticket.value)) return sendJson(res, 409, { error: "used_ticket" });
    usedTickets.set(ticket.value, ticket.expiresAt);
    const started = startLogin(ticket);
    diagnostic({ code: "signin_started" });
    await waitUntil(() => signinUrl(started.output) !== undefined || started.exited, URL_WAIT_MS);
    const url = signinUrl(started.output);
    if (login !== started || url === undefined) {
      if (login === started) stopLogin();
      return sendJson(res, 502, { error: "signin_failed" });
    }
    sendJson(res, 200, { url });
  }

  async function signinCode(ticket: SigninTicket, raw: unknown, res: ServerResponse): Promise<void> {
    if (state.erasing || state.retired) return sendJson(res, 412, { error: "stale" });
    const code = typeof raw === "string" ? raw.trim() : "";
    if (!code || code.length > MAX_CODE_LENGTH || /[\r\n]/.test(code)) return sendJson(res, 400, { error: "bad_code" });
    const pending = login;
    if (!pending || pending.ticket !== ticket.value) return sendJson(res, 409, { error: "no_signin" });
    if (pending.completing) return sendJson(res, 409, { error: "busy" });
    if (now() >= pending.expiresAt) {
      stopLogin();
      return sendJson(res, 409, { error: "no_signin" });
    }
    pending.completing = true;
    try {
      const mark = pending.output.length;
      pending.proc.stdin.write(`${code}\n`);
      // A code the CLI can't read makes it ask again instead of exiting.
      await waitUntil(() => pending.exited || pending.output.includes("Invalid code", mark), CODE_EXIT_WAIT_MS);
      if (!pending.exited) stopClaude(pending.proc);
      await waitUntil(() => pending.exited, KILL_WAIT_MS);
      const abort = new AbortController();
      const signedIn = (await withCli(abort, () => state.retired ? Promise.resolve(null) : authStatus(cli, abort.signal)))?.loggedIn === true;
      diagnostic({ code: "signin_complete", signedIn });
      sendJson(res, 200, { signedIn });
    } finally {
      if (login === pending) stopLogin();
    }
  }

  const withBearer =
    (handler: Handler): Handler =>
    (req, res) =>
      verifyBearer(req.headers.authorization, token) ? handler(req, res) : sendJson(res, 401, { error: "unauthorized" });

  const withTicket =
    (handler: (ticket: SigninTicket, fields: Record<string, unknown>, res: ServerResponse) => Promise<void>): Handler =>
    async (req, res) => {
      const result = await readSigninJson(req);
      if (result.kind !== "json") {
        res.setHeader("connection", "close");
        return result.kind === "too_large" ? sendJson(res, 413, { error: "body_too_large" }) : sendJson(res, 408, { error: "request_timeout" });
      }
      const { body } = result;
      const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
      const ticket = readTicket(fields.ticket, token, now());
      if (!ticket) return sendJson(res, 401, { error: "unauthorized" });
      await handler(ticket, fields, res);
    };

  const routes = new Map<string, Handler>([
    ["GET /health", withBearer((_, res) => health(res))],
    ["POST /parse", withBearer(parse)],
    ["POST /agent", withBearer(agent)],
    ["POST /agent/once", withBearer((req, res) => agent(req, res, true))],
    ["POST /agent/files", withBearer((req, res) => agent(req, res, false, true))],
    ["POST /erase", withBearer(erase)],
    ["POST /takeover", withBearer(controlBrowser)],
    ["GET /signin", (_, res) => void res.writeHead(200, PAGE_HEADERS).end(PAGE)],
    ["POST /signin/start", withTicket((ticket, _, res) => signinStart(ticket, res))],
    ["POST /signin/code", withTicket((ticket, fields, res) => signinCode(ticket, fields.code, res))],
  ]);

  const server = createServer((req, res) => {
    const target = URL.parse(req.url ?? "/", "http://box");
    if (!target) return sendJson(res, 400, { error: "bad_request" });
    const handler = routes.get(`${req.method} ${target.pathname}`);
    if (!handler) return sendJson(res, 404, { error: "not_found" });
    Promise.resolve().then(() => handler(req, res)).catch(() => {
      diagnostic({ code: "route_failed" });
      if (!res.headersSent) sendJson(res, 500, { error: "internal" });
    });
  });
  server.on("close", stopLogin);
  return server;
}
