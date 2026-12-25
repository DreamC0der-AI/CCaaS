// What the console reads and writes: the HTTP API, with the shape of each answer.

/** Where the API lives. The version is part of the path. */
const API = "/api/v1";

export class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }

let onLoggedOut: () => void = () => {};
export const whenLoggedOut = (f: () => void) => { onLoggedOut = f; };

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith("/login")) onLoggedOut();
  if (!res.ok) throw new ApiError(res.status, data.error ?? `HTTP ${res.status}`);
  return data as T;
}
export const health = () => fetch(`${API}/health`).then((r) => r.json());
const e = encodeURIComponent;
const query = (q: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
};

export interface RequestDef {
  credit: number;
  model: string;
  systemPrompt?: string;
  /** The only tools the agent may use; left out, the backend's own choice. */
  tools?: string[];
  subAgents?: boolean;
  /** How hard the model thinks; left out, the model's own default. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  limits?: { modelCalls?: number; costUsd?: number; minutes?: number };
  /** What a run may reach on the network; left out, only the model. */
  network?: { allow?: string[]; publicInternet?: boolean };
  input?: Record<string, unknown>;
  text?: boolean;
}
export interface Application {
  name: string;
  title?: string;
  domain: string[];
  /** Web pages that may call the API themselves, by host name. */
  origins?: string[];
  /** "application": the application keeps its users' balances itself, and CCaaS takes no credit for it. */
  balances?: "application";
  /** What its calls cost since midnight on the server's clock: what the daily limit is held against. */
  spentTodayUsd: number;
  /** What one credit is worth in US dollars, when the owner has set it. */
  creditUsd?: number;
  dailyUsd?: number;
  requests: Record<string, RequestDef>;
  enabled: boolean;
  topupTokenId?: string;
  source?: "file";
  fileMissing?: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface Tokens { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }
/**
 * One call to an agent. The server's answer also has the user token and the credit; the
 * console shows neither, so they are not named here.
 */
export interface Run {
  /** When it ended. */
  ts: string;
  application: string;
  /** The request type: which of the application's registered calls it was. */
  request: string;
  /** The TaskId: the application's own name for the task. Never taken apart. */
  trackId: string;
  /** The application's own number for this call within the task, when it gives one. */
  callId?: string;
  model: string; outcome: string; overLimit?: string; durationMs?: number;
  cost?: { modelCalls?: number; simulatedUsd?: number; tokens?: Tokens; unpriced?: string[] };
  /** What the sandbox refused the run (network_blocked). */
  blocked?: { host: string; port: number; reason: string; count: number }[];
}
export interface PriceLine { model: string; input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; source: "default" | "owner" }
export interface Session {
  id: string; title: string; model?: string; systemPrompt?: string; application?: string; request?: string; userToken?: string; trackId?: string;
  status?: string; createdAt: string; updatedAt: string; turns?: number; totalCostUsd?: number;
}
/** What a task used and what of it runs now (GET /tasks/:trackId/usage). Calls are newest first. */
export interface TaskUsage {
  running: { callId: string | null; request: string; startedAt: string }[];
  calls: (Pick<Run, "request" | "model" | "outcome" | "overLimit" | "blocked"> & { callId: string | null; endedAt: string; durationMs: number | null; cost: Run["cost"] | null })[];
}
/** Calls that were refused before they ran, by reason. */
export interface Refusal { application: string; code: string; count: number; lastAt: string }
export interface SessionEvent { type: string; seq: number; ts: string; [more: string]: unknown }
export interface FileProblem { file: string; application?: string; message: string }

/** A backup of the data folder (GET /backups). */
export interface Backup { name: string; kind: "auto" | "manual"; createdAt: string; bytes: number }

export const get = {
  status: () => api("GET", "/status"),
  applications: () => api<{ applications: Application[]; files: { folder: string | null; problems: FileProblem[] } }>("GET", "/applications"),
  application: async (name: string): Promise<Application> => {
    const { applications } = await get.applications();
    const app = applications.find((a) => a.name === name);
    if (!app) throw new ApiError(404, `没有叫 ${name} 的应用。`);
    return app;
  },
  prices: () => api<{ prices: PriceLine[] }>("GET", "/prices").then((r) => r.prices),
  backends: () => api<{ backends: { name: string; title: string; agent: boolean }[] }>("GET", "/backends").then((r) => r.backends),
  records: () => api<{ applications: { name: string; registered: boolean }[] }>("GET", "/records").then((r) => r.applications),
  backups: () => api<{ folder: string; keep: number; hour: number; backups: Backup[] }>("GET", "/backups"),
  /** Calls, newest first. Without an application: of every application that is registered. */
  runs: (q: { application?: string; search?: string; days?: number; limit: number; offset?: number }) =>
    api<{ runs: Run[]; total: number }>("GET", `/runs${query({ ...q, registered: q.application ? undefined : 1 })}`),
  /** Refused calls of so many days; the server counts them by day (UTC), so the first day is whole. */
  refusals: (days: number) => api<{ refusals: Refusal[] }>("GET", `/refusals${query({ days })}`).then((r) => r.refusals),
  /** One task of an application, by its exact TaskId; undefined when there is none. */
  usage: (application: string, trackId: string) => api<{ usage: TaskUsage }>("GET", `/tasks/${e(trackId)}/usage${query({ application })}`)
    .then((r): TaskUsage | undefined => r.usage, (err) => { if (err instanceof ApiError && err.status === 404) return undefined; throw err; }),
  /** How much runs now, and what waits. */
  tasks: () => api<{ running: number; limit: number; queued: number }>("GET", "/tasks"),
  /** The sessions that are no application's, latest first. */
  ownSessions: (limit: number) => api<{ sessions: Session[]; nextCursor: string | null }>("GET", `/sessions?limit=${limit}&application=`),
};

export const put = {
  /** Replaces what an application is: its title, callers, requests and whether it is on. */
  application: (app: Application, change: Partial<Pick<Application, "title" | "domain" | "origins" | "requests" | "enabled">>) =>
    api<{ application: Application }>("PUT", `/applications/${e(app.name)}`, { title: app.title, domain: app.domain, origins: app.origins, requests: app.requests, enabled: app.enabled, ...change }),
  newApplication: (body: { name: string; title?: string; domain: string[]; requests: Record<string, RequestDef> }) =>
    api<{ application: Application; key: string }>("POST", "/applications", { ...body, enabled: true }),
  deleteApplication: (name: string) => api("DELETE", `/applications/${e(name)}`),
  dailyCap: (name: string, dailyUsd: number | null) => api("PUT", `/applications/${e(name)}/daily-cap`, { dailyUsd }),
  newKey: (name: string) => api<{ key: string }>("POST", `/applications/${e(name)}/key`, {}),
  newTopupKey: (name: string) => api<{ key: string }>("POST", `/applications/${e(name)}/topup-key`, {}),
  removeTopupKey: (name: string) => api("DELETE", `/applications/${e(name)}/topup-key`),
  credit: (application: string, userToken: string, credits: number, note?: string) => api("POST", "/quotas", { application, userToken, credits, note }),
  price: (model: string, body: Record<string, number>) => api("PUT", `/prices/${e(model)}`, body),
  resetPrice: (model: string) => api("DELETE", `/prices/${e(model)}`),
  forget: (name: string) => api("DELETE", `/records/${e(name)}`),
  backup: () => api<{ backup: Backup }>("POST", "/backups", {}),
};
