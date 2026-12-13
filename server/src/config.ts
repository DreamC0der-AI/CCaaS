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

const ownerLogin = env.CCAAS_OWNER_LOGIN || "shielded";
if (ownerLogin !== "shielded" && ownerLogin !== "direct") throw new Error("CCAAS_OWNER_LOGIN must be shielded or direct");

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
  /** The owner's home folder: Claude Code's settings and the conversations of the owner's sessions. */
  ownerHome: resolve(env.CCAAS_OWNER_HOME || homedir()),
  /**
   * Where each client token gets a home and a workspace of its own, under a user of its
   * own (c20001, c20002, ...: the Docker image has them), and where the Claude Code login
   * is kept out of reach of every turn (<spaces>/login, the user CCAAS_LOGIN_USER).
   */
  spacesDir: resolve(env.CCAAS_SPACES_DIR || "/spaces"),
  loginUser: env.CCAAS_LOGIN_USER || undefined,
  /**
   * "shielded" (the default): no turn can read the Claude Code login; every model call
   * goes through the gateway, which adds it. "direct": the owner's own sessions keep the
   * login in their home, and with it the connectors of the owner's claude.ai account;
   * only the turns of client tokens go through the gateway.
   */
  ownerLogin: ownerLogin as "shielded" | "direct",
  /** The gateway listens here, on loopback inside the container. */
  gatewayPort: int(env.CCAAS_GATEWAY_PORT, 8788),
  /** Where the gateway sends model calls. */
  gatewayUpstream: (env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, ""),
  /**
   * A credential given in the environment instead of a Claude Code login. The server
   * keeps it and the gateway adds it to model calls; Claude Code never sees it.
   */
  credential: env.ANTHROPIC_API_KEY ? { kind: "api-key" as const, value: env.ANTHROPIC_API_KEY }
    : env.ANTHROPIC_AUTH_TOKEN ? { kind: "bearer" as const, value: env.ANTHROPIC_AUTH_TOKEN }
    : env.CLAUDE_CODE_OAUTH_TOKEN ? { kind: "oauth" as const, value: env.CLAUDE_CODE_OAUTH_TOKEN }
    : undefined,
  /** Bedrock, Vertex and Foundry bring credentials of their own kind: the gateway is not used with them. */
  cloudProvider: Boolean(env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX || env.CLAUDE_CODE_USE_FOUNDRY),
  /** The container is the sandbox, so Claude Code runs without permission prompts by default. */
  permissionMode,
  model: env.CCAAS_MODEL || undefined,
  maxConcurrentTurns: int(env.CCAAS_MAX_CONCURRENT_TURNS, 5),
  /** How many tasks (POST /tasks) may wait for a free place before new ones are refused. */
  maxQueuedTasks: int(env.CCAAS_MAX_QUEUED_TASKS, 100),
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
  /**
   * Proxies in front of the server (Caddy), as addresses or ranges separated by commas.
   * Only from these is X-Forwarded-For believed, when an application's domain is checked.
   */
  trustedProxies: (env.CCAAS_TRUSTED_PROXIES ?? "").split(",").map((o) => o.trim()).filter(Boolean),
  /**
   * A folder of application files (one JSON file each). They are registered when the
   * server starts, with the key the deployment gives in CCAAS_APP_KEY_<NAME> or in
   * <name>.key next to the file. Unset, or no such folder: applications come from the
   * console and the API only. The Docker image sets /apps.
   */
  appsDir: env.CCAAS_APPS_DIR ? resolve(env.CCAAS_APPS_DIR) : undefined,
  /** Email-link login: the one address that may log in. Unset turns the feature off. */
  loginEmail: env.CCAAS_LOGIN_EMAIL?.trim() || undefined,
  /** Where login mails are sent through, e.g. smtps://user:password@smtp.example.com. Unset: written to <data>/outbox. */
  smtpUrl: env.CCAAS_SMTP_URL || undefined,
  mailFrom: env.CCAAS_MAIL_FROM || "CCaaS <ccaas@localhost>",
  /** The address people open, used in login links. */
  publicUrl: (env.CCAAS_PUBLIC_URL || "http://localhost:8787").replace(/\/+$/, ""),
};
