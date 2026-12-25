// What the pages make of the record of calls: tasks (the calls that share a TaskId), the
// sums of an application, and the exceptions. CCaaS knows an application, a request type,
// a TaskId and numbers. What a task was for and for whom is the application's business.
import { type Application, get, type Refusal, type Run, type Tokens } from "./api.js";
import { chip, count, h, usd, when } from "./ui.js";

const HOUR = 3_600_000, DAY = 24 * HOUR;

// ---------- the calls ----------

const PAGE = 1000, MOST = 10;
/** `refused`: calls that were turned away before they ran, of the last 30 days; `refusedLately`: of today and yesterday. */
export interface Calls { runs: Run[]; total: number; refused: Refusal[]; refusedLately: Refusal[] }
let kept: { at: number; calls: Promise<Calls> } | undefined;
/** Forgets what was read, so that the next page reads it again. */
export const forgetCalls = () => { kept = undefined; };

/** The calls of the last 30 days, newest first: at most 10,000, with how many there are. Read again after 15 seconds. */
export function recentCalls(): Promise<Calls> {
  if (kept && Date.now() - kept.at < 15_000) return kept.calls;
  const read = async (): Promise<Calls> => {
    const [first, refused, refusedLately] = await Promise.all([get.runs({ days: 31, limit: PAGE }), get.refusals(30), get.refusals(1)]);
    const pages = Math.min(MOST, Math.ceil(first.total / PAGE));
    const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => get.runs({ days: 31, limit: PAGE, offset: (i + 1) * PAGE })));
    return { runs: [first, ...rest].flatMap((p) => p.runs), total: first.total, refused, refusedLately };
  };
  const calls = read();
  kept = { at: Date.now(), calls };
  calls.catch(() => { kept = undefined; });
  return calls;
}

export const endOf = (r: Run) => new Date(r.ts).getTime();
export const startOf = (r: Run) => endOf(r) - (r.durationMs ?? 0);
export const costOf = (r: Run) => r.cost?.simulatedUsd ?? 0;
/** What went in, the cache included, and what came out. */
export const tokensIn = (t?: Tokens) => (t ? t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h : 0);
export const tokensOut = (t?: Tokens) => t?.output ?? 0;

export interface Sum { calls: number; bad: number; usd: number; in: number; out: number }
export function sumOf(runs: Run[]): Sum {
  const s: Sum = { calls: 0, bad: 0, usd: 0, in: 0, out: 0 };
  for (const r of runs) { s.calls++; if (isBad(r.outcome)) s.bad++; s.usd += costOf(r); s.in += tokensIn(r.cost?.tokens); s.out += tokensOut(r.cost?.tokens); }
  return s;
}

// ---------- how a call ended ----------

/** The endings of server/src/outcomes.ts in Chinese. `bad`: something went wrong; a call that was stopped or deleted on purpose is not. */
const ENDINGS: Record<string, { label: string; tone?: "ok" | "warn" | "bad"; bad?: boolean; why?: string; todo?: string }> = {
  completed: { label: "完成", tone: "ok" },
  over_limit: { label: "超出用量上限", tone: "bad", bad: true, why: "调用用到了这个 request type 的上限，CCaaS 把它停掉了。", todo: "把下面的 TaskId 交给应用查原因。确实需要更多用量，再调高这个 request type 的上限。" },
  timed_out: { label: "超时", tone: "warn", bad: true, why: "调用跑得太久，被停掉了。", todo: "偶尔一次不用管。一直出现，就让应用拿 TaskId 去查，或者调高这个 request type 的时间上限。" },
  failed: { label: "出错", tone: "bad", bad: true, why: "调用结束了，但是没有得到结果。", todo: "先看系统页的 Claude 登录是否正常，再让应用拿 TaskId 去查。" },
  not_started: { label: "没有启动", tone: "bad", bad: true, why: "调用没能开始跑。", todo: "看系统页有没有提示，比如沙箱没有打开。" },
  server_restarted: { label: "服务重启", tone: "warn", bad: true, why: "CCaaS 重启时调用正在跑，被中断了。", todo: "不用处理。要不要重跑由应用决定。" },
  interrupted: { label: "已停止" },
  deleted: { label: "已删除" },
};
export const isBad = (outcome: string) => ENDINGS[outcome]?.bad ?? !(outcome in ENDINGS);
export const endingLabel = (outcome: string) => ENDINGS[outcome]?.label ?? "出错";
export const endingChip = (outcome: string) => chip(endingLabel(outcome), outcome in ENDINGS ? ENDINGS[outcome]!.tone : "bad");
const LIMITS: Record<string, string> = { modelCalls: "模型调用次数", costUsd: "花费", minutes: "时间" };
export const limitName = (limit: string) => LIMITS[limit] ?? limit;
export const blockedAddresses = (runs: Run[]) => [...new Set(runs.flatMap((r) => (r.blocked ?? []).map((b) => `${b.host}:${b.port}`)))];

// ---------- calls that were refused ----------

