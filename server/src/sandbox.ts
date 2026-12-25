// The sandbox around each run of an application's request. Built on bubblewrap, as
// Anthropic's sandbox-runtime is, but with the proxy inside this server, so that a run
// costs no process of its own beyond two small socat relays (a 2-vCPU, 4 GB server runs
// two at once).
//
// Inside, a run sees:
// - the image's files read-only, and its own space (<spaces>/c<uid>: home, workspace,
//   temporary files) writable. Every other space, the owner's home and workspace, the
//   server's data, the backups and the application files are empty folders.
// - its own processes only, and nothing it starts outlives it (a pid namespace, ended
//   with the run).
// - a network of its own with nothing in it but two relays: one to the CCaaS gateway
//   (the model), and one to this run's proxy, which lets through only what the request's
//   network rules allow (netpolicy.ts). Every refused attempt is recorded with the named
//   error network_blocked and a reason.
//
// It needs three things from Docker that a default container does not give (compose.yaml):
// an AppArmor profile that allows user namespaces and mounts (docker/apparmor-ccaas),
// a seccomp profile that is Docker's default plus the namespace and mount calls
// (docker/seccomp-ccaas.json), and systempaths=unconfined so the run can have its own /proc.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { config } from "./config.js";
import { BLOCK_REASONS, type BlockReason, decide, type NetworkRules } from "./netpolicy.js";
import { asUser, separated, type Space } from "./spaces.js";

/**
 * Where the sockets of the runs are: a folder no other user can list, each run's in a
 * folder of a random name. Other runs cannot see it (their /tmp is their own). A session
 * of a client token, outside the sandbox, could learn a name from /proc, but would gain
 * nothing by it: it has the container's network as it is, which reaches more than any
 * run's proxy lets through.
 */
const ROOT = "/tmp/ccaas-sandbox";
/** The gateway's socket for runs: open to every user, as the gateway wants a run's key anyway. */
const GATEWAY_DIR = "/tmp/ccaas-gateway";
/** Inside the sandbox: where the run's sockets appear, and the port of the proxy relay. */
const INSIDE = "/run/ccaas";
const PROXY_PORT = 3128;
/**
 * Processes one end user may have at once (each end user is a user of their own, so this
 * is per run): enough for Claude Code, its tools and a headless browser, not for a
 * fork bomb that would starve the other run of the container's processes.
 */
const MAX_PROCESSES = 400;
/** Connections one run may hold open through its proxy at once (the server is small). */
const MAX_CONNECTIONS = 64;
/** Different refusals recorded one by one per run (host, port, reason); the rest are counted together as host "*". */
const MAX_REFUSALS = 100;
/** Folders that a run must not see. Those that exist become empty folders inside. */
const HIDDEN = ["/home", "/workspace", "/data", "/backups", "/apps", "/root", "/run", "/tmp", "/var/tmp"];

export class SandboxError extends Error {
  constructor(message: string, public status = 503, public code = "sandbox_unavailable") { super(message); }
}

// ---------- whether it works here ----------

let state: { ok: boolean; problem?: string } = { ok: false, problem: "not checked yet" };

const bwrapBase = (): string[] => [
  "--die-with-parent", "--unshare-user", "--unshare-ipc", "--unshare-pid", "--unshare-net", "--unshare-uts", "--unshare-cgroup-try",
  // A run cannot make namespaces of its own (and so cannot get around what is set here).
  "--disable-userns",
  "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
];

