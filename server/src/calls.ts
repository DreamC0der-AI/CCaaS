// The calls of a task, for an application that keeps its users' balances itself. Such an
// application names a task (its TaskId, the track-id) and never a user. A task is one thing
// a user asked for and may take several calls: the parts of a report side by side, or the
// turns of a conversation. The application numbers them (callId), so that a call sent twice
// runs once, and later asks what a task used.
import { runsOfTracks } from "./db.js";
import type { RunRecord } from "./dispatch.js";

/** The calls that are accepted and not at their end, in memory: a restart ends them all. */
const live = new Map<string, { request: string; callId?: string; startedAt: string }>();
let made = 0;
const prefix = (application: string, trackId: string) => `${application}\n${trackId}\n`;

/** Notes a call as running; the function it returns says that it ended. */
export function callBegins(application: string, trackId: string, request: string, callId?: string): () => void {
  const key = `${prefix(application, trackId)}${callId ?? `#${++made}`}`;
  live.set(key, { request, callId, startedAt: new Date().toISOString() });
  return () => { live.delete(key); };
}
export const isLive = (application: string, trackId: string, callId: string): boolean => live.has(`${prefix(application, trackId)}${callId}`);
const liveOf = (application: string, trackId: string) => [...live].filter(([k]) => k.startsWith(prefix(application, trackId))).map(([, v]) => v);
/** Whether any call of the application runs or waits. */
export const anyLive = (application: string): boolean => [...live.keys()].some((k) => k.startsWith(`${application}\n`));

/** The newest finished run of a call, from the record of runs. */
export const lastRunOf = (application: string, trackId: string, callId: string): RunRecord | undefined =>
  (runsOfTracks(application, [trackId]) as RunRecord[]).find((r) => r.callId === callId);

interface Tokens { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }
const KINDS = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"] as const;

/**
 * What a task used and how it stands: no word of what was said. Kept after the task is
 * deleted. Status: "running" while a call runs or waits; else "completed" when the last try
 * of every call completed; else how the newest of the others ended.
 */
export function usageOf(application: string, trackId: string) {
  // Newest first, as they are read.
  const runs = runsOfTracks(application, [trackId]) as RunRecord[];
  const running = liveOf(application, trackId);
  if (!runs.length && !running.length) return undefined;
  const tokens: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
  let costUsd = 0, durationMs = 0;
  const seen = new Set<string>();
  let bad: string | undefined;
  for (const run of runs) {
    const cost = run.cost as { simulatedUsd?: number; tokens?: Partial<Tokens> } | undefined;
    costUsd += cost?.simulatedUsd ?? 0;
    durationMs += run.durationMs ?? 0;
    for (const k of KINDS) tokens[k] += cost?.tokens?.[k] ?? 0;
    // Only the last try of a numbered call counts for the status.
    if (run.callId !== undefined) { if (seen.has(run.callId)) continue; seen.add(run.callId); }
    if (run.outcome !== "completed") bad ??= run.outcome;
  }
  const calls = runs.map((r) => ({
    callId: r.callId ?? null, request: r.request, model: r.model, endedAt: r.ts, durationMs: r.durationMs ?? null, outcome: r.outcome,
    overLimit: r.overLimit, cost: r.cost ?? null, blocked: r.blocked,
  }));
  return {
    trackId, application, status: running.length ? "running" : bad ?? "completed",
    running: running.map((c) => ({ callId: c.callId ?? null, request: c.request, startedAt: c.startedAt })),
    totals: { calls: runs.length, costUsd, tokens, durationMs }, calls,
  };
}