const REFUSED: Record<string, { label: string; why: string; todo: string; bad?: boolean }> = {
  domain_not_allowed: { label: "来源地址没有登记", bad: true, why: "有人用这个应用的 key，从没有登记的地址调用，CCaaS 拒绝了。", todo: "如果应用刚换了服务器，就在设置里改来源地址。如果不是，key 可能泄露了，请换一个 key。" },
  request_not_allowed: { label: "request type 没有登记", why: "应用调用了没有登记的 request type，CCaaS 拒绝了。", todo: "让应用检查代号。确实要用，就先在设置里登记。" },
  invalid_input: { label: "输入格式不对", why: "应用发来的输入不符合登记的格式，CCaaS 拒绝了。", todo: "让应用检查它发的输入，或者更新这个 request type 的输入格式。" },
  daily_cap_reached: { label: "到了每日上限", why: "应用当天的花费到了上限，CCaaS 拒绝了新的调用。", todo: "用量正常就调高每日上限。不正常，就让应用查任务从哪里来。" },
  application_disabled: { label: "应用已停用", why: "应用已停用，但是它还在调用。", todo: "要继续用就在设置里启用。不用了，就让应用停止调用。" },
  tasks_only: { label: "用了任务以外的接口", why: "应用的 key 只能发任务，它调用了别的接口，CCaaS 拒绝了。", todo: "让应用只用任务接口。如果不是应用自己调用的，请换一个 key。" },
};
export const refusalLabel = (code: string) => REFUSED[code]?.label ?? code;

// ---------- tasks ----------

export interface Task { app: string; id: string; calls: Run[]; start: number; end: number; busyMs: number; status: string; retried: number; blocked: boolean; sum: Sum }

/** How long at least one of the calls was running: calls side by side count once, the time between two calls does not. */
function busy(calls: Run[]): number {
  let total = 0, until = 0;
  for (const r of [...calls].sort((a, b) => startOf(a) - startOf(b))) { total += Math.max(0, endOf(r) - Math.max(until, startOf(r))); until = Math.max(until, endOf(r)); }
  return total;
}

/**
 * The calls as tasks, the latest first. Calls with the same callId are tries of one call; an
 * application that gives none is taken to try again with the same request type. A task went
 * wrong when the last try of one of its calls did; a failure made up for is only counted.
 */
export function tasksOf(runs: Run[]): Task[] {
  const groups = new Map<string, Run[]>();
  for (const r of runs) { const key = `${r.application}\n${r.trackId}`; const g = groups.get(key); if (g) g.push(r); else groups.set(key, [r]); }
  return [...groups.values()].map((g): Task => {
    const calls = [...g].sort((a, b) => startOf(a) - startOf(b));
    const last = new Map<string, Run>();
    for (const r of [...calls].sort((a, b) => endOf(a) - endOf(b))) last.set(r.callId === undefined ? `type ${r.request}` : `call ${r.callId}`, r);
    const ends = [...last.values()];
    const wrong = ends.find((r) => isBad(r.outcome));
    const status = wrong?.outcome ?? ends.find((r) => r.outcome !== "completed")?.outcome ?? "completed";
    return {
      app: calls[0]!.application, id: calls[0]!.trackId, calls, start: startOf(calls[0]!), end: Math.max(...calls.map(endOf)), busyMs: busy(calls),
      status, retried: wrong ? 0 : calls.filter((r) => isBad(r.outcome)).length, blocked: calls.some((r) => r.blocked?.length), sum: sumOf(calls),
    };
  }).sort((a, b) => b.end - a.end);
}
export const taskFailed = (t: Task) => isBad(t.status);
export function taskStatus(t: Task): HTMLElement {
  return h("span", "pills", endingChip(t.status), t.retried ? chip(`中间 ${t.retried} 次没完成`, "warn") : null, t.blocked ? chip("访问被挡", "warn") : null);
}

// ---------- exceptions ----------

export interface Issue {
  id: string; app: string; request?: string; level: "bad" | "warn"; open: boolean;
  title: string; brief: string; since: number; last: number;
  /** Said in place of "since", when the start is not known. */
  time?: string;
  runs: Run[]; why: string; todo: string; rule: string;
}

/** Severe: at least 3 tasks and 5% of the application's tasks of the last 24 hours. */
const SEVERE = { tasks: 3, share: 0.05 };
const tasksIn = (runs: Run[]) => new Set(runs.map((r) => r.trackId)).size;

/**
 * What went wrong, one line for the same error of the same request type for as long as it
 * keeps coming: 24 hours without it close the line. A restart is over once a later call completed.
 */
