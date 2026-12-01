import { diagnostic } from "./diagnostics";
import { z } from "zod";
import chatPage from "../dev/chat.html";
import keyPage from "./access/page.html";
import accountsPage from "./connectors/page.html";
import { readTicket } from "./access/key";
import { ConnectionChange, ConnectionForm, connectionTicketSecrets } from "./connectors/connections";
import { newBrowserBinding, oauthConfig, OAuthKind, OAuthProvider, oauthTicketSecrets, oauthVerifier } from "./connectors/oauth";
import type { KeysConfig } from "./access/access";
import { EXPORT_PATH } from "./agent/export";
import { attachmentResponse, downloadApproval, DownloadInput, FILE_HEADERS, readAttachmentToken } from "./agent/attachment";
import downloadPage from "./agent/download.html";
import browserPage from "./agent/browser.html";
import { BROWSER_HEADERS, BROWSER_PATH, browserCommand, browserOrigin, browserViewer } from "./agent/browser-takeover";
import { withoutSecrets } from "./agent/inbound";
import { boundedRequestBody } from "./body";
import { PROVIDER_IDS, PROVIDERS } from "./model/providers";
import { NOTICES } from "./notices";
import { CANCEL_PATH, DONE_PATH, parseEvent, verifySignature } from "./billing/stripe";
import { makeChannels, tellOperator } from "./channels/channel";
import { devIdentity } from "./channels/dev";
import { lineQuota } from "./channels/line";
import { privacyPage } from "./privacy";
import { loadConfig, type Config, type Env } from "./config";
import { CHANNEL_IDS, parseWakeupKey, personAgentKey, type AgentKey, type ChannelId, type EpochMs } from "./domain";
import { d1Ledger, type Ledger } from "./ledger/ledger";
import { pruneRemovals } from "./ledger/removal";
import { LINE_QUOTA, alertsDue, quotaAlert, type LineQuotaKind, type QuotaReading } from "./policy/quota";
import { utcMonth } from "./policy/time";

export { Agent } from "./agent/agent";

const WEBHOOK = new RegExp(`^/webhook/(${CHANNEL_IDS.join("|")})$`);
const isChannelId = (s: string): s is ChannelId => CHANNEL_IDS.some((id) => id === s);

const DONE_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Giraffes</title><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">
<p>All done. You can go back to the chat.</p></body></html>`;

const CANCEL_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Checkout canceled · Giraffes</title><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">
<h1>Checkout canceled</h1><p>You weren't charged for this checkout. You can go back to the chat.</p></body></html>`;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await routeRequest(req, env);
    } catch {
      diagnostic("request_failed");
      return new Response("internal error", { status: 500 });
    }
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await pruneRemovals(env.LEDGER, controller.scheduledTime as EpochMs).catch(() => diagnostic("removal_prune_failed"));
    try {
      const config = loadConfig(env);
      if (config.line) await checkLineQuota(config, config.line.accessToken, env, controller.scheduledTime as EpochMs);
    } catch {
      diagnostic("line_quota_unavailable");
      throw new Error("LINE quota check failed");
    }
  },
} satisfies ExportedHandler<Env>;

