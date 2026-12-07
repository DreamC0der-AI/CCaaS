// CCaaS server: a small HTTP API over Claude Code sessions, plus the web client.
// See docs/API.md for the API. The web client uses exactly this API.
import { createReadStream, existsSync, statSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import {
  initToken, isAuthorized, ISSUED_TTL_SEC, issueToken, loginCookie, recordLoginFailure, requestToken, revokeToken,
  tokenMatches,
} from "./auth.js";
import { config, MODELS, PERMISSION_MODES } from "./config.js";
import { checkAttachments, FileError, listFiles, receiveFile, removeFile, sendFile } from "./files.js";
import { GitError, gitClone, gitInfo } from "./git.js";
import { emailLoginEnabled, redeemLoginCode, requestLoginLink } from "./mail.js";
import {
  answerPermission, claudeStatus, interruptTurn, isRunning, knownConnectors, lastPrompt, startTurn, stopAll, TurnError,
} from "./runner.js";
import {
  createSession, deleteSession, getSession, isSessionId, listSessions, loadStore, readEvents,
  subscribe, updateMeta, type LiveMessage, type SessionMeta, type StoredEvent,
} from "./store.js";
import { backfillUsage, usageByDay } from "./usage.js";

const VERSION = "0.1.0";
const MAX_BODY = 1024 * 1024;

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  // Requiring JSON keeps cross-site form posts out (on top of the SameSite=Strict cookie).
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) {
    throw new HttpError(415, "send Content-Type: application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch { /* fall through */ }
  throw new HttpError(400, "body must be a JSON object");
}

const optString = (v: unknown, name: string): string | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new HttpError(400, `${name} must be a string`);
  return v;
};

const checkedMode = (v: unknown): string | undefined => {
  const mode = optString(v, "permissionMode");
  if (mode && !(PERMISSION_MODES as readonly string[]).includes(mode)) {
    throw new HttpError(400, `permissionMode must be one of ${PERMISSION_MODES.join(", ")}`);
  }
  return mode;
};

const checkedModel = (v: unknown): string | undefined => {
  const model = optString(v, "model");
  if (model && !/^[\w.\-\[\]:]{1,100}$/.test(model)) throw new HttpError(400, "model has unexpected characters");
  return model;
};

const checkedPrompt = (v: unknown): string | undefined => {
  const text = optString(v, "systemPrompt")?.trim();
  if (text && text.length > 20_000) throw new HttpError(400, "systemPrompt is longer than 20000 characters");
  return text || undefined;
};

const checkedConnectors = (v: unknown): string[] | undefined => {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 100 || v.some((n) => typeof n !== "string" || !n || n.length > 200)) {
    throw new HttpError(400, "disabledConnectors must be a list of connector names");
  }
  return v.length ? [...new Set(v as string[])] : undefined;
};

/**
 * A working folder chosen for a session: a path inside the workspace (relative paths
 * count from the workspace root). It is created if missing. Sessions may share one.
 */
async function checkedFolder(v: unknown): Promise<string | undefined> {
  const given = optString(v, "cwd")?.trim();
  if (!given) return undefined;
  if (given.length > 500 || given.includes("\0")) throw new HttpError(400, "cwd is not a usable path");
  const path = resolve(config.workspaceRoot, given);
  if (!path.startsWith(config.workspaceRoot + sep)) throw new HttpError(400, `cwd must be inside ${config.workspaceRoot}`);
  await mkdir(path, { recursive: true });
  const [root, real] = await Promise.all([realpath(config.workspaceRoot), realpath(path)]);
  if (!real.startsWith(root + sep)) throw new HttpError(400, `cwd must be inside ${config.workspaceRoot}`);
  return path;
}

// ---------- static files (the web client) ----------

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
};
const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function serveStatic(res: ServerResponse, path: string): void {
  const rel = normalize(path === "/" ? "/index.html" : path);
  const file = join(config.webDir, rel);
  if (!file.startsWith(config.webDir) || !existsSync(file) || !statSync(file).isFile()) {
    throw new HttpError(404, "not found");
  }
  res.writeHead(200, {
    "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
    "Cache-Control": "no-cache",
    ...SECURITY_HEADERS,
  });
  createReadStream(file).pipe(res);
}