function run(file: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 15_000, env: { PATH: process.env.PATH } }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout}${stderr}`.trim() }));
  });
}

/**
 * Tries the sandbox once, when the server starts. Without users of its own for runs (a
 * development run) there is nothing to keep apart, and it is not used.
 */
export async function checkSandbox(): Promise<void> {
  if (!separated()) { state = { ok: false, problem: "runs have no users of their own here (a development run)" }; return; }
  if (config.sandbox === "off") { state = { ok: false, problem: "switched off (CCAAS_SANDBOX=off)" }; return; }
  for (const tool of ["bwrap", "socat"]) {
    const found = await run("sh", ["-c", `command -v ${tool}`]);
    if (!found.ok) { state = { ok: false, problem: `${tool} is not installed` }; return; }
  }
  // Tried as a user without capabilities, as runs start it (bubblewrap refuses a caller that holds some).
  const [file, args] = asUser(config.claudeUser, "bwrap", [...bwrapBase(), "--tmpfs", "/tmp", "--", "/bin/sh", "-c", "echo ok"]);
  const tried = await run(file, args);
  if (!tried.ok || !tried.out.startsWith("ok")) {
    state = {
      ok: false,
      problem: `bubblewrap cannot make its namespaces in this container (${tried.out.split("\n").pop()?.slice(0, 200) || "no answer"}). The container needs the AppArmor profile ccaas-sandbox, the seccomp profile docker/seccomp-ccaas.json and systempaths=unconfined: see the README, "The sandbox"`,
    };
    return;
  }
  mkdirSync(ROOT, { recursive: true, mode: 0o711 });
  await chmod(ROOT, 0o711);
  mkdirSync(GATEWAY_DIR, { recursive: true, mode: 0o711 });
  await chmod(GATEWAY_DIR, 0o711);
  state = { ok: true };
}

/** Whether runs of applications can start: undefined when they can, else why not. */
export function sandboxProblem(): string | undefined {
  if (state.ok) return undefined;
  // Without users of their own, or switched off: only for trying things out.
  if (!separated() || config.sandbox === "off") return config.testMode ? undefined : `the sandbox is ${state.problem}; that is allowed in test mode only (CCAAS_TEST_MODE=1)`;
  return `the sandbox cannot start: ${state.problem}`;
}

export const sandboxStatus = () => ({ on: state.ok, problem: state.ok ? undefined : state.problem });
export const sandboxOn = () => state.ok;

// ---------- the proxy of one run ----------

export interface Blocked { host: string; port: number; reason: BlockReason; count: number }

let ownAddresses = new Set<string>();
const refreshOwn = () => {
  const own = new Set<string>();
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) own.add(a.address);
  ownAddresses = own;
};

const parent = (() => {
  if (!config.parentProxy) return undefined;
  try {
    const u = new URL(config.parentProxy);
    if (u.protocol !== "http:") { console.error(`sandbox: the parent proxy ${u.protocol}// is not supported (http:// only); runs connect directly`); return undefined; }
    const auth = u.username ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")}` : undefined;
    return { host: u.hostname, port: Number(u.port || 80), auth };
  } catch { return undefined; }
})();

async function resolveAll(host: string): Promise<string[]> {
  return (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
}

const hostPort = (h: string, p: number) => `${h.includes(":") ? `[${h}]` : h}:${p}`;

/** Opens a connection to where `decide` said, directly or through the parent proxy as a tunnel. */
function open(target: string, port: number, viaParent: boolean): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (!viaParent || !parent) {
      const s = net.connect({ host: target, port });
      s.once("connect", () => { s.removeAllListeners("error"); resolve(s); });
      s.once("error", reject);
      s.setTimeout(30_000, () => s.destroy(new Error("timed out")));
      return;
    }
    const s = net.connect({ host: parent.host, port: parent.port });
    s.setTimeout(30_000, () => s.destroy(new Error("timed out")));
    s.once("error", reject);
    s.once("connect", () => {
      s.write(`CONNECT ${hostPort(target, port)} HTTP/1.1\r\nHost: ${hostPort(target, port)}\r\n${parent.auth ? `Proxy-Authorization: ${parent.auth}\r\n` : ""}\r\n`);
      let head = Buffer.alloc(0);
      const onData = (d: Buffer) => {
        head = Buffer.concat([head, d]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) { if (head.length > 16384) s.destroy(new Error("bad answer from the parent proxy")); return; }
        s.off("data", onData);
        if (!/^HTTP\/1\.[01] 200/.test(head.toString("latin1"))) { s.destroy(); return reject(new Error(head.toString("latin1").split("\r\n")[0])); }
        const rest = head.subarray(end + 4);
        if (rest.length) s.unshift(rest);
        s.removeAllListeners("error");
        resolve(s);
      };
      s.on("data", onData);
    });
  });
}

export interface RunNet {
  /** The run's folder of sockets, bound into the sandbox at /run/ccaas. */
  dir: string;
  /** What was refused, once per host, port and reason, with how often. */
  blocked(): Blocked[];
  close(): void;
}

