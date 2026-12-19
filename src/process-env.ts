const SECRET_ENV_VARS = [
  "ETSY_API_KEY",
  "ETSY_SHARED_SECRET",
  "ETSY_API_KEY_FILE",
  "ETSY_SHARED_SECRET_FILE",
] as const;

export function scrubSecretEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of SECRET_ENV_VARS) {
    delete env[key];
  }
}
