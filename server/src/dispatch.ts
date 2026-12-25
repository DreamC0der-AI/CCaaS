// The dispatch manager: which backend runs a task, and the record of every run.
// A backend is one way of running an agent on a model. Today there is one, Claude
// Code; the Claude API, Gemini API and ChatGPT API backends come later and take their
// place in the list below. See docs/DESIGN.md.
//
// The other parts of the dispatch manager live where the work is done: the queue and
// the limit of turns at once in runner.ts, the provider credential, the counting of
// model calls and the hard stop in gateway.ts, the price table in prices.ts.
import { countRuns, insertRun, type RunFilter, runTotals, selectRuns } from "./db.js";
import type { Actor, RunCost } from "./runner.js";
import type { Blocked } from "./sandbox.js";
import { startTurnWhenFree } from "./runner.js";

/** What every backend does for the dispatch manager. */
export interface Backend {
  name: string;
  /** In words, for the owner. */
  title: string;
  /** Whether it is an agent: tools, files, a working folder. */
  agent: boolean;
  /** Whether it serves this model. */
  serves(model: string): boolean;
  /**
   * Runs one request of a task: waits for a free place, starts it, and returns where
   * its events begin. The run's end, result and cost arrive as events of the task's
   * session (turn_end carries outcome and cost).
   */
  start(run: { sessionId: string; text: string; by: Actor | undefined; signal: AbortSignal }): Promise<{ seq: number; queuedMs: number }>;
}

const claudeCode: Backend = {
  name: "claude-code",
  title: "Claude Code in this container, on the Claude Code login or the API key the server holds",
  agent: true,
  serves: (model) => model.startsWith("claude-"),
  start: ({ sessionId, text, by, signal }) => startTurnWhenFree(sessionId, text, by, signal),
};

/** In order: the first backend that serves a model gets it. */
const backends: Backend[] = [claudeCode];

export const listBackends = () => backends.map(({ name, title, agent }) => ({ name, title, agent }));
export const backendFor = (model: string): Backend | undefined => backends.find((b) => b.serves(model));

// ---------- the record of runs ----------

/** One request of one task, from acceptance to its end: one row in the database (db.ts). */
export interface RunRecord {
  ts: string;
  application: string;
  request: string;
  userToken: string;
  trackId: string;
  sessionId: string;
  model: string;
  backend: string;
  /** completed, failed, interrupted, timed_out, over_limit, deleted or not_started. */
  outcome: string;
  /** Which limit stopped it, when one did. */
  overLimit?: string;
  durationMs?: number;
  /** The request's price in credits, and what was charged. */
  credit: number;
  charged: number;
  cost?: RunCost;
  /** What the sandbox refused the run (network_blocked): each address once, with how often. */
  blocked?: Blocked[];
  /** The caller's own number for this call within its task. */
  callId?: string;
}

export function recordRun(run: Omit<RunRecord, "ts">): void {
  try { insertRun({ ts: new Date().toISOString(), ...run }); }
  catch (err) { console.error("could not write the record of runs:", err); }
}

export type { RunFilter } from "./db.js";

const allRuns = (filter: RunFilter, limit?: number): RunRecord[] => selectRuns(filter, limit) as RunRecord[];

/** The newest runs first. */
export const readRuns = (filter: RunFilter, limit: number, offset = 0): RunRecord[] => selectRuns(filter, limit, offset) as RunRecord[];
export { countRuns, runTotals };

/** Cost against credit for one request of one application: what setting a price needs. */
export interface RunSummary {
  application: string;
  request: string;
  /** A request runs on one model; runs from before that was fixed may be on others, each in a summary of its own. */
  model: string;
  runs: number;
  completed: number;
  overLimit: number;
  /** Of every other kind: failed, stopped, timed out, deleted, never started. */
  other: number;
  creditsCharged: number;
  /** Simulated cost in dollars at list prices, over the completed runs: the spread a price has to cover. */
  cost: { total: number; average: number; median: number; p90: number; max: number } | null;
  /** The simulated cost of all runs, the ones that were not charged included. */
  costOfAllRuns: number;
  modelCalls: { average: number; max: number } | null;
}

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;

/** `last`: only the newest so many runs of each request, so that old prompts and prices do not blur the picture. */
export function summarizeRuns(filter: RunFilter, last?: number): RunSummary[] {
  const groups = new Map<string, RunRecord[]>();
  for (const run of allRuns(filter)) {
    const key = `${run.application}\n${run.request}\n${run.model ?? ""}`;
    const list = groups.get(key) ?? [];
    if (last !== undefined && list.length >= last) continue;
    list.push(run);
    groups.set(key, list);
  }
  const out: RunSummary[] = [];
  for (const runs of groups.values()) {
    const done = runs.filter((r) => r.outcome === "completed");
    const costs = done.map((r) => r.cost?.simulatedUsd).filter((c): c is number => typeof c === "number").sort((a, b) => a - b);
    const calls = done.map((r) => r.cost?.modelCalls).filter((c): c is number => typeof c === "number");
    const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
    const over = runs.filter((r) => r.outcome === "over_limit").length;
    out.push({
      application: runs[0]!.application, request: runs[0]!.request, model: runs[0]!.model ?? "",
      runs: runs.length, completed: done.length, overLimit: over, other: runs.length - done.length - over,
      creditsCharged: sum(runs.map((r) => r.charged)),
      cost: costs.length ? { total: sum(costs), average: sum(costs) / costs.length, median: quantile(costs, 0.5), p90: quantile(costs, 0.9), max: costs.at(-1)! } : null,
      costOfAllRuns: sum(runs.map((r) => r.cost?.simulatedUsd ?? 0)),
      modelCalls: calls.length ? { average: sum(calls) / calls.length, max: Math.max(...calls) } : null,
    });
  }
  return out.sort((a, b) => a.application.localeCompare(b.application) || a.request.localeCompare(b.request) || a.model.localeCompare(b.model));
}