/**
 * Starts the proxy of one run. `onBlocked` is told of the first refusal of each host,
 * port and reason, so that it can be recorded as it happens.
 */
export async function startRunNet(rules: NetworkRules | undefined, onBlocked: (b: Blocked) => void): Promise<RunNet> {
  refreshOwn();
  const dir = join(ROOT, randomBytes(16).toString("hex"));
  // Readable for the run's user: bubblewrap 0.12 opens the folder to mount inside it. Its name
  // is random and ROOT cannot be listed, so other runs still do not find it.
  mkdirSync(dir, { mode: 0o755 });
  await chmod(dir, 0o755);
  // Where the gateway's socket is bound in: a mount needs something to cover.
  writeFileSync(join(dir, "gateway.sock"), "", { mode: 0o644 });
  const refused = new Map<string, Blocked>();
  const refuse = (host: string, port: number, reason: BlockReason) => {
    const id = `${host}|${port}|${reason}`;
    const known = refused.get(id);
    if (known) { known.count++; return; }
    // At most this many different refusals are recorded one by one; past it they are counted on one line.
    if (refused.size >= MAX_REFUSALS) {
      const over = refused.get("*") ?? { host: "*", port: 0, reason, count: 0 };
      over.count++;
      if (!refused.has("*")) { refused.set("*", over); onBlocked(over); }
      return;
    }
    const b: Blocked = { host: host.slice(0, 255), port, reason, count: 1 };
    refused.set(id, b);
    onBlocked(b);
  };
  const judge = (host: string, port: number) => decide(rules, host, port, resolveAll, ownAddresses, Boolean(parent));
  const sockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    // A plain http:// request, sent to the proxy with its whole address.
    let url: URL;
    try { url = new URL(req.url ?? ""); } catch { res.writeHead(400).end(); return; }
    if (url.protocol !== "http:") { res.writeHead(400).end("only http:// requests; https goes through CONNECT"); return; }
    const port = Number(url.port || 80);
    const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
    void judge(host, port).then((d) => {
      if (!d.ok) {
        refuse(host, port, d.reason!);
        res.writeHead(403, BLOCK_REASONS[d.reason!], { "Content-Type": "text/plain", "X-Proxy-Error": "network_blocked" });
        return res.end(`network_blocked: ${hostPort(host, port)}: ${BLOCK_REASONS[d.reason!]} (${d.reason})\n`);
      }
      const headers = { ...req.headers };
      for (const h of ["proxy-authorization", "proxy-connection", "connection", "keep-alive"]) delete headers[h];
      const viaParent = d.viaParent && parent;
      const out = http.request({
        host: viaParent ? parent!.host : d.connect, port: viaParent ? parent!.port : port, method: req.method,
        // Through the parent, the request names the checked address; the Host header keeps the name.
        path: viaParent ? `http://${hostPort(d.connect!, port)}${url.pathname}${url.search}` : `${url.pathname}${url.search}`, headers: viaParent && parent!.auth ? { ...headers, "proxy-authorization": parent!.auth } : headers,
        setHost: false,
      }, (answer) => { res.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.headers); answer.pipe(res); });
      out.on("error", () => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy(); });
      req.pipe(out);
    }, () => res.writeHead(500).end());
  });
  server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    if (sockets.size >= MAX_CONNECTIONS * 2) { client.end("HTTP/1.1 429 Too many connections\r\nConnection: close\r\n\r\n"); return; }
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(req.url ?? "");
    if (!m) { client.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
    const host = m[1]!.replace(/^\[(.*)\]$/, "$1");
    const port = Number(m[2]);
    void judge(host, port).then(async (d) => {
      if (!d.ok) {
        refuse(host, port, d.reason!);
        client.end(`HTTP/1.1 403 ${BLOCK_REASONS[d.reason!]}\r\nX-Proxy-Error: network_blocked\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nnetwork_blocked: ${hostPort(host, port)}: ${BLOCK_REASONS[d.reason!]} (${d.reason})\n`);
        return;
      }
      let upstream: net.Socket;
      try { upstream = await open(d.connect!, port, d.viaParent === true); } catch {
        client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        return;
      }
      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));
      upstream.setTimeout(0);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    }, () => client.end("HTTP/1.1 500 Internal Server Error\r\n\r\n"));
  });
  server.on("clientError", (_err, socket) => socket.destroy());
  // Plain http:// requests count against the same limit.
  server.maxConnections = MAX_CONNECTIONS;
  server.headersTimeout = 30_000;
  const socket = join(dir, "proxy.sock");
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, () => resolve()); });
  // The run's user connects to it (see ROOT for who else could).
  await chmod(socket, 0o666);
  return {
    dir,
    blocked: () => [...refused.values()],
    close() {
      server.close();
      for (const s of sockets) s.destroy();
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* left behind */ }
    },
  };
}

