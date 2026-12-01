import { z } from "zod";
import { readBody } from "../body";
import type { KeySecrets } from "../access/key";
import type { Env } from "../config";

export const OAuthProvider = z.enum(["google", "microsoft"]);
export const OAuthKind = z.enum(["mail", "calendar"]);
export type OAuthProvider = z.infer<typeof OAuthProvider>;
export type OAuthKind = z.infer<typeof OAuthKind>;

const definitions = {
  google: {
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    profile: "https://gmail.googleapis.com/gmail/v1/users/me/profile",
    calendar: ["https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/calendar.freebusy"],
    mail: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"],
  },
  microsoft: {
    authorize: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    token: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    profile: "https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName",
    calendar: ["Calendars.ReadWrite"],
    mail: ["Mail.Read", "Mail.Send", "User.Read"],
  },
} as const;

export type OAuthConfig = {
  readonly provider: OAuthProvider; readonly kind: OAuthKind;
  readonly clientId: string; readonly clientSecret: string; readonly redirect: string;
};

export function oauthConfig(env: Env, publicUrl: string, provider: OAuthProvider, kind: OAuthKind): OAuthConfig | null {
  const address = URL.parse(publicUrl);
  const clientId = provider === "google" ? env.GOOGLE_ACCOUNTS_CLIENT_ID : env.MICROSOFT_ACCOUNTS_CLIENT_ID;
  const clientSecret = provider === "google" ? env.GOOGLE_ACCOUNTS_CLIENT_SECRET : env.MICROSOFT_ACCOUNTS_CLIENT_SECRET;
  if (!clientId || !clientSecret || address?.protocol !== "https:") return null;
  return { provider, kind, clientId, clientSecret, redirect: new URL(`/accounts/oauth/${provider}/${kind}`, address).href };
}

const utf8 = new TextEncoder();
const b64url = (bytes: ArrayBufferLike) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
export const newBrowserBinding = () => b64url(crypto.getRandomValues(new Uint8Array(24)).buffer);

export function oauthTicketSecrets(secrets: KeySecrets, provider: OAuthProvider, kind: OAuthKind, browser: string): KeySecrets {
  const scope = (secret: string) => `account oauth state v1:${provider}:${kind}:${browser}:${secret}`;
  return { current: scope(secrets.current), previous: secrets.previous === null ? null : scope(secrets.previous) };
}

export async function oauthVerifier(state: string, browser: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", utf8.encode(`account oauth verifier v1:${browser}:${state}`)));
}

function scopes(config: OAuthConfig): readonly string[] {
  const required = definitions[config.provider][config.kind];
  return config.provider === "microsoft" ? ["offline_access", ...required] : required;
}

export async function authorizationUrl(config: OAuthConfig, state: string, verifier: string): Promise<string> {
  const url = new URL(definitions[config.provider].authorize);
  url.search = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.redirect, response_type: "code",
    scope: scopes(config).join(" "), state, code_challenge_method: "S256",
    code_challenge: b64url(await crypto.subtle.digest("SHA-256", utf8.encode(verifier))),
    ...(config.provider === "google" ? { access_type: "offline", prompt: "consent" } : { prompt: "select_account" }),
  }).toString();
  return url.href;
}

const tokenString = z.string().min(1).max(16384).regex(/^[A-Za-z0-9._~+/=-]+$/);
const tokenResponse = z.object({
  access_token: tokenString, refresh_token: tokenString.optional(), token_type: z.string().regex(/^bearer$/i),
  scope: z.string().max(4096).optional(), expires_in: z.number().int().min(1).max(86_400),
});
export const OAuthGrant = z.strictObject({ access: tokenString, refresh: tokenString, expires: z.number().int().positive() });
export type OAuthGrant = z.infer<typeof OAuthGrant>;

export async function oauthToken(input: {
  config: OAuthConfig; fetch: typeof fetch; now: number; signal: AbortSignal;
} & ({ exchange: { code: string; verifier: string } } | { refresh: string })): Promise<OAuthGrant | null> {
  const { config, now, signal } = input;
  const payload = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret });
  if ("exchange" in input) {
    payload.set("grant_type", "authorization_code");
    payload.set("code", input.exchange.code);
    payload.set("code_verifier", input.exchange.verifier);
    payload.set("redirect_uri", config.redirect);
  } else {
    payload.set("grant_type", "refresh_token");
    payload.set("refresh_token", input.refresh);
    if (config.provider === "microsoft") payload.set("scope", scopes(config).join(" "));
  }
  try {
    const reply = await input.fetch(definitions[config.provider].token, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: payload.toString(),
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    const bytes = await readBody(reply.body, 64_000);
    if (!reply.ok || bytes === null) return null;
    const token = tokenResponse.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    if (!token.success) return null;
    const { access_token, refresh_token, expires_in, scope } = token.data;
    const refresh = refresh_token ?? ("refresh" in input ? input.refresh : null);
    const granted = scope === undefined ? null : new Set(scope.toLowerCase().split(/\s+/).map((entry) => entry.replace(/^https:\/\/graph\.microsoft\.com\//, "")));
    if (!refresh || (granted !== null && !definitions[config.provider][config.kind].every((entry) => granted.has(entry.toLowerCase())))) return null;
    return { access: access_token, refresh, expires: now + expires_in * 1000 };
  } catch {
    return null;
  }
}

export async function oauthMailAddress(config: OAuthConfig, grant: OAuthGrant, fetcher: typeof fetch, signal: AbortSignal): Promise<string | null> {
  const shape = z.object({
    emailAddress: z.email().max(254).optional(), mail: z.email().max(254).nullish(), userPrincipalName: z.email().max(254).optional(),
  });
  try {
    const response = await fetcher(definitions[config.provider].profile, {
      headers: { authorization: `Bearer ${grant.access}` }, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
    });
    const bytes = await readBody(response.body, 16384);
    if (!response.ok || bytes === null) return null;
    const parsed = shape.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    if (!parsed.success) return null;
    return config.provider === "google" ? parsed.data.emailAddress ?? null : parsed.data.mail ?? parsed.data.userPrincipalName ?? null;
  } catch {
    return null;
  }
}
