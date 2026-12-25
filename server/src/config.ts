import { readFileSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const env = process.env;
const int = (v: string | undefined, d: number) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};
/** A whole number that may be 0; `d` when unset or not a number. */
const count = (v: string | undefined, d: number) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : d;
};

/** The memory this server may use: the container's limit when there is one, else the machine's. */
function memoryBytes(): number {
  for (const f of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
    try {
      const n = Number(readFileSync(f, "utf8").trim());
      if (Number.isFinite(n) && n > 0 && n < totalmem()) return n;
    } catch { /* not there, or "max" */ }
  }
  return totalmem();
}
/**
 * How many turns may run at once when CCAAS_MAX_CONCURRENT_TURNS is not set: one for
 * every 1.5 GB of memory, at least 1 and at most 5. Each turn is a Claude Code process
 * of a few hundred MB, more with the headless browser. 4 GB gives 2.
 */
export const AUTO_TURNS = Math.max(1, Math.min(5, Math.floor(memoryBytes() / (1.5 * 1024 ** 3))));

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
  maxConcurrentTurns: int(env.CCAAS_MAX_CONCURRENT_TURNS, AUTO_TURNS),
  /**
   * The share of one application: while requests of another application wait for a place,
   * an application runs at most this many at once. Unset: half the places, at least 1.
   * Alone, an application may use every place.
   */
  maxTurnsPerApplication: int(env.CCAAS_MAX_TURNS_PER_APPLICATION, Math.max(1, Math.floor(int(env.CCAAS_MAX_CONCURRENT_TURNS, AUTO_TURNS) / 2))),
  /** Whether maxConcurrentTurns was worked out from the memory rather than set. */
  turnsFromMemory: !(Number.parseInt(env.CCAAS_MAX_CONCURRENT_TURNS ?? "", 10) > 0),
  /**
   * A session nobody has used for this many days is deleted with all of its files, by a
   * cleanup when the server starts and once a day. 0 turns the cleanup off.
   */
  idleDays: count(env.CCAAS_IDLE_DAYS, 30),
  /**
   * Backups of the data folder (credit and its ledger, the record of runs, applications,
   * tokens, the owner's sessions; no tasks): one a day at CCAAS_BACKUP_HOUR (0-23, the server's time zone, TZ) and
   * on request (./ccaas backup). The newest CCAAS_BACKUP_KEEP automatic ones are kept;
   * 0 turns the automatic ones off.
   */
  backupDir: resolve(env.CCAAS_BACKUP_DIR || join(dirname(resolve(env.CCAAS_DATA_DIR || "/data")), "backups")),
  backupKeep: count(env.CCAAS_BACKUP_KEEP, 7),
  backupHour: Math.min(23, count(env.CCAAS_BACKUP_HOUR, 3)),
  /** The server's log file (<data>/logs/server.log): its size before it is rotated, and how many files are kept. */
  logMaxMb: int(env.CCAAS_LOG_MAX_MB, 10),
  logFiles: int(env.CCAAS_LOG_FILES, 5),
  /** How many tasks (POST /tasks) may wait for a free place before new ones are refused. */
  maxQueuedTasks: int(env.CCAAS_MAX_QUEUED_TASKS, 100),
  turnTimeoutSec: int(env.CCAAS_TURN_TIMEOUT_SEC, 1800),
  /**
   * When the server is told to stop (a restart, a new image), how long running runs may
   * take to finish before they are stopped. compose.yaml gives Docker a little longer
   * (stop_grace_period). 0: stop them at once.
   */
  stopGraceSec: count(env.CCAAS_STOP_GRACE_SEC, 100),
  maxUploadMb: int(env.CCAAS_MAX_UPLOAD_MB, 200),
  /**
   * Test mode: requests of applications may run on a Claude subscription login, as when
   * the owner tries things out. Off (the default, and what a server should use): they are
   * refused with 503 api_key_required until an API key is set (ANTHROPIC_API_KEY).
   */
  testMode: env.CCAAS_TEST_MODE === "1",
  /**
   * The sandbox around each run of an application's request (sandbox.ts): its own view
   * of the files and no network but what the request lists. "on" (the default): used
   * whenever runs have users of their own (the Docker image); if it cannot start there,
   * requests of applications are refused with 503 sandbox_unavailable. "off": not used;
   * allowed only in test mode, for a machine without the AppArmor profile it needs.
   */
  sandbox: env.CCAAS_SANDBOX === "off" ? "off" as const : "on" as const,
  /**
   * The proxy this machine reaches the internet through (HTTPS_PROXY, HTTP_PROXY), if any.
   * The sandbox's own proxy hands the connections it allows on to it.
   */
  parentProxy: env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || undefined,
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
