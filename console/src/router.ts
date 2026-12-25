// Where the owner is, is in the address: everything after the # is the page and what it
// is narrowed to. So Back, a reload and a link all lead to the same page.

export interface Place {
  /** The parts of the path, decoded: ["apps", "chat", "tasks", "t-1"]. */
  path: string[];
  query: URLSearchParams;
}

export function place(): Place {
  const raw = location.hash.replace(/^#/, "") || "/";
  const cut = raw.indexOf("?");
  const path = (cut < 0 ? raw : raw.slice(0, cut)).split("/").filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  return { path, query: new URLSearchParams(cut < 0 ? "" : raw.slice(cut + 1)) };
}

const e = encodeURIComponent;
const withQuery = (path: string, q?: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q ?? {})) if (v !== undefined && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `${path}?${s}` : path;
};

/** The addresses of the pages. */
export const at = {
  home: (q?: Record<string, string | undefined>) => withQuery("/", q),
  issues: () => "/issues",
  issue: (id: string) => `/issues/${e(id)}`,
  cost: (q?: Record<string, string | undefined>) => withQuery("/cost", q),
  system: () => "/system",
  session: (id: string) => `/system/sessions/${e(id)}`,
  newApp: () => "/new",
  app: (name: string, q?: Record<string, string | undefined>) => withQuery(`/apps/${e(name)}`, q),
  task: (app: string, taskId: string) => `/apps/${e(app)}/tasks/${e(taskId)}`,
  settings: (app: string) => `/apps/${e(app)}/settings`,
  request: (app: string, request: string) => `/apps/${e(app)}/requests/${e(request)}`,
  newRequest: (app: string) => `/apps/${e(app)}/new-request`,
};

/** Goes to a page. `replace`: without a step in the history, for a filter that changes as it is typed. */
export function go(to: string, replace = false): void {
  if (replace) { history.replaceState(null, "", `#${to}`); window.dispatchEvent(new HashChangeEvent("hashchange")); }
  else if (location.hash === `#${to}`) window.dispatchEvent(new HashChangeEvent("hashchange"));
  else location.hash = to;
}
