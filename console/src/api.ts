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
export interface Run {
  ts: string; application: string; request: string; userToken: string; trackId: string; sessionId: string; model: string; backend: string;
  outcome: string; overLimit?: string; durationMs?: number; credit: number; charged: number;
  cost?: { modelCalls?: number; simulatedUsd?: number; tokens?: Tokens; unpriced?: string[] };
  /** What the sandbox refused the run (network_blocked). */
  blocked?: { host: string; port: number; reason: string; count: number }[];
}
export interface RunTotals { application: string; model: string; runs: number; completed: number; overLimit: number; timedOut: number; charged: number; costUsd: number; tokens: Tokens }
export interface RunSummary {
  application: string; request: string; model: string; runs: number; completed: number; overLimit: number; other: number; creditsCharged: number;
  cost: { total: number; average: number; median: number; p90: number; max: number } | null; costOfAllRuns: number;
}
export interface Quota {
  application: string; userToken: string; balance: number; reserved: number; available: number; updatedAt?: string;
  use?: { runs: number; charged: number; costUsd: number; lastRun: string } | null;
}
export interface LedgerEntry {
  id: number; ts: string; kind: "topup" | "spent" | "returned" | "refused"; application: string; userToken: string; credits: number; balance: number;
  source?: string; note?: string; request?: string; trackId?: string; price?: number; outcome?: string; paymentId?: string; run?: Run;
}
export interface PriceLine { model: string; input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; source: "default" | "owner" }
export interface QuotaPage { quotas: Quota[]; total: number; totals: { balance: number; reserved: number; available: number } }
export type LedgerTotals = Record<string, { lines: number; credits: number } | undefined>;
export interface Session {
  id: string; title: string; model?: string; systemPrompt?: string; application?: string; request?: string; userToken?: string; trackId?: string;
  status?: string; createdAt: string; updatedAt: string; turns?: number; totalCostUsd?: number;
}
export interface SessionEvent { type: string; seq: number; ts: string; [more: string]: unknown }
export interface FileProblem { file: string; application?: string; message: string }

const days = (d: string) => (d === "0" ? undefined : d);

/** A backup of the data folder (GET /backups). */
export interface Backup { name: string; kind: "auto" | "manual"; createdAt: string; bytes: number }

export const get = {
  status: () => api("GET", "/status"),
  applications: () => api<{ applications: Application[]; files: { folder: string | null; problems: FileProblem[] } }>("GET", "/applications"),
  application: async (name: string): Promise<Application> => {
    const { applications } = await get.applications();
    const app = applications.find((a) => a.name === name);
    if (!app) throw new ApiError(404, `There is no application named ${name}.`);
    return app;
  },
  prices: () => api<{ prices: PriceLine[] }>("GET", "/prices").then((r) => r.prices),
  backends: () => api<{ backends: { name: string; title: string; agent: boolean }[] }>("GET", "/backends").then((r) => r.backends),
  records: () => api<{ applications: { name: string; registered: boolean }[] }>("GET", "/records").then((r) => r.applications),
  backups: () => api<{ folder: string; keep: number; hour: number; backups: Backup[] }>("GET", "/backups"),
  runTotals: (q: { application?: string; request?: string; userToken?: string; days: string }) =>
    api<{ totals: RunTotals[] }>("GET", `/runs/totals${query({ ...q, days: days(q.days), registered: q.application ? undefined : 1 })}`).then((r) => r.totals),
  runSummary: (application: string, d: string) => api<{ summary: RunSummary[] }>("GET", `/runs/summary${query({ application, days: days(d) })}`).then((r) => r.summary),
  runs: (q: { application: string; request?: string; userToken?: string; outcome?: string; blocked?: "1"; search?: string; days?: string; limit: number; offset?: number }) =>
    api<{ runs: Run[]; total: number }>("GET", `/runs${query({ ...q, days: q.days === undefined ? undefined : days(q.days) })}`),
  users: (q: { application: string; search?: string; sort: string; limit: number; offset: number; days: string }) =>
    api<QuotaPage>("GET", `/quotas${query({ ...q, days: days(q.days), use: 1 })}`),
  user: async (application: string, userToken: string): Promise<Quota> =>
    (await api<{ quotas: Quota[] }>("GET", `/quotas${query({ application, userToken })}`)).quotas[0] ?? { application, userToken, balance: 0, reserved: 0, available: 0 },
  ledger: (q: { application: string; userToken?: string; search?: string; kind?: string; before?: number; limit: number }) =>
    api<{ entries: LedgerEntry[] }>("GET", `/quotas/ledger${query({ ...q, runs: 1 })}`).then((r) => r.entries),
  /** The sessions of one application, latest first; of none, with an empty name. */
  sessions: (application: string, limit: number) => api<{ sessions: Session[]; nextCursor: string | null }>("GET", `/sessions?limit=${limit}&application=${encodeURIComponent(application)}`),
  ledgerTotals: (q: { application: string; userToken?: string; days?: string }) =>
    api<{ totals: LedgerTotals }>("GET", `/quotas/totals${query({ ...q, days: q.days === undefined ? undefined : days(q.days) })}`).then((r) => r.totals),
};

export const put = {
  /** Replaces what an application is: its title, callers, requests and whether it is on. */
  application: (app: Application, change: Partial<Pick<Application, "title" | "domain" | "requests" | "enabled">>) =>
    api<{ application: Application }>("PUT", `/applications/${e(app.name)}`, { title: app.title, domain: app.domain, requests: app.requests, enabled: app.enabled, ...change }),
  newApplication: (body: { name: string; title?: string; domain: string[]; requests: Record<string, RequestDef> }) =>
    api<{ application: Application; key: string }>("POST", "/applications", { ...body, enabled: true }),
  deleteApplication: (name: string) => api("DELETE", `/applications/${e(name)}`),
  dailyCap: (name: string, dailyUsd: number | null) => api("PUT", `/applications/${e(name)}/daily-cap`, { dailyUsd }),
  rate: (name: string, creditUsd: number | null) => api("PUT", `/applications/${e(name)}/credit-rate`, { creditUsd }),
  newKey: (name: string) => api<{ key: string }>("POST", `/applications/${e(name)}/key`, {}),
  newTopupKey: (name: string) => api<{ key: string }>("POST", `/applications/${e(name)}/topup-key`, {}),
  removeTopupKey: (name: string) => api("DELETE", `/applications/${e(name)}/topup-key`),
  credit: (application: string, userToken: string, credits: number, note?: string) => api("POST", "/quotas", { application, userToken, credits, note }),
  price: (model: string, body: Record<string, number>) => api("PUT", `/prices/${e(model)}`, body),
  resetPrice: (model: string) => api("DELETE", `/prices/${e(model)}`),
  forget: (name: string) => api("DELETE", `/records/${e(name)}`),
  backup: () => api<{ backup: Backup }>("POST", "/backups", {}),
};
