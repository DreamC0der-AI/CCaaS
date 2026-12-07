// CCaaS server: a small HTTP API over Claude Code sessions, plus the web client.
// See docs/API.md for the API. The web client uses exactly this API.
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import {
  initToken, isAuthorized, loginCookie, recordLoginFailure, tokenMatches,
} from "./auth.js";
import { config, MODELS, PERMISSION_MODES } from "./config.js";
import { checkAttachments, FileError, listFiles, receiveFile, removeFile, sendFile } from "./files.js";
import { answerPermission, claudeStatus, interruptTurn, isRunning, startTurn, stopAll, TurnError } from "./runner.js";
import {
  createSession, deleteSession, getSession, isSessionId, listSessions, loadStore, readEvents,
  subscribe, updateMeta, type LiveMessage, type StoredEvent,
} from "./store.js";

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
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'",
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

  if (route === "GET /health") return json(res, 200, { ok: true, version: VERSION });

  if (route === "POST /login") {
    const body = await readJson(req);
    if (!tokenMatches(body.token)) {
      if (recordLoginFailure(ip)) {
        await new Promise((r) => setTimeout(r, 1000));
        throw new HttpError(429, "too many wrong tokens, slow down");
      }
      throw new HttpError(401, "wrong token");
    }
    return json(res, 200, { ok: true }, { "Set-Cookie": loginCookie(String(body.token), 60 * 60 * 24 * 30) });
  }
  if (route === "POST /logout") return json(res, 200, { ok: true }, { "Set-Cookie": loginCookie("", 0) });

  if (!isAuthorized(req)) throw new HttpError(401, "login required");

  if (route === "GET /status") {
    return json(res, 200, {
      version: VERSION,
      claude: await claudeStatus(),
      defaults: { permissionMode: config.permissionMode, model: config.model ?? null },
      permissionModes: PERMISSION_MODES,
      models: MODELS,
    });
  }

  if (route === "GET /sessions") return json(res, 200, { sessions: listSessions() });

  if (route === "POST /sessions") {
    const body = await readJson(req);
    return json(res, 201, {
      session: createSession({
        title: optString(body.title, "title"),
        model: checkedModel(body.model),
        permissionMode: checkedMode(body.permissionMode),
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
      // Any of title, model and permissionMode. Model and mode apply from the next turn.
      const body = await readJson(req);
      const patch: { title?: string; model?: string; permissionMode?: string } = {};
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
      if (Object.keys(patch).length === 0) throw new HttpError(400, "send title, model or permissionMode");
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
      const text = optString(body.text, "text")?.trim() || (attachments.length ? "See the attached files." : "");
      if (!text) throw new HttpError(400, "text is required");
      const wait = url.searchParams.get("wait") === "1" || body.wait === true;
      const abort = new AbortController();
      req.on("close", () => abort.abort());
      const fromSeq = session.lastSeq;
      const waiting = wait ? waitForTurn(id, fromSeq, abort.signal) : undefined;
      let seq: number;
      try {
        seq = startTurn(id, text, attachments);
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
    const status = err instanceof HttpError || err instanceof TurnError || err instanceof FileError ? err.status : 500;
    if (status === 500) console.error(err);
    if (res.headersSent) return res.end();
    json(res, status, { error: status === 500 ? "internal error" : (err as Error).message });
  });
});

const { source } = initToken();
loadStore();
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
