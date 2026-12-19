import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_SCOPES, type PluginConfig } from "./config.ts";
import { createOAuthManager, ETSY_TOKEN_ENDPOINT, ETSY_USERS_ME_ENDPOINT } from "./oauth.ts";
import { createTokenStore } from "./token-store.ts";

function makeConfig(tokenFile: string): PluginConfig {
  return {
    apiKey: "test_keystring",
    sharedSecret: "test_shared_secret",
    redirectUri: "https://example.com/etsy/callback",
    shopId: null,
    tokenFile,
    scopes: [...DEFAULT_SCOPES],
  };
}

test("PKCE S256 start + complete validates state, verifies code_verifier, and leaks no secrets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "etsy-oauth-"));
  try {
    const tokenFile = join(dir, "tokens.json");
    let capturedVerifier = "";
    let capturedApiKeyHeader = "";

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === ETSY_TOKEN_ENDPOINT) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        assert.equal(params.get("grant_type"), "authorization_code");
        assert.equal(params.get("client_id"), "test_keystring");
        assert.equal(params.get("code"), "auth_code_xyz");
        capturedVerifier = params.get("code_verifier") ?? "";
        return new Response(
          JSON.stringify({
            access_token: "112233.access_tok_1",
            refresh_token: "112233.refresh_tok_1",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "shops_r listings_r listings_w",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === ETSY_USERS_ME_ENDPOINT) {
        const headers = init?.headers as Record<string, string>;
        capturedApiKeyHeader = headers["x-api-key"];
        assert.equal(headers.Authorization, "Bearer 112233.access_tok_1");
        return new Response(JSON.stringify({ user_id: 112233, shop_id: 554433 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const oauth = createOAuthManager(makeConfig(tokenFile), {
      fetchImpl: mockFetch,
      now: () => 1_700_000_000_000,
    });

    const start = oauth.startAuth();
    const parsedUrl = new URL(start.authUrl);
    assert.equal(parsedUrl.origin + parsedUrl.pathname, "https://www.etsy.com/oauth/connect");
    assert.equal(parsedUrl.searchParams.get("code_challenge_method"), "S256");
    const challenge = parsedUrl.searchParams.get("code_challenge")!;
    assert.ok(challenge.length >= 43);

    // Ensure no secrets leaked in startAuth or getStatus
    const startJson = JSON.stringify(start);
    assert.ok(!startJson.includes("test_shared_secret"));

    // Reject state mismatch
    await assert.rejects(
      () =>
        oauth.completeAuth({
          redirectUrl: "https://example.com/etsy/callback?code=auth_code_xyz&state=wrong_state",
        }),
      /state mismatch/i,
    );

    // Complete with valid redirect URL
    const done = await oauth.completeAuth({
      redirectUrl: `https://example.com/etsy/callback?code=auth_code_xyz&state=${start.state}`,
    });

    const expectedChallenge = createHash("sha256")
      .update(capturedVerifier)
      .digest("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
    assert.equal(expectedChallenge, challenge);
    assert.equal(capturedApiKeyHeader, "test_keystring:test_shared_secret");
    assert.equal(done.ok, true);
    assert.equal(done.status.ready, true);
    assert.equal(done.status.userId, 112233);
    assert.equal(done.status.shopId, 554433);

    // Ensure no tokens/secrets leaked in status
    const statusJson = JSON.stringify(done.status);
    assert.ok(!statusJson.includes("access_tok_1"));
    assert.ok(!statusJson.includes("refresh_tok_1"));
    assert.ok(!statusJson.includes("test_shared_secret"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("single-flight mutex rotates refresh token once under concurrent expired requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "etsy-refresh-"));
  try {
    const tokenFile = join(dir, "tokens.json");
    const store = createTokenStore(tokenFile);
    let currentTime = 1_700_000_000_000;

    // Store an almost-expired token (within 60s buffer)
    store.save({
      access_token: "112233.old_access",
      refresh_token: "112233.old_refresh",
      expiry_date: currentTime + 30_000,
      scope: "shops_r listings_r",
      token_type: "Bearer",
      user_id: 112233,
      shop_id: 554433,
    });

    let refreshCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      assert.equal(String(input), ETSY_TOKEN_ENDPOINT);
      refreshCalls += 1;
      const params = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(params.get("grant_type"), "refresh_token");
      assert.equal(params.get("refresh_token"), "112233.old_refresh");
      // Simulate network latency to ensure concurrent callers wait on the mutex
      await new Promise((r) => setTimeout(r, 30));
      return new Response(
        JSON.stringify({
          access_token: "112233.new_access",
          refresh_token: "112233.rotated_refresh_2",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "shops_r listings_r",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const oauth = createOAuthManager(makeConfig(tokenFile), {
      fetchImpl: mockFetch,
      tokenStore: store,
      now: () => currentTime,
    });

    const results = await Promise.all([
      oauth.getValidAccessToken(),
      oauth.getValidAccessToken(),
      oauth.getValidAccessToken(),
      oauth.getValidAccessToken(),
      oauth.getValidAccessToken(),
    ]);

    assert.equal(refreshCalls, 1, "Expected exactly 1 refresh call across 5 concurrent callers");
    assert.deepEqual(results, [
      "112233.new_access",
      "112233.new_access",
      "112233.new_access",
      "112233.new_access",
      "112233.new_access",
    ]);

    // Verify rotated refresh token was persisted atomically
    const saved = store.load();
    assert.equal(saved?.refresh_token, "112233.rotated_refresh_2");
    assert.equal(saved?.access_token, "112233.new_access");
    assert.equal(saved?.shop_id, 554433);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("etsy_auth_complete rejects missing, empty, or mismatched OAuth state without exchanging tokens, and a valid retry still succeeds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "etsy-state-"));
  try {
    const tokenFile = join(dir, "tokens.json");
    let tokenCalls = 0;
    let meCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === ETSY_TOKEN_ENDPOINT) {
        tokenCalls += 1;
        return new Response(
          JSON.stringify({
            access_token: "112233.access_tok_state",
            refresh_token: "112233.refresh_tok_state",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "shops_r listings_r listings_w",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === ETSY_USERS_ME_ENDPOINT) {
        meCalls += 1;
        return new Response(JSON.stringify({ user_id: 112233, shop_id: 554433 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const oauth = createOAuthManager(makeConfig(tokenFile), { fetchImpl: mockFetch });
    const start = oauth.startAuth();

    // Bare code with no state at all
    await assert.rejects(() => oauth.completeAuth({ code: "auth_code_xyz" }), /state is missing or empty/i);
    // Bare code with empty / whitespace-only state
    await assert.rejects(
      () => oauth.completeAuth({ code: "auth_code_xyz", state: "" }),
      /state is missing or empty/i,
    );
    await assert.rejects(
      () => oauth.completeAuth({ code: "auth_code_xyz", state: "   " }),
      /state is missing or empty/i,
    );
    // Pasted redirect URL with no state parameter
    await assert.rejects(
      () => oauth.completeAuth({ redirectUrl: "https://example.com/etsy/callback?code=auth_code_xyz" }),
      /state is missing or empty/i,
    );
    // Pasted redirect URL with an empty state parameter
    await assert.rejects(
      () => oauth.completeAuth({ redirectUrl: "https://example.com/etsy/callback?code=auth_code_xyz&state=" }),
      /state is missing or empty/i,
    );
    // Empty state in the URL must not be replaced by a separately supplied state
    await assert.rejects(
      () =>
        oauth.completeAuth({
          redirectUrl: "https://example.com/etsy/callback?code=auth_code_xyz&state=",
          state: start.state,
        }),
      /state is missing or empty/i,
    );
    // Mismatched state (bare code + state, and pasted URL)
    await assert.rejects(
      () => oauth.completeAuth({ code: "auth_code_xyz", state: "wrong_state" }),
      /state mismatch/i,
    );
    await assert.rejects(
      () =>
        oauth.completeAuth({
          redirectUrl: "https://example.com/etsy/callback?code=auth_code_xyz&state=wrong_state",
        }),
      /state mismatch/i,
    );

    assert.equal(tokenCalls, 0, "No token exchange may happen for rejected completions");
    assert.equal(meCalls, 0, "No /users/me lookup may happen for rejected completions");
    assert.equal(oauth.getStatus().hasTokens, false);

    // Pending session survives: bare code + matching explicit state succeeds
    const done = await oauth.completeAuth({ code: "auth_code_xyz", state: start.state });
    assert.equal(done.ok, true);
    assert.equal(tokenCalls, 1);
    assert.equal(oauth.getStatus().hasTokens, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("etsy_auth_complete accepts a pasted redirect URL whose state matches the pending session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "etsy-state-url-"));
  try {
    const tokenFile = join(dir, "tokens.json");
    let tokenCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === ETSY_TOKEN_ENDPOINT) {
        tokenCalls += 1;
        return new Response(
          JSON.stringify({
            access_token: "112233.access_tok_url",
            refresh_token: "112233.refresh_tok_url",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "shops_r listings_r listings_w",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === ETSY_USERS_ME_ENDPOINT) {
        return new Response(JSON.stringify({ user_id: 112233, shop_id: 554433 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const oauth = createOAuthManager(makeConfig(tokenFile), { fetchImpl: mockFetch });
    const start = oauth.startAuth();
    const done = await oauth.completeAuth({
      redirectUrl: `https://example.com/etsy/callback?code=auth_code_xyz&state=${start.state}`,
    });
    assert.equal(done.ok, true);
    assert.equal(tokenCalls, 1);
    assert.equal(oauth.getStatus().hasTokens, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
