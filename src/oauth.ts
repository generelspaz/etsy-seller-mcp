import { createHash, randomBytes } from "node:crypto";

import { validateRedirectUri, type PluginConfig } from "./config.ts";
import { createKeyedMutex } from "./mutex.ts";
import { createTokenStore, type StoredTokens, type TokenStore } from "./token-store.ts";

export const ETSY_AUTH_ENDPOINT = "https://www.etsy.com/oauth/connect";
export const ETSY_TOKEN_ENDPOINT = "https://api.etsy.com/v3/public/oauth/token";
export const ETSY_USERS_ME_ENDPOINT = "https://api.etsy.com/v3/application/users/me";
const REFRESH_BUFFER_MS = 60_000;

type PendingAuth = {
  codeVerifier: string;
  state: string;
  redirectUri: string;
  scopes: string[];
  createdAt: number;
};

type TokenEndpointResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
};

export type AuthStatus = {
  hasApiKey: boolean;
  hasSharedSecret: boolean;
  hasRedirectUri: boolean;
  redirectUri: string | null;
  hasTokens: boolean;
  hasRefreshToken: boolean;
  accessTokenExpired: boolean;
  expiresAt: string | null;
  scopes: string[];
  userId: number | null;
  shopId: number | null;
  tokenFile: string;
  ready: boolean;
  configWarning?: string;
};

export type StartAuthInput = {
  redirectUri?: string;
  scopes?: string[];
};

export type StartAuthResult = {
  authUrl: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  instructions: string;
};

export type CompleteAuthInput = {
  redirectUrl?: string;
  code?: string;
  state?: string;
};

