import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const env = process.env;
const int = (v: string | undefined, d: number) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};
const here = dirname(fileURLToPath(import.meta.url));

export const PERMISSION_MODES = ["bypassPermissions", "acceptEdits", "dontAsk", "plan", "default"] as const;

/** The models the web client offers. Any other model id can still be set through the API. */
export const MODELS = [
  { id: "claude-fable-5-2", label: "Fable 5.2" },
  { id: "claude-opus-5-5", label: "Opus 5.5" },
] as const;

const permissionMode = env.CCAAS_PERMISSION_MODE || "bypassPermissions";
if (!(PERMISSION_MODES as readonly string[]).includes(permissionMode)) {
  throw new Error(`CCAAS_PERMISSION_MODE must be one of ${PERMISSION_MODES.join(", ")}`);
}

export const config = {
  /** Loopback unless told otherwise; the Docker image sets HOST=0.0.0.0. */
  host: env.HOST || "127.0.0.1",
  port: int(env.PORT, 8787),
  dataDir: resolve(env.CCAAS_DATA_DIR || "/data"),
  workspaceRoot: resolve(env.CCAAS_WORKSPACE_DIR || "/workspace"),
  webDir: resolve(env.CCAAS_WEB_DIR || join(here, "web")),
  claudeBin: env.CLAUDE_BIN || "claude",
  /**
   * The operating-system user Claude Code runs as, when that is not the server's own
   * (the Docker image's entrypoint sets it). The server then keeps its data folder to
   * itself, and a turn cannot read or change it. Unset: one user for both.
   */
  claudeUser: env.CCAAS_CLAUDE_USER || undefined,
  claudeConfigDir: resolve(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")),
  /** The container is the sandbox, so Claude Code runs without permission prompts by default. */
  permissionMode,
  model: env.CCAAS_MODEL || undefined,
  maxConcurrentTurns: int(env.CCAAS_MAX_CONCURRENT_TURNS, 4),
  turnTimeoutSec: int(env.CCAAS_TURN_TIMEOUT_SEC, 1800),
  maxUploadMb: int(env.CCAAS_MAX_UPLOAD_MB, 200),
  /** Set when the site is served over HTTPS, so the login cookie is marked Secure. */
  secureCookie: env.CCAAS_SECURE_COOKIE === "1",
  token: env.CCAAS_TOKEN || undefined,
  /**
   * Origins of other web front ends that may call the API from a browser, separated by
   * commas (https://app.example.com,http://localhost:3000), or * for any. Unset: none.
   */
  corsOrigins: (env.CCAAS_CORS_ORIGINS ?? "").split(",").map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean),
  /** Email-link login: the one address that may log in. Unset turns the feature off. */
  loginEmail: env.CCAAS_LOGIN_EMAIL?.trim() || undefined,
  /** Where login mails are sent through, e.g. smtps://user:password@smtp.example.com. Unset: written to <data>/outbox. */
  smtpUrl: env.CCAAS_SMTP_URL || undefined,
  mailFrom: env.CCAAS_MAIL_FROM || "CCaaS <ccaas@localhost>",
  /** The address people open, used in login links. */
  publicUrl: (env.CCAAS_PUBLIC_URL || "http://localhost:8787").replace(/\/+$/, ""),
};