async function routeRequest(req: Request, env: Env): Promise<Response> {
  const config = loadConfig(env);
  const url = new URL(req.url);

  const channel = req.method === "POST" ? url.pathname.match(WEBHOOK)?.[1] : undefined;
  if (channel !== undefined && isChannelId(channel)) {
    const adapter = makeChannels(config)[channel];
    const received = await adapter.receive(req);
    if (received.kind === "rejected") return new Response(null, { status: received.status });
    const queued = await Promise.all(received.envelopes.map((e) => {
      const agent = agentStub(env, e.agent);
      const browser = e.event.kind === "message" ? browserCommand(e.event.text) : null;
      if (browser && e.event.kind === "message") return e.event.edited ? "stale" : agent.browserCommand(e.agent, browser);
      const approval = channel === "line" && e.event.kind === "message" ? downloadApproval(e.event.text) : null;
      return approval ? agent.approveAttachment(approval.id, approval.nonce) : agent.enqueue(withoutSecrets(e));
    }));
    return queued.includes("unavailable") ? new Response(null, { status: 503 }) : new Response("ok");
  }

  const browser = BROWSER_PATH.exec(url.pathname);
  if (browser) return browserRequest(req, url, env, config, browser[1]);

  if (url.pathname === "/file" || url.pathname.startsWith("/file/image/")) {
    return fileRequest(req, url, env, config.removalSecret);
  }

  if (req.method === "GET" && url.pathname.startsWith("/export/")) {
    const match = url.pathname.match(EXPORT_PATH);
    const person = match && exportPerson(match[1]);
    const file = match && person ? await agentStub(env, person).readExport(match[2]) : null;
    const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
    if (!file) return new Response("not found", { status: 404, headers });
    return new Response(file.payload, {
      headers: {
        ...headers,
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="${file.fileName}"`,
        "x-content-type-options": "nosniff",
      },
    });
  }

  if (config.keys.on && url.pathname === "/key") {
    if (req.method === "GET") return new Response(KEY_PAGE, { headers: KEY_PAGE_HEADERS });
    if (req.method === "POST") return keyForm(req, env, config.keys);
  }

  if (config.keys.on && url.pathname === "/accounts") {
    if (req.method === "GET") return new Response(accountsPage, { headers: KEY_PAGE_HEADERS });
    if (req.method === "POST") return accountForm(req, env, config.keys);
  }
  if (env.CONNECTED_ACCOUNTS === "1" && config.keys.on && req.method === "GET" && url.pathname.startsWith("/accounts/oauth/")) {
    return accountOAuthCallback(req, url, env, config.keys);
  }

  if (req.method === "GET" && url.pathname === "/privacy") return new Response(privacyPage(config.privacy), { headers: { "content-type": "text/html; charset=utf-8" } });

  if (config.billing.on) {
    if (req.method === "POST" && url.pathname === "/webhook/stripe") return stripeWebhook(req, env, config.billing);
    if (req.method === "GET" && url.pathname === DONE_PATH) return new Response(DONE_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    if (req.method === "GET" && url.pathname === CANCEL_PATH) return new Response(CANCEL_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
  }

  if (config.devMode && req.method === "GET") {
    if (url.pathname === "/dev") return new Response(chatPage, { headers: { "content-type": "text/html; charset=utf-8" } });
    if (url.pathname === "/dev/transcript") return transcript(env, url);
  }
  if (config.devMode && config.model.backend === "scripted" && req.method === "POST" && url.pathname === "/dev/script") return script(req, env);
  if (config.devMode && config.model.backend === "scripted" && req.method === "POST" && url.pathname === "/dev/release") return release(req, env);
  if (config.devMode && config.model.backend === "scripted" && req.method === "POST" && url.pathname === "/dev/forget") return forget(req, env);
  if (config.devMode && req.method === "POST" && url.pathname === "/dev/remove") return remove(req, env);
  if (config.devMode && req.method === "POST" && url.pathname === "/dev/readmit") return readmit(req, env);
  if (config.devMode && req.method === "POST" && url.pathname === "/dev/fire") return fire(req, env);
  return new Response("not found", { status: 404 });
}

async function browserRequest(req: Request, url: URL, env: Env, config: Config, owner: string): Promise<Response> {
  const origin = browserOrigin(config.publicUrl, config.devMode);
  const missing = () => new Response(null, { status: 404, headers: BROWSER_HEADERS });
  if (origin !== url.origin) return missing();
  if (req.method === "GET") {
    return new Response(browserPage, {
      headers: {
        ...BROWSER_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
      },
    });
  }
  if (req.method !== "POST" || req.headers.get("origin") !== origin || req.headers.get("content-type") !== "application/json") return missing();
  const bytes = await boundedRequestBody(req, 4096);
  if (!bytes) return new Response(null, { status: 413, headers: BROWSER_HEADERS });
  let body: unknown;
  let id: DurableObjectId;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
    id = env.AGENT.idFromString(owner);
  } catch {
    return missing();
  }
  return env.AGENT.get(id).browserView(body, browserViewer(req.headers.get("cookie") ?? ""), url.pathname, url.protocol === "https:");
}

async function fileRequest(req: Request, url: URL, env: Env, secret: string | null): Promise<Response> {
  const missing = () => new Response("not found", { status: 404, headers: FILE_HEADERS });
  if (!secret) return missing();
  if (req.method === "GET" && url.pathname === "/file") {
    return new Response(downloadPage, {
      headers: { ...FILE_HEADERS, "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'" },
    });
  }
  const now = Date.now() as EpochMs;
  if (req.method === "GET" && url.pathname.startsWith("/file/image/")) {
    const access = await readAttachmentToken(url.pathname.slice("/file/image/".length), secret, "image", now);
    const file = access && await env.AGENT.get(env.AGENT.idFromString(access.owner)).readAttachmentImage(access.id);
    return file ? attachmentResponse(file, true) : missing();
  }
  if (req.method === "POST" && url.pathname === "/file") {
    const body = await boundedRequestBody(req, 1024);
    if (!body) return missing();
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return missing();
    }
    const input = DownloadInput.safeParse(value);
    if (!input.success) return missing();
    const access = await readAttachmentToken(input.data.token, secret, "download", now);
    const file = access && await env.AGENT.get(env.AGENT.idFromString(access.owner)).downloadAttachment(access.id, input.data.nonce);
    return file ? attachmentResponse(file, false) : missing();
  }
  return missing();
}

function exportPerson(encoded: string): AgentKey | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  const [, channel, channelUserId] = decoded.match(/^p:(line|telegram|dev):([^:\s]+)$/) ?? [];
  return channel !== undefined && isChannelId(channel) ? personAgentKey({ channel, channelUserId }) : null;
}

async function checkLineQuota(config: Config, accessToken: string, env: Env, now: EpochMs): Promise<void> {
  const ledger = d1Ledger(env.LEDGER);
  const month = utcMonth(now);
  const checks = await Promise.allSettled([
    lineQuota(accessToken).then(async (quota) => {
      const reading = { at: now, month, ...quota };
      await ledger.recordLineQuota(reading);
      await alertLineQuota(config, ledger, "push", reading);
    }),
    ledger.lineReplyCount(month).then((used) => alertLineQuota(config, ledger, "reply", { at: now, month, limit: LINE_QUOTA.freeReplies, used })),
  ]);
  if (checks.some((check) => check.status === "rejected")) throw new Error("LINE quota check failed");
}

async function alertLineQuota(config: Config, ledger: Ledger, kind: LineQuotaKind, reading: QuotaReading): Promise<void> {
  for (const percent of alertsDue(reading, await ledger.lineQuotaAlerts(kind, reading.month))) {
    const text = quotaAlert(kind, reading, percent);
    const via = config.operatorChat === null ? "log" : await tellOperator(makeChannels(config), config.operatorChat, text, reading.at);
    if (via === "log") diagnostic(kind === "reply" ? "line_reply_quota" : "line_quota", percent);
    if (via !== null) await ledger.lineQuotaAlerted(kind, reading.month, percent, via, reading.at);
  }
}

const KEY_PAGE = keyPage.replace(
  "__DATA__",
  JSON.stringify({
    providers: PROVIDER_IDS.map((id) => ({
      id,
      label: PROVIDERS[id].label,
      models: Object.entries(PROVIDERS[id].models).map(([model, m]) => ({ id: model, name: m.name, pick: m.pick })),
      custom: PROVIDERS[id].baseUrl === null,
      signup: PROVIDERS[id].signup,
    })),
    text: { en: NOTICES.en.keyPage, th: NOTICES.th.keyPage },
  }).replaceAll("<", "\\u003c"),
);

const KEY_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const MAX_KEY_FORM_BYTES = 4096;
const KeyForm = z.object({
  ticket: z.string().max(300),
  provider: z.string().max(40),
  model: z.string().max(200),
  baseUrl: z.string().max(300),
  key: z.string().max(600),
});

async function keyForm(req: Request, env: Env, keys: Extract<KeysConfig, { on: true }>): Promise<Response> {
  const body = await boundedRequestBody(req, MAX_KEY_FORM_BYTES);
  if (body === null) return Response.json({ ok: false, error: "bad_form" }, { status: 413 });
  let raw: unknown = null;
  try {
    raw = JSON.parse(new TextDecoder().decode(body));
  } catch {}
  const form = KeyForm.safeParse(raw);
  if (!form.success) return Response.json({ ok: false, error: "bad_form" }, { status: 400 });
  const ticket = await readTicket(keys.secrets, form.data.ticket, Date.now() as EpochMs);
  if (!ticket) return Response.json({ ok: false, error: "expired" }, { status: 401 });
  const { ticket: _, ...fields } = form.data;
  const result = await env.AGENT.get(env.AGENT.idFromString(ticket.doId)).connectKey(ticket.nonceHash, fields);
  return Response.json(result, { status: result.ok ? 200 : 422 });
}

const AccountForm = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list"), ticket: z.string().max(300) }),
  z.strictObject({ kind: z.literal("add"), ticket: z.string().max(300), form: ConnectionForm }),
  z.strictObject({ kind: z.literal("change"), ticket: z.string().max(300), id: z.uuid(), change: ConnectionChange }),
  z.strictObject({ kind: z.literal("oauth"), ticket: z.string().max(300), provider: OAuthProvider, accountKind: OAuthKind }),
]);

const oauthCookie = "__Secure-giraffe-oauth";
const cookie = (value: string, seconds: number) => `${oauthCookie}=${value}; Max-Age=${seconds}; Path=/accounts/oauth; HttpOnly; Secure; SameSite=Lax`;

async function accountForm(req: Request, env: Env, keys: Extract<KeysConfig, { on: true }>): Promise<Response> {
  const respond = (value: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(value, {
    status, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", ...headers },
  });
  const bytes = await boundedRequestBody(req, 6000);
  if (bytes === null) return respond({ ok: false }, 413);
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder().decode(bytes)); } catch { return respond({ ok: false }, 400); }
  const body = AccountForm.safeParse(raw);
  if (!body.success) return respond({ ok: false }, 400);
  const ticket = await readTicket(connectionTicketSecrets(keys.secrets), body.data.ticket, Date.now() as EpochMs);
  if (!ticket) return respond({ ok: false }, 401);
  const stub = env.AGENT.get(env.AGENT.idFromString(ticket.doId));
  if (body.data.kind === "list") {
    const accounts = await stub.connectedAccounts(ticket.nonceHash);
    const on = env.CONNECTED_ACCOUNTS === "1";
    const oauth = !on ? [] : OAuthProvider.options.flatMap((provider) => OAuthKind.options.flatMap((accountKind) =>
      oauthConfig(env, keys.publicUrl, provider, accountKind) ? [{ provider, accountKind }] : []));
    return accounts === null ? respond({ ok: false }, 401) : respond({ ok: true, accounts, oauth, on });
  }
  if (body.data.kind === "oauth") {
    const browser = newBrowserBinding();
    const url = await stub.startAccountOAuth(ticket.nonceHash, body.data.provider, body.data.accountKind, browser);
    return url ? respond({ ok: true, url }, 200, { "set-cookie": cookie(browser, 15 * 60) }) : respond({ ok: false }, 422);
  }
  const ok = body.data.kind === "add"
    ? await stub.connectAccount(ticket.nonceHash, body.data.form)
    : await stub.changeConnectedAccount(ticket.nonceHash, body.data.id, body.data.change);
  return respond({ ok }, ok ? 200 : 422);
}

async function accountOAuthCallback(req: Request, url: URL, env: Env, keys: Extract<KeysConfig, { on: true }>): Promise<Response> {
  const completion = url.pathname === "/accounts/oauth/complete";
  if (completion) {
    const ok = url.searchParams.get("saved") === "1";
    const page = ok ? "<p>Account connected. You can return to chat.</p>" : "<p>Could not connect. Open a fresh link from chat and try again.</p>";
    return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mail and calendar</title>${page}</html>`, { headers: KEY_PAGE_HEADERS });
  }
  const parts = /^\/accounts\/oauth\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  const provider = OAuthProvider.safeParse(parts?.[1]);
  const kind = OAuthKind.safeParse(parts?.[2]);
  const browser = req.headers.get("cookie")?.match(/(?:^|;\s*)__Secure-giraffe-oauth=([A-Za-z0-9_-]{32})(?:;|$)/)?.[1];
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  let saved = false;
  if (provider.success && kind.success && browser && state && code && code.length <= 4096 && !url.searchParams.has("error")) {
    const ticket = await readTicket(oauthTicketSecrets(keys.secrets, provider.data, kind.data, browser), state, Date.now() as EpochMs);
    if (ticket) {
      const stub = env.AGENT.get(env.AGENT.idFromString(ticket.doId));
      saved = await stub.finishAccountOAuth(ticket.nonceHash, provider.data, kind.data, code, await oauthVerifier(state, browser));
    }
  }
  return new Response(null, { status: 303, headers: { location: `/accounts/oauth/complete?saved=${saved ? 1 : 0}`,
    "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": cookie("", 0) } });
}

export function agentStub(env: Env, key: AgentKey) {
  return env.AGENT.get(env.AGENT.idFromName(key));
}

async function stripeWebhook(req: Request, env: Env, billing: Extract<Config["billing"], { on: true }>): Promise<Response> {
  const payload = await req.text();
  if (!(await verifySignature(payload, req.headers.get("stripe-signature"), billing.stripe.webhookSecret, Date.now() as EpochMs))) {
    return new Response("bad signature", { status: 400 });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return new Response("bad json", { status: 400 });
  }
  const parsed = parseEvent(raw);
  switch (parsed.kind) {
    case "invalid":
      diagnostic("stripe_event_rejected");
      return new Response(parsed.reason, { status: 400 });
    case "ignored":
      return new Response(`ignored: ${parsed.reason}`);
    case "event": {
      const result = await agentStub(env, parsed.event.owner).billingEvent(parsed.event);
      return new Response(result, { status: result === "failed" ? 500 : 200 });
    }
  }
}

const Script = z.object({ user: z.string(), turns: z.array(z.unknown()), compaction: z.array(z.unknown()).default([]) });

async function script(req: Request, env: Env): Promise<Response> {
  const body = Script.safeParse(await req.json().catch(() => null));
  const identity = body.success ? devIdentity(body.data.user) : null;
  if (!body.success || !identity) return new Response("body must be {user, turns, compaction?}", { status: 400 });
  await agentStub(env, personAgentKey(identity)).script(body.data.turns, body.data.compaction);
  return new Response("ok");
}

const DevUser = z.object({ user: z.string() });

async function release(req: Request, env: Env): Promise<Response> {
  const body = DevUser.safeParse(await req.json().catch(() => null));
  const identity = body.success ? devIdentity(body.data.user) : null;
  if (!identity) return new Response("body must be {user}", { status: 400 });
  await agentStub(env, personAgentKey(identity)).releaseScript();
  return new Response("ok");
}

const DevForget = z.object({ user: z.string(), op: z.string().optional() });

/** Dev only: without `op`, opens a forget at the time of the request; with it, ends that forget. */
async function forget(req: Request, env: Env): Promise<Response> {
  const body = DevForget.safeParse(await req.json().catch(() => null));
  const identity = body.success ? devIdentity(body.data.user) : null;
  if (!body.success || !identity) return new Response("body must be {user, op?}", { status: 400 });
  const stub = agentStub(env, personAgentKey(identity));
  if (body.data.op === undefined) return Response.json(await stub.beginForget({ at: Date.now() as EpochMs, seq: null }));
  return Response.json({ ended: await stub.endForget(body.data.op) });
}

const Fire = z.object({ user: z.string(), key: z.string(), watch: z.boolean().optional() });

async function fire(req: Request, env: Env): Promise<Response> {
  const body = Fire.safeParse(await req.json().catch(() => null));
  const identity = body.success ? devIdentity(body.data.user) : null;
  const key = body.success ? parseWakeupKey(body.data.key) : null;
  if (!body.success || !identity || !key) return new Response("body must be {user, key, watch?}", { status: 400 });
  const fired = await agentStub(env, personAgentKey(identity)).fireNow(key, body.data.watch);
  return fired ? new Response("ok") : new Response("no pending timer with that key", { status: 404 });
}

const Removal = z.object({ agent: z.string().regex(/^p:(line|telegram|dev):[^:]+$/) });

async function remove(req: Request, env: Env): Promise<Response> {
  const body = Removal.safeParse(await req.json().catch(() => null));
  if (!body.success) return new Response("body must be {agent: p:<channel>:<id>}", { status: 400 });
  await agentStub(env, body.data.agent as AgentKey).remove();
  return new Response("ok");
}

async function readmit(req: Request, env: Env): Promise<Response> {
  const body = Removal.safeParse(await req.json().catch(() => null));
  if (!body.success) return new Response("body must be {agent: p:<channel>:<id>}", { status: 400 });
  const agent = body.data.agent as AgentKey;
  const outcome = await agentStub(env, agent).readmit(agent);
  if (outcome === "no-secret") return new Response("REMOVAL_MARK_SECRET is not set, so a kept removal can't be found to clear", { status: 503 });
  return outcome === "readmitted"
    ? new Response("ok")
    : new Response("their account erase is still running; try again when it ends", { status: 409 });
}

async function transcript(env: Env, url: URL): Promise<Response> {
  const identity = devIdentity(url.searchParams.get("user") ?? "");
  if (!identity) return new Response("user must match [A-Za-z0-9_-]{1,64}", { status: 400 });
  return Response.json(await agentStub(env, personAgentKey(identity)).snapshot());
}