export type OAuthManager = {
  getStatus: () => AuthStatus;
  getApiKeyHeader: () => string;
  startAuth: (input?: StartAuthInput) => StartAuthResult;
  completeAuth: (input: CompleteAuthInput) => Promise<{ ok: true; status: AuthStatus }>;
  getValidAccessToken: () => Promise<string>;
  getCachedShopId: () => number | null;
  updateCachedShopInfo: (info: { shopId?: number; userId?: number }) => void;
};

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function extractUserIdFromToken(token: string | undefined): number | undefined {
  if (!token) return undefined;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return undefined;
  const prefix = token.slice(0, dotIdx);
  if (!/^\d+$/.test(prefix)) return undefined;
  const parsed = Number(prefix);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function createOAuthManager(
  config: PluginConfig,
  deps: {
    fetchImpl?: typeof fetch;
    tokenStore?: TokenStore;
    now?: () => number;
  } = {},
): OAuthManager {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const tokenStore = deps.tokenStore ?? createTokenStore(config.tokenFile);
  const now = deps.now ?? (() => Date.now());
  const mutex = createKeyedMutex();

  let pendingAuth: PendingAuth | null = null;
  let cachedShopId: number | null = config.shopId;
  let cachedUserId: number | null = null;

  function requireApiKey(): string {
    if (!config.apiKey) {
      throw new Error(
        "Etsy API key (ETSY_API_KEY) is not configured. Set ETSY_API_KEY (or ETSY_API_KEY_FILE) with your Etsy App keystring from https://www.etsy.com/developers/your-apps.",
      );
    }
    return config.apiKey;
  }

  function getApiKeyHeader(): string {
    const apiKey = requireApiKey();
    if (!config.sharedSecret) {
      throw new Error(
        "Etsy shared secret (ETSY_SHARED_SECRET) is not configured. Etsy Open API v3 requires x-api-key: <keystring>:<shared_secret> on every request.",
      );
    }
    return `${apiKey}:${config.sharedSecret}`;
  }

  function getStatus(): AuthStatus {
    const tokens = tokenStore.load();
    const hasApiKey = config.apiKey !== null;
    const hasSharedSecret = config.sharedSecret !== null;
    const hasRedirectUri = config.redirectUri !== null;
    const hasTokens = tokens !== null;
    const hasRefreshToken = Boolean(tokens?.refresh_token);
    const accessTokenExpired = !tokens || tokens.expiry_date <= now() + REFRESH_BUFFER_MS;
    const scopes = tokens?.scope ? tokens.scope.split(/\s+/).filter(Boolean) : [];
    const userId = cachedUserId ?? tokens?.user_id ?? extractUserIdFromToken(tokens?.access_token) ?? null;
    const shopId = config.shopId ?? cachedShopId ?? tokens?.shop_id ?? null;

    return {
      hasApiKey,
      hasSharedSecret,
      hasRedirectUri,
      redirectUri: config.redirectUri,
      hasTokens,
      hasRefreshToken,
      accessTokenExpired,
      expiresAt: tokens ? new Date(tokens.expiry_date).toISOString() : null,
      scopes,
      userId,
      shopId,
      tokenFile: tokenStore.filePath,
      ready: hasApiKey && hasSharedSecret && hasTokens && (!accessTokenExpired || hasRefreshToken),
      ...(config.configWarning ? { configWarning: config.configWarning } : {}),
    };
  }

  async function postTokenEndpoint(params: Record<string, string>): Promise<TokenEndpointResponse> {
    const body = new URLSearchParams(params);
    const resp = await fetchImpl(ETSY_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: body.toString(),
    });

    const text = await resp.text();
    let data: TokenEndpointResponse;
    try {
      data = JSON.parse(text) as TokenEndpointResponse;
    } catch {
      throw new Error(`Etsy token endpoint returned non-JSON HTTP ${resp.status}`);
    }

    if (!resp.ok || data.error || !data.access_token) {
      const code = data.error ?? `HTTP_${resp.status}`;
      const desc = data.error_description ?? "Token request failed";
      const hint =
        code === "invalid_grant"
          ? " The refresh token may have expired (90 days) or already been rotated. Re-run etsy_auth_start to re-authorize."
          : "";
      throw new Error(`Etsy OAuth error (${code}): ${desc}.${hint}`);
    }

    return data;
  }

  async function fetchMeAfterAuth(accessToken: string): Promise<{ userId?: number; shopId?: number }> {
    if (!config.apiKey || !config.sharedSecret) {
      return {};
    }
    try {
      const resp = await fetchImpl(ETSY_USERS_ME_ENDPOINT, {
        method: "GET",
        headers: {
          "x-api-key": `${config.apiKey}:${config.sharedSecret}`,
          Authorization: `Bearer ${accessToken}`,
        },
      });
      if (!resp.ok) return {};
      const data = (await resp.json()) as { user_id?: number; shop_id?: number };
      return {
        ...(typeof data.user_id === "number" ? { userId: data.user_id } : {}),
        ...(typeof data.shop_id === "number" ? { shopId: data.shop_id } : {}),
      };
    } catch {
      return {};
    }
  }

  function startAuth(input: StartAuthInput = {}): StartAuthResult {
    const clientId = requireApiKey();
    const redirectUri = input.redirectUri?.trim() || config.redirectUri;
    if (!redirectUri) {
      throw new Error(
        "No redirect URI provided. Set ETSY_REDIRECT_URI or pass redirectUri matching an exact https:// callback URL registered on your Etsy App.",
      );
    }

    const check = validateRedirectUri(redirectUri);
    if (!check.valid) {
      throw new Error(check.warning ?? "Invalid Etsy redirectUri.");
    }

    const scopes =
      input.scopes && input.scopes.length > 0
        ? input.scopes.map((s) => s.trim()).filter(Boolean)
        : [...config.scopes];

    if (scopes.length === 0) {
      throw new Error("At least one OAuth scope is required.");
    }

    const { verifier, challenge } = generatePkcePair();
    const state = base64Url(randomBytes(24));

    pendingAuth = {
      codeVerifier: verifier,
      state,
      redirectUri,
      scopes,
      createdAt: now(),
    };

    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: scopes.join(" "),
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });

    const authUrl = `${ETSY_AUTH_ENDPOINT}?${params.toString()}`;

    return {
      authUrl,
      redirectUri,
      scopes,
      state,
      instructions: `Open authUrl in your browser while signed into your Etsy seller account and click Grant Access. Your browser will redirect to ${redirectUri}?code=...&state=.... Copy the full redirected URL from your browser address bar and pass it to etsy_auth_complete.`,
    };
  }

  async function completeAuth(input: CompleteAuthInput): Promise<{ ok: true; status: AuthStatus }> {
    const clientId = requireApiKey();
    if (!pendingAuth) {
      throw new Error("No pending Etsy OAuth session. Run etsy_auth_start first.");
    }

    let code = input.code?.trim();
    let returnedState = input.state?.trim();

    if (input.redirectUrl) {
      let parsed: URL;
      try {
        parsed = new URL(input.redirectUrl.trim());
      } catch {
        throw new Error(
          "Invalid redirectUrl. Paste the full https://...?code=...&state=... URL from your browser address bar.",
        );
      }
      const errParam = parsed.searchParams.get("error");
      if (errParam) {
        const desc = parsed.searchParams.get("error_description") ?? errParam;
        throw new Error(`Etsy OAuth authorization failed: ${desc}`);
      }
      code = parsed.searchParams.get("code")?.trim() || code;
      // Use ?? (not ||) so an explicitly empty state= in the URL is not replaced by input.state.
      returnedState = parsed.searchParams.get("state")?.trim() ?? returnedState;
    }

    if (!code) {
      throw new Error("Provide either 'redirectUrl' or 'code' from the Etsy OAuth callback.");
    }

    if (!returnedState) {
      throw new Error(
        "OAuth state is missing or empty. etsy_auth_complete requires the state from the pending session: pass the full redirected URL (including ?code=...&state=...) as redirectUrl, or pass code together with state. Re-run etsy_auth_start if you no longer have the state.",
      );
    }

    if (returnedState !== pendingAuth.state) {
      throw new Error(
        "OAuth state mismatch. Re-run etsy_auth_start and complete with the matching redirect URL.",
      );
    }

    const tokenResp = await postTokenEndpoint({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: pendingAuth.redirectUri,
      code,
      code_verifier: pendingAuth.codeVerifier,
    });

    const accessToken = tokenResp.access_token!;
    const expiresInSec = typeof tokenResp.expires_in === "number" ? tokenResp.expires_in : 3600;
    const me = await fetchMeAfterAuth(accessToken);
    const userId = me.userId ?? extractUserIdFromToken(accessToken);
    const shopId = config.shopId ?? me.shopId;

    const stored: StoredTokens = {
      access_token: accessToken,
      ...(tokenResp.refresh_token ? { refresh_token: tokenResp.refresh_token } : {}),
      expiry_date: now() + expiresInSec * 1000,
      scope: tokenResp.scope ?? pendingAuth.scopes.join(" "),
      token_type: tokenResp.token_type ?? "Bearer",
      ...(userId !== undefined ? { user_id: userId } : {}),
      ...(shopId !== undefined ? { shop_id: shopId } : {}),
    };

    tokenStore.save(stored);
    if (userId !== undefined) cachedUserId = userId;
    if (shopId !== undefined) cachedShopId = shopId;
    pendingAuth = null;

    return { ok: true, status: getStatus() };
  }

  async function getValidAccessToken(): Promise<string> {
    const existing = tokenStore.load();
    if (!existing) {
      throw new Error("Not authenticated with Etsy. Run etsy_auth_start and etsy_auth_complete first.");
    }

    if (existing.expiry_date > now() + REFRESH_BUFFER_MS) {
      return existing.access_token;
    }

    return mutex.run("oauth_refresh", async () => {
      // Re-read inside lock: another caller may have already refreshed & rotated the token
      const current = tokenStore.load();
      if (!current) {
        throw new Error("Not authenticated with Etsy. Run etsy_auth_start and etsy_auth_complete first.");
      }
      if (current.expiry_date > now() + REFRESH_BUFFER_MS) {
        return current.access_token;
      }
      if (!current.refresh_token) {
        throw new Error(
          "Etsy access token expired and no refresh token is stored. Re-run etsy_auth_start.",
        );
      }

      const clientId = requireApiKey();
      const refreshed = await postTokenEndpoint({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: current.refresh_token,
      });

      const accessToken = refreshed.access_token!;
      const expiresInSec = typeof refreshed.expires_in === "number" ? refreshed.expires_in : 3600;
      const userId = current.user_id ?? extractUserIdFromToken(accessToken);

      // Etsy rotates refresh tokens on every refresh, so always persist the new refresh_token atomically
      const updated: StoredTokens = {
        access_token: accessToken,
        refresh_token: refreshed.refresh_token ?? current.refresh_token,
        expiry_date: now() + expiresInSec * 1000,
        scope: refreshed.scope ?? current.scope,
        token_type: refreshed.token_type ?? current.token_type ?? "Bearer",
        ...(userId !== undefined ? { user_id: userId } : {}),
        ...(current.shop_id !== undefined ? { shop_id: current.shop_id } : {}),
      };

      tokenStore.save(updated);
      if (userId !== undefined) cachedUserId = userId;
      return updated.access_token;
    });
  }

  function getCachedShopId(): number | null {
    if (config.shopId !== null) return config.shopId;
    if (cachedShopId !== null) return cachedShopId;
    const stored = tokenStore.load();
    if (stored?.shop_id) {
      cachedShopId = stored.shop_id;
      return stored.shop_id;
    }
    return null;
  }

  function updateCachedShopInfo(info: { shopId?: number; userId?: number }): void {
    if (typeof info.shopId === "number" && Number.isSafeInteger(info.shopId) && info.shopId > 0) {
      cachedShopId = info.shopId;
    }
    if (typeof info.userId === "number" && Number.isSafeInteger(info.userId) && info.userId > 0) {
      cachedUserId = info.userId;
    }
    const stored = tokenStore.load();
    if (!stored) return;
    const nextShopId = info.shopId ?? stored.shop_id;
    const nextUserId = info.userId ?? stored.user_id;
    if (nextShopId !== stored.shop_id || nextUserId !== stored.user_id) {
      tokenStore.save({
        ...stored,
        ...(nextShopId !== undefined ? { shop_id: nextShopId } : {}),
        ...(nextUserId !== undefined ? { user_id: nextUserId } : {}),
      });
    }
  }

  return {
    getStatus,
    getApiKeyHeader,
    startAuth,
    completeAuth,
    getValidAccessToken,
    getCachedShopId,
    updateCachedShopInfo,
  };
}
