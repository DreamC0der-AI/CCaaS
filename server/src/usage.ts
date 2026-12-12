// Usage ledger: one line per finished turn in <data>/usage.jsonl. It is kept apart
// from the sessions, so deleting a session does not change the totals.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

interface ModelUse { costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
interface UsageRow { ts: string; sessionId: string; /** The client token whose space the turn ran in; unset for the owner's. */ space?: string; costUsd: number; durationMs: number; models: Record<string, ModelUse> }

const file = () => join(config.dataDir, "usage.jsonl");

/** Turns Claude Code's `result` message into a ledger row. */
function rowOf(ts: string, sessionId: string, result: any): UsageRow {
  const models: Record<string, ModelUse> = {};
  for (const [name, u] of Object.entries<any>(result.modelUsage ?? {})) {
    models[name] = {
      costUsd: Number(u.costUSD) || 0,
      inputTokens: Number(u.inputTokens) || 0,
      outputTokens: Number(u.outputTokens) || 0,
      cacheReadTokens: Number(u.cacheReadInputTokens) || 0,
      cacheWriteTokens: Number(u.cacheCreationInputTokens) || 0,
    };
  }
  return { ts, sessionId, costUsd: Number(result.total_cost_usd) || 0, durationMs: Number(result.duration_ms) || 0, models };
}

export function recordUsage(sessionId: string, result: any, space?: string): void {
  appendFileSync(file(), JSON.stringify({ ...rowOf(new Date().toISOString(), sessionId, result), space }) + "\n");
}

/** First start with this feature: build the ledger from the event logs that exist. */
export function backfillUsage(logs: { sessionId: string; events: { ts: string; type: string; message?: any }[] }[]): void {
  if (existsSync(file())) return;
  const rows: UsageRow[] = [];
  for (const { sessionId, events } of logs) {
    for (const ev of events) {
      if (ev.type === "claude" && ev.message?.type === "result") rows.push(rowOf(ev.ts, sessionId, ev.message));
    }
  }
  rows.sort((a, b) => a.ts.localeCompare(b.ts));
  writeFileSync(file(), rows.map((r) => JSON.stringify(r) + "\n").join(""));
}

export interface DayUsage extends ModelUse { day: string; turns: number; sessions: number; models: Record<string, number> }

/**
 * Totals per calendar day, newest first. `tzOffsetMin` is what JavaScript's
 * getTimezoneOffset() returns in the viewer's browser, so days match their clock.
 */
export function usageByDay(tzOffsetMin: number, days: number, space?: string): DayUsage[] {
  if (!existsSync(file())) return [];
  const byDay = new Map<string, DayUsage & { ids: Set<string> }>();
  for (const line of readFileSync(file(), "utf8").split("\n")) {
    if (!line) continue;
    let row: UsageRow;
    try { row = JSON.parse(line); } catch { continue; }
    // A client is shown the turns of its own space; the owner all of them.
    if (space !== undefined && row.space !== space) continue;
    const day = new Date(Date.parse(row.ts) - tzOffsetMin * 60_000).toISOString().slice(0, 10);
    let d = byDay.get(day);
    if (!d) {
      d = { day, turns: 0, sessions: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, models: {}, ids: new Set() };
      byDay.set(day, d);
    }
    d.turns++;
    d.ids.add(row.sessionId);
    d.costUsd += row.costUsd;
    for (const [name, u] of Object.entries(row.models)) {
      d.inputTokens += u.inputTokens;
      d.outputTokens += u.outputTokens;
      d.cacheReadTokens += u.cacheReadTokens;
      d.cacheWriteTokens += u.cacheWriteTokens;
      d.models[name] = (d.models[name] ?? 0) + u.costUsd;
    }
  }
  return [...byDay.values()]
    .sort((a, b) => b.day.localeCompare(a.day))
    .slice(0, days)
    .map(({ ids, ...d }) => ({ ...d, sessions: ids.size }));
}
