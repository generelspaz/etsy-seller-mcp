import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const DEFAULT_TOKEN_FILE = join(homedir(), ".config", "etsy-seller-mcp", "tokens.json");

export const DEFAULT_SCOPES = [
  "shops_r",
  "listings_r",
  "listings_w",
  "listings_d",
  "transactions_r",
  "transactions_w",
] as const;

export type PluginConfig = {
  apiKey: string | null;
  sharedSecret: string | null;
  redirectUri: string | null;
  shopId: number | null;
  tokenFile: string;
  scopes: string[];
  configWarning?: string;
};

function cleanEnvValue(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /^\$\{[A-Z0-9_]+\}$/.test(trimmed)) return undefined;
  return trimmed;
}

function readSecretFromFile(filePath: string | undefined): string | undefined {
  const cleaned = cleanEnvValue(filePath);
  if (!cleaned || !existsSync(cleaned)) return undefined;
  const content = readFileSync(cleaned, "utf8").trim();
  return content || undefined;
}

export function validateRedirectUri(uri: string): { valid: boolean; warning?: string } {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return { valid: false, warning: "ETSY_REDIRECT_URI is not a valid URL." };
  }
  if (parsed.protocol !== "https:") {
    return {
      valid: false,
      warning: "ETSY_REDIRECT_URI must use https:// (Etsy rejects http:// callback URLs).",
    };
  }
  const host = parsed.hostname.toLowerCase();
  const isIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  const isIpv6 = host.startsWith("[") && host.endsWith("]");
  if (isIpv4 || isIpv6) {
    return {
      valid: false,
      warning: "ETSY_REDIRECT_URI cannot use an IP address (Etsy rejects IP callback URIs).",
    };
  }
  return { valid: true };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PluginConfig {
  const tokenFile = resolve(cleanEnvValue(env.ETSY_TOKEN_FILE) ?? DEFAULT_TOKEN_FILE);

  const apiKey =
    cleanEnvValue(env.ETSY_API_KEY) ?? readSecretFromFile(env.ETSY_API_KEY_FILE) ?? null;
  const sharedSecret =
    cleanEnvValue(env.ETSY_SHARED_SECRET) ??
    readSecretFromFile(env.ETSY_SHARED_SECRET_FILE) ??
    null;
  const redirectUri =
    cleanEnvValue(env.ETSY_REDIRECT_URI) ??
    readSecretFromFile(env.ETSY_REDIRECT_URI_FILE) ??
    null;

  const warnings: string[] = [];

  if ((apiKey && !sharedSecret) || (!apiKey && sharedSecret)) {
    warnings.push(
      "Both ETSY_API_KEY (keystring) and ETSY_SHARED_SECRET are required for Etsy Open API v3 x-api-key headers.",
    );
  }

  if (redirectUri) {
    const check = validateRedirectUri(redirectUri);
    if (!check.valid && check.warning) {
      warnings.push(check.warning);
    }
  }

  let shopId: number | null = null;
  const rawShopId = cleanEnvValue(env.ETSY_SHOP_ID);
  if (rawShopId) {
    const parsed = Number(rawShopId);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      shopId = parsed;
    } else {
      warnings.push("ETSY_SHOP_ID must be a positive integer.");
    }
  }

  return {
    apiKey,
    sharedSecret,
    redirectUri,
    shopId,
    tokenFile,
    scopes: [...DEFAULT_SCOPES],
    ...(warnings.length > 0 ? { configWarning: warnings.join(" ") } : {}),
  };
}
