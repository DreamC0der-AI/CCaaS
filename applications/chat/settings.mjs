// The chat demo's settings: the environment first, then a .env file next to this one. server.mjs says what each means.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));

const fileEnv = {};
if (existsSync(join(here, ".env"))) {
  for (const line of readFileSync(join(here, ".env"), "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) fileEnv[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
}
export const setting = (name, fallback = "") => process.env[name] ?? fileEnv[name] ?? fallback;

export const PORT = Number(setting("CHAT_PORT", "8790"));
export const HOST = setting("CHAT_HOST", "127.0.0.1");
export const DATA_DIR = setting("CHAT_DATA_DIR", join(here, "data"));
// The API's address, with /api/v1 at its end as in docs/DEPLOY.md.
export const CCAAS_URL = ((url) => (url.endsWith("/api/v1") ? url : `${url}/api/v1`))(setting("CCAAS_URL", "http://localhost:8787/api/v1").replace(/\/+$/, ""));
// The application's key: CCAAS_KEY in the container, as in docs/DEPLOY.md; CCAAS_APP_KEY in .env.
export const APP_KEY = setting("CCAAS_KEY") || setting("CCAAS_APP_KEY");
export const TOPUP_KEY = setting("CCAAS_TOPUP_KEY");
