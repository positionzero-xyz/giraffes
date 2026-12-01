import { expect, test } from "vitest";
import { issueTicket, readTicket } from "../src/access/key";
import type { EpochMs } from "../src/domain";
import { authorizationUrl, newBrowserBinding, oauthMailAddress, oauthTicketSecrets, oauthToken, oauthVerifier, type OAuthConfig } from "../src/connectors/oauth";

const now = 1_800_000_000_000 as EpochMs;
const config: OAuthConfig = {
  provider: "google", kind: "mail", clientId: "fixture-client",
  clientSecret: "fixture-client-secret", redirect: "https://app.example.test/accounts/oauth/google/mail",
};
const grant = {
  access_token: "fixture-access-value", refresh_token: "fixture-refresh-value", expires_in: 3600, token_type: "Bearer",
  scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
};

test("account sign-in binds the state and PKCE to the same browser, provider and capability", async () => {
  const keys = { current: "fixture-signer-value", previous: null };
  const browser = newBrowserBinding();
  const matching = oauthTicketSecrets(keys, "google", "mail", browser);
  const state = await issueTicket(matching.current, "0".repeat(64), (now + 900_000) as EpochMs);
  const verifier = await oauthVerifier(state.token, browser);
  const url = new URL(await authorizationUrl(config, state.token, verifier));
  expect(url.origin).toBe("https://accounts.google.com");
  expect(url.searchParams.get("state")).toBe(state.token);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("code_challenge")).not.toBe(verifier);
  expect(url.searchParams.get("access_type")).toBe("offline");
  expect(url.href).not.toContain(config.clientSecret);
  expect(await readTicket(matching, state.token, now)).toMatchObject({ nonceHash: state.nonceHash });
  for (const wrong of [
    oauthTicketSecrets(keys, "google", "mail", newBrowserBinding()),
    oauthTicketSecrets(keys, "microsoft", "mail", browser),
    oauthTicketSecrets(keys, "google", "calendar", browser),
  ]) expect(await readTicket(wrong, state.token, now)).toBeNull();
});

test("code exchange uses the registered redirect and discards incomplete grants", async () => {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const build = (reply: unknown): typeof fetch => async (url, init) => {
    seen.push({ url: String(url), init });
    return Response.json(reply);
  };
  const exchange = { code: "fixture-auth-code", verifier: "fixture-pkce-verifier" };
  const signal = AbortSignal.timeout(1000);
  const token = await oauthToken({ config, signal, now, fetch: build(grant), exchange });
  expect(seen[0]?.url).toBe("https://oauth2.googleapis.com/token");
  const form = new URLSearchParams(String(seen[0]?.init?.body));
  expect(form.get("code")).toBe(exchange.code);
  expect(form.get("code_verifier")).toBe(exchange.verifier);
  expect(form.get("redirect_uri")).toBe(config.redirect);
  expect(token).toEqual({ access: grant.access_token, refresh: grant.refresh_token, expires: now + 3_600_000 });
  expect(await oauthToken({ config, signal, now, fetch: build({ ...grant, refresh_token: undefined }), exchange })).toBeNull();
  expect(await oauthToken({ config, signal, now, fetch: build({ ...grant, scope: "https://www.googleapis.com/auth/gmail.readonly" }), exchange })).toBeNull();
});

test("a refresh preserves an omitted refresh token and adopts a rotated token", async () => {
  const signal = AbortSignal.timeout(1000);
  for (const replacement of [undefined, "fixture-rotated-refresh"]) {
    const fetcher: typeof fetch = async (url, init) => {
      expect(String(url)).toBe("https://oauth2.googleapis.com/token");
      const form = new URLSearchParams(String(init?.body));
      expect(form.get("grant_type")).toBe("refresh_token");
      expect(form.get("refresh_token")).toBe(grant.refresh_token);
      return Response.json({ ...grant, refresh_token: replacement });
    };
    expect(await oauthToken({ config, now, signal, refresh: grant.refresh_token, fetch: fetcher })).toMatchObject({
      refresh: replacement ?? grant.refresh_token,
    });
  }
});

test("mail identity comes from the authenticated profile", async () => {
  const signal = AbortSignal.timeout(1000);
  const tokens = { access: grant.access_token, refresh: grant.refresh_token, expires: now };
  const fetcher: typeof fetch = async (url, init) => {
    expect(new URL(String(url)).origin).toBe("https://gmail.googleapis.com");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${tokens.access}`);
    expect(init?.redirect).toBe("error");
    return Response.json({ emailAddress: "person@example.test" });
  };
  expect(await oauthMailAddress(config, tokens, fetcher, signal)).toBe("person@example.test");
});