// ---------- the gateway's socket ----------

/** Where the gateway also listens, for runs in the sandbox (see gateway.ts). */
export const gatewaySocket = () => join(GATEWAY_DIR, "gateway.sock");

/** Removes what a server before this one left (the folder is on the container's /tmp). */
export function cleanSandboxFolder(): void {
  for (const dir of [ROOT, GATEWAY_DIR]) {
    if (!existsSync(dir)) continue;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* not ours */ }
  }
}

// ---------- starting a run in it ----------

/**
 * How to start a client token's session (not in the sandbox: it keeps the container's
 * network and its own space as before) so that it cannot make namespaces of its own:
 * the container allows them for the sandbox, not for such sessions.
 */
export function lockedLaunch(space: Space, cwd: string, command: string, args: string[]): { file: string; args: string[] } {
  if (!space.user) throw new SandboxError("only a client's space runs locked", 500, "internal_error");
  const [file, all] = asUser(space.user, "bwrap", [
    "--unshare-user", "--disable-userns", "--dev-bind", "/", "/", "--chdir", cwd,
    "--", "/bin/sh", "-c", "umask 077; exec \"$@\"", "sh", command, ...args,
  ]);
  return { file, args: all };
}

/** The environment a run gets inside, on top of the space's. */
export function sandboxEnv(): Record<string, string> {
  const proxy = `http://127.0.0.1:${PROXY_PORT}`;
  return {
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
    NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1",
    // Not passed to tools that would try to reach it directly.
    ALL_PROXY: "", all_proxy: "",
    // Claude Code's own calls besides the model (telemetry, error reports, feature flags)
    // would only be refused by the run's proxy and fill the record with network_blocked.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

/**
 * How to start `command` in the sandbox, as the space's user, in the folder `cwd`. The
 * relays to the gateway and the proxy are started first; the command starts when both
 * listen.
 */
export function sandboxLaunch(space: Space, cwd: string, command: string, args: string[], net: RunNet): { file: string; args: string[] } {
  if (!space.user || !space.tmp) throw new SandboxError("only a client's or an end user's space runs in the sandbox", 500, "internal_error");
  const base = join(space.home, "..");
  const hide = HIDDEN.flatMap((d) => (existsSync(d) ? ["--tmpfs", d] : []));
  const gwPort = config.gatewayPort;
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");
  const script = [
    "umask 077",
    `prlimit --nproc=${MAX_PROCESSES}:${MAX_PROCESSES} --pid $$`,
    `socat TCP-LISTEN:${PROXY_PORT},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${INSIDE}/proxy.sock 2>/dev/null &`,
    `socat TCP-LISTEN:${gwPort},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${INSIDE}/gateway.sock 2>/dev/null &`,
    `i=0; while [ $i -lt 200 ]; do grep -q ":${hex(PROXY_PORT)} 00000000:0000 0A" /proc/net/tcp && grep -q ":${hex(gwPort)} 00000000:0000 0A" /proc/net/tcp && break; sleep 0.01; i=$((i+1)); done`,
    'exec "$@"',
  ].join("\n");
  const bw = [
    ...bwrapBase(),
    ...hide,
    "--tmpfs", "/dev/shm",
    // Every space is hidden, then this one is put back.
    "--tmpfs", config.spacesDir,
    "--bind", base, base,
    "--dir", INSIDE,
    "--bind", net.dir, INSIDE,
    "--ro-bind", gatewaySocket(), `${INSIDE}/gateway.sock`,
    "--chdir", cwd,
    "--", "/bin/sh", "-c", script, "sh", command, ...args,
  ];
  const [file, all] = asUser(space.user, "bwrap", bw);
  return { file, args: all };
}