export function issuesOf(apps: Application[], { runs, refusedLately }: Calls): Issue[] {
  const now = Date.now();
  const out: Issue[] = [];
  for (const app of apps) {
    const name = app.title || app.name;
    const mine = runs.filter((r) => r.application === app.name);
    const recent = tasksIn(mine.filter((r) => now - endOf(r) < DAY));
    const groups = new Map<string, Run[]>();
    const put = (kind: string, r: Run) => { const key = `${kind}\n${r.request}`; const g = groups.get(key); if (g) g.push(r); else groups.set(key, [r]); };
    for (const r of [...mine].reverse()) { if (isBad(r.outcome)) put(r.outcome, r); if (r.blocked?.length) put("blocked", r); }
    for (const [key, all] of groups) {
      const [kind, request] = key.split("\n") as [string, string];
      const spells: Run[][] = [];
      for (const r of all) { const s = spells.at(-1); if (s && endOf(r) - endOf(s.at(-1)!) < DAY) s.push(r); else spells.push([r]); }
      for (const s of spells) {
        const last = endOf(s.at(-1)!), n = tasksIn(s);
        const over = kind === "server_restarted" && mine.some((r) => r.outcome === "completed" && startOf(r) > last);
        const lately = tasksIn(s.filter((r) => now - endOf(r) < DAY));
        const base = { id: `${app.name}~${request}~${kind}~${endOf(s[0]!)}`, app: app.name, request, open: now - last < DAY && !over, since: endOf(s[0]!), last, runs: [...s].reverse() };
        if (kind === "blocked") {
          const to = blockedAddresses(s);
          out.push({ ...base, level: "warn", title: `${name}：${n} 个任务访问了没有允许的地址`, brief: `${request} · ${to.slice(0, 2).join("、")}${to.length > 2 ? ` 等 ${to.length} 个地址` : ""}`,
            why: `沙箱挡住了这些地址：${to.join("、")}。它们不在 request type “${request}” 允许访问的地址里。`, todo: "问应用需不需要这些地址。需要就在这个 request type 里加上，不需要就不用管。", rule: "有访问被挡住就报注意。" });
        } else {
          const limits = [...new Set(s.map((r) => r.overLimit).filter((l): l is string => Boolean(l)))].map(limitName);
          out.push({ ...base, level: kind !== "server_restarted" && lately >= SEVERE.tasks && lately >= recent * SEVERE.share ? "bad" : "warn", title: `${name}：${n} 个任务${kind === "server_restarted" ? "被服务重启打断" : endingLabel(kind)}`,
            brief: `${request}${limits.length ? ` · 到了${limits.join("、")}上限` : ""}`, why: `${ENDINGS[kind]?.why ?? ENDINGS.failed!.why!}都发生在 request type “${request}”。`, todo: ENDINGS[kind]?.todo ?? ENDINGS.failed!.todo!,
            rule: kind === "server_restarted" ? "重启以后有新的调用跑完，就算恢复。" : `24 小时内至少 ${SEVERE.tasks} 个任务、并且占这个应用任务的 5% 以上，报严重，否则报注意。24 小时没有再出现，就算过去了。` });
        }
      }
    }
    for (const r of refusedLately) {
      const known = REFUSED[r.code], last = Date.parse(r.lastAt);
      if (r.application !== app.name || now - last >= DAY) continue;
      out.push({ id: `${app.name}~refused~${r.code}`, app: app.name, level: known?.bad ? "bad" : "warn", open: true, since: last, last, time: `最近一次 ${when(last)}`, runs: [],
        title: `${name}：${count(r.count)} 次调用被拒绝`, brief: refusalLabel(r.code), why: known?.why ?? `CCaaS 拒绝了这些调用（${r.code}）。`, todo: known?.todo ?? "让应用检查它的调用。",
        rule: "24 小时内有调用被拒绝就报，来源地址没有登记报严重，其他报注意。次数从昨天算起。被拒绝的调用没有跑，不花钱，也没有任务记录。" });
    }
    const today = app.spentTodayUsd;
    if (app.dailyUsd && today >= app.dailyUsd * 0.8) {
      const full = today >= app.dailyUsd;
      out.push({ id: `${app.name}~cap`, app: app.name, level: full ? "bad" : "warn", open: true, since: now, last: now, time: "今天", runs: [],
        title: `${name}：今天的花费${full ? "到了上限" : "快到上限"}`, brief: `今天已用 ${usd(today)}，每日上限 ${usd(app.dailyUsd)}`,
        why: full ? "到了上限，CCaaS 会拒绝这个应用的新调用，直到明天（按服务器的时间）。" : "到了上限以后，CCaaS 会拒绝这个应用的新调用，直到明天（按服务器的时间）。",
        todo: "用量正常就调高每日上限。不正常，就让应用查这些任务从哪里来。", rule: "当天花费超过每日上限的 80% 报注意，到了上限报严重。" });
    }
  }
  return out.sort((a, b) => Number(b.open) - Number(a.open) || Number(b.level === "bad") - Number(a.level === "bad") || b.last - a.last);
}

/** How an application is doing: its worst open exception. */
export function health(app: Application, issues: Issue[]): { dot: "" | "ok" | "warn" | "bad"; text: string } {
  if (!app.enabled) return { dot: "", text: "已停用" };
  const open = issues.filter((i) => i.open && i.app === app.name);
  return open.some((i) => i.level === "bad") ? { dot: "bad", text: "有严重异常" } : open.length ? { dot: "warn", text: "有事要看" } : { dot: "ok", text: "正常" };
}
