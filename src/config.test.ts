import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadConfig } from "./config.ts";
import { scrubSecretEnv } from "./process-env.ts";
import { createTokenStore } from "./token-store.ts";

test("loadConfig loads direct env vars and ignores unexpanded placeholders", () => {
  const cfg = loadConfig({
    ETSY_API_KEY: "keystring123",
    ETSY_SHARED_SECRET: "sharedsec456",
    ETSY_REDIRECT_URI: "https://example.com/etsy/callback",
    ETSY_SHOP_ID: "987654",
    ETSY_TOKEN_FILE: "${ETSY_TOKEN_FILE}",
  });

  assert.equal(cfg.apiKey, "keystring123");
  assert.equal(cfg.sharedSecret, "sharedsec456");
  assert.equal(cfg.redirectUri, "https://example.com/etsy/callback");
  assert.equal(cfg.shopId, 987654);
  assert.equal(cfg.tokenFile, join(homedir(), ".config", "etsy-seller-mcp", "tokens.json"));
  assert.equal(cfg.configWarning, undefined);
});

test("loadConfig supports *_FILE env vars and warns on invalid redirect URIs", () => {
  const dir = mkdtempSync(join(tmpdir(), "etsy-cfg-"));
  try {
    const keyFile = join(dir, "key");
    const secretFile = join(dir, "secret");
    writeFileSync(keyFile, "file-key\n", "utf8");
    writeFileSync(secretFile, "file-secret\n", "utf8");

    const cfg = loadConfig({
      ETSY_API_KEY: "${ETSY_API_KEY}",
      ETSY_SHARED_SECRET: "${ETSY_SHARED_SECRET}",
      ETSY_API_KEY_FILE: keyFile,
      ETSY_SHARED_SECRET_FILE: secretFile,
      ETSY_REDIRECT_URI: "https://127.0.0.1:8443/callback",
    });

    assert.equal(cfg.apiKey, "file-key");
    assert.equal(cfg.sharedSecret, "file-secret");
    assert.match(cfg.configWarning ?? "", /IP address/i);

    const httpCfg = loadConfig({
      ETSY_API_KEY: "k",
      ETSY_SHARED_SECRET: "s",
      ETSY_REDIRECT_URI: "http://example.com/callback",
    });
    assert.match(httpCfg.configWarning ?? "", /https:\/\//i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scrubSecretEnv deletes secret env vars", () => {
  const fakeEnv: NodeJS.ProcessEnv = {
    ETSY_API_KEY: "k",
    ETSY_SHARED_SECRET: "s",
    ETSY_API_KEY_FILE: "/tmp/k",
    ETSY_SHARED_SECRET_FILE: "/tmp/s",
    ETSY_REDIRECT_URI: "https://example.com/cb",
  };
  scrubSecretEnv(fakeEnv);
  assert.equal(fakeEnv.ETSY_API_KEY, undefined);
  assert.equal(fakeEnv.ETSY_SHARED_SECRET, undefined);
  assert.equal(fakeEnv.ETSY_API_KEY_FILE, undefined);
  assert.equal(fakeEnv.ETSY_SHARED_SECRET_FILE, undefined);
  assert.equal(fakeEnv.ETSY_REDIRECT_URI, "https://example.com/cb");
});

test("createTokenStore saves tokens atomically with mode 600", () => {
  const dir = mkdtempSync(join(tmpdir(), "etsy-tok-"));
  try {
    const tokenPath = join(dir, "nested", "tokens.json");
    const store = createTokenStore(tokenPath);
    assert.equal(store.load(), null);

    store.save({
      access_token: "12345.abc",
      refresh_token: "12345.ref",
      expiry_date: 1700000000000,
      scope: "shops_r listings_r",
      token_type: "Bearer",
      user_id: 12345,
      shop_id: 67890,
    });

    const mode = statSync(tokenPath).mode & 0o777;
    assert.equal(mode, 0o600);
    const loaded = store.load();
    assert.deepEqual(loaded, {
      access_token: "12345.abc",
      refresh_token: "12345.ref",
      expiry_date: 1700000000000,
      scope: "shops_r listings_r",
      token_type: "Bearer",
      user_id: 12345,
      shop_id: 67890,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