// ---------- event stream (SSE) ----------

function streamEvents(req: IncomingMessage, res: ServerResponse, id: string, after: number): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (name: string, data: unknown, seq?: number) => {
    res.write(`${seq !== undefined ? `id: ${seq}\n` : ""}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // Subscribe first and buffer, then replay the log, so nothing falls between the two.
  let replaying = true;
  let sent = after;
  const buffered: LiveMessage[] = [];
  const deliver = (m: LiveMessage) => {
    if (m.kind === "event") {
      if (m.event.seq <= sent) return;
      sent = m.event.seq;
      send("event", m.event, m.event.seq);
    } else if (m.kind === "delta") send("delta", m.data);
    else if (m.kind === "meta") send("meta", m.meta);
    else { send("deleted", {}); res.end(); }
  };
  const unsubscribe = subscribe(id, (m) => (replaying ? buffered.push(m) : deliver(m)));
  for (const event of readEvents(id, after)) deliver({ kind: "event", event });
  send("meta", getSession(id));
  replaying = false;
  for (const m of buffered) deliver(m);
  send("ready", { lastSeq: sent });

  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
  req.on("close", () => { clearInterval(heartbeat); unsubscribe(); });
}

/** Resolves when the turn that is running on this session ends; returns its events. */
function waitForTurn(id: string, fromSeq: number, signal: AbortSignal): Promise<StoredEvent[]> {
  return new Promise((resolve) => {
    const events: StoredEvent[] = [];
    const done = () => { unsubscribe(); resolve(events); };
    const unsubscribe = subscribe(id, (m) => {
      if (m.kind === "deleted") return done();
      if (m.kind !== "event" || m.event.seq <= fromSeq) return;
      events.push(m.event);
      if (m.event.type === "turn_end") done();
    });
    signal.addEventListener("abort", done);
  });
}

// ---------- API ----------

async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? "GET";
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  const route = `${method} /${parts.slice(1).join("/")}`;
  const ip = req.socket.remoteAddress ?? "?";

  const https = req.headers["x-forwarded-proto"] === "https";
  if (route === "GET /health") return json(res, 200, { ok: true, version: VERSION, emailLogin: emailLoginEnabled() });

  if (route === "POST /login") {
    const body = await readJson(req);
    if (!tokenMatches(body.token)) {
      if (recordLoginFailure(ip)) {
        await new Promise((r) => setTimeout(r, 1000));
        throw new HttpError(429, "too many wrong tokens, slow down");
      }
      throw new HttpError(401, "wrong token");
    }
    return json(res, 200, { ok: true }, { "Set-Cookie": loginCookie(String(body.token), 60 * 60 * 24 * 30, https) });
  }
  if (route === "POST /login/email") {
    // The answer is the same whether or not the address is the owner's.
    const email = optString((await readJson(req)).email, "email");
    if (emailLoginEnabled() && email) {
      await requestLoginLink(email).catch((err) => console.error("could not send the login mail:", err));
    }
    return json(res, 200, { ok: true });
  }
  if (route === "POST /login/code") {
    const body = await readJson(req);
    if (!redeemLoginCode(body.code)) {
      if (recordLoginFailure(ip)) await new Promise((r) => setTimeout(r, 1000));
      throw new HttpError(401, "this login link is wrong, used already, or older than 15 minutes");
    }
    const login = issueToken();
    return json(res, 200, { ok: true, ...login }, { "Set-Cookie": loginCookie(login.token, ISSUED_TTL_SEC, https) });
  }
  if (route === "POST /logout") {
    revokeToken(requestToken(req));
    return json(res, 200, { ok: true }, { "Set-Cookie": loginCookie("", 0, https) });
  }

  if (!isAuthorized(req)) throw new HttpError(401, "login required");

  if (route === "GET /status") {
    return json(res, 200, {
      version: VERSION,
      claude: await claudeStatus(),
      defaults: { permissionMode: config.permissionMode, model: config.model ?? null },
      permissionModes: PERMISSION_MODES,
      models: MODELS,
      connectors: knownConnectors(),
      workspaceRoot: config.workspaceRoot,
    });
  }

  if (route === "GET /usage") {
    const tz = Number(url.searchParams.get("tz")) || 0;
    const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 30, 1), 366);
    return json(res, 200, { days: usageByDay(Math.max(-900, Math.min(900, tz)), days) });
  }

  if (route === "GET /sessions") return json(res, 200, { sessions: listSessions() });

  if (route === "POST /sessions") {
    const body = await readJson(req);
    return json(res, 201, {
      session: createSession({
        title: optString(body.title, "title"),
        model: checkedModel(body.model),
        permissionMode: checkedMode(body.permissionMode),
        systemPrompt: checkedPrompt(body.systemPrompt),
        disabledConnectors: checkedConnectors(body.disabledConnectors),
        cwd: await checkedFolder(body.cwd),
      }),
    });
  }

  if (parts[1] === "sessions" && parts[2]) {
    const id = parts[2];
    const session = isSessionId(id) ? getSession(id) : undefined;
    if (!session) throw new HttpError(404, "no such session");
    const sub = `${method} ${parts.slice(3).join("/")}`;

    if (sub === "GET ") return json(res, 200, { session });

    if (sub === "PATCH ") {
      // Any of the settings below. They apply from the next turn.
      const body = await readJson(req);
      const patch: Partial<SessionMeta> = {};
      if ("title" in body) {
        const title = optString(body.title, "title")?.trim();
        if (!title) throw new HttpError(400, "title cannot be empty");
        patch.title = title.slice(0, 120);
      }
      if ("model" in body) patch.model = checkedModel(body.model); // null or "" means Claude Code's default
      if ("permissionMode" in body) {
        patch.permissionMode = checkedMode(body.permissionMode);
        if (!patch.permissionMode) throw new HttpError(400, "permissionMode cannot be empty");
      }
      if ("systemPrompt" in body) patch.systemPrompt = checkedPrompt(body.systemPrompt);
      if ("disabledConnectors" in body) patch.disabledConnectors = checkedConnectors(body.disabledConnectors);
      if ("cwd" in body) {
        // Claude Code keeps a conversation per folder, so the folder is fixed once the conversation exists.
        if (session.turns > 0) throw new HttpError(409, "the working folder can only be changed before the first message");
        patch.cwd = await checkedFolder(body.cwd);
        if (!patch.cwd) throw new HttpError(400, "cwd cannot be empty");
      }
      if (Object.keys(patch).length === 0) throw new HttpError(400, "nothing to change");
      return json(res, 200, { session: updateMeta(id, patch) });
    }

    if (sub === "DELETE ") {
      if (isRunning(id)) interruptTurn(id);
      deleteSession(id, url.searchParams.get("keepWorkspace") !== "1");
      return json(res, 200, { ok: true });
    }

    if (sub === "GET events") {
      const after = Number(url.searchParams.get("after") ?? req.headers["last-event-id"] ?? 0) || 0;
      if ((req.headers.accept ?? "").includes("text/event-stream")) return streamEvents(req, res, id, after);
      return json(res, 200, { session, events: readEvents(id, after) });
    }

    if (sub === "POST messages") {
      const body = await readJson(req);
      const attachments = await checkAttachments(session.cwd, body.attachments);
      // retry: replace the session's last prompt. Without text, the same prompt is sent again.
      const retry = body.retry === true;
      const old = retry ? lastPrompt(id) : undefined;
      if (retry && !old) throw new HttpError(409, "there is no prompt to retry yet");
      if (old && body.attachments === undefined) attachments.push(...await checkAttachments(session.cwd, old.attachments.map((a) => a.path)).catch(() => []));
      const text = optString(body.text, "text")?.trim() || old?.text || (attachments.length ? "See the attached files." : "");
      if (!text) throw new HttpError(400, "text is required");
      const wait = url.searchParams.get("wait") === "1" || body.wait === true;
      const abort = new AbortController();
      req.on("close", () => abort.abort());
      const fromSeq = session.lastSeq;
      const waiting = wait ? waitForTurn(id, fromSeq, abort.signal) : undefined;
      let seq: number;
      try {
        seq = startTurn(id, text, attachments, retry);
      } catch (err) {
        abort.abort();
        throw err;
      }
      if (!waiting) return json(res, 202, { ok: true, seq });
      const events = await waiting;
      if (abort.signal.aborted) return;
      const result = events.findLast((e) => e.type === "claude" && (e.message as any)?.type === "result");
      const message = result?.message as any;
      return json(res, 200, {
        ok: Boolean(message) && !message.is_error,
        result: message?.result ?? null,
        seq,
        events,
      });
    }

    if (parts[3] === "files") {
      let segments: string[];
      try { segments = parts.slice(4).map(decodeURIComponent); } catch { throw new HttpError(400, "bad file path"); }
      if (method === "GET" && segments.length === 0) return json(res, 200, await listFiles(session.cwd));
      if (method === "GET") {
        const q = url.searchParams;
        return sendFile(res, session.cwd, segments, q.get("download") === "1" ? "download" : q.get("render") === "1" ? "render" : "inline");
      }
      if (method === "PUT") {
        const file = await receiveFile(req, session.cwd, segments, url.searchParams.get("unique") === "1");
        return json(res, 201, { file });
      }
      if (method === "DELETE") {
        await removeFile(session.cwd, segments);
        return json(res, 200, { ok: true });
      }
    }

    if (method === "POST" && parts[3] === "permissions" && parts[4] && parts.length === 5) {
      const body = await readJson(req);
      if (body.behavior !== "allow" && body.behavior !== "deny") throw new HttpError(400, 'behavior must be "allow" or "deny"');
      answerPermission(id, parts[4], body.behavior === "allow", {
        always: body.always === true,
        message: optString(body.message, "message"),
      });
      return json(res, 200, { ok: true });
    }

    if (sub === "GET git") return json(res, 200, await gitInfo(session.cwd));

    if (sub === "POST git/clone") {
      const body = await readJson(req);
      const repoUrl = optString(body.url, "url")?.trim();
      if (!repoUrl) throw new HttpError(400, "url is required");
      if (isRunning(id)) throw new HttpError(409, "wait for the running turn to end");
      const dest = await gitClone(session.cwd, repoUrl, optString(body.branch, "branch")?.trim());
      // Before the first message the session moves into the repository, so Claude works in it.
      if (session.turns === 0) updateMeta(id, { cwd: dest });
      return json(res, 201, { path: dest, session: getSession(id) });
    }

    if (sub === "POST interrupt") return json(res, 200, { ok: true, interrupted: interruptTurn(id) });
  }

  throw new HttpError(404, "not found");
}

// ---------- server ----------

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const handle = async () => {
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return api(req, res, url);
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method not allowed");
    serveStatic(res, url.pathname);
  };
  handle().catch((err) => {
    const status = err instanceof HttpError || err instanceof TurnError || err instanceof FileError || err instanceof GitError ? err.status : 500;
    if (status === 500) console.error(err);
    if (res.headersSent) return res.end();
    json(res, status, { error: status === 500 ? "internal error" : (err as Error).message });
  });
});

const { source } = initToken();
loadStore();
backfillUsage(listSessions().map((s) => ({ sessionId: s.id, events: readEvents(s.id) })));
server.listen(config.port, config.host, () => {
  console.log(`CCaaS ${VERSION} listening on http://${config.host}:${config.port}`);
  // The token itself is never logged. `./ccaas token` prints it.
  console.log(`Login token: ${source === "env" ? "taken from CCAAS_TOKEN" : `${source === "generated" ? "generated, " : ""}stored in ${config.dataDir}/token`}`);
  void claudeStatus().then((s) => {
    console.log(`Claude Code: ${s.installed ? s.version : "NOT INSTALLED"}; ${s.loggedIn ? `logged in (${s.authMethod ?? "ok"})` : "not logged in yet"}`);
  });
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
