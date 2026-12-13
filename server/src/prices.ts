// The price table: what a model's tokens cost at its provider's list price, in US
// dollars per million tokens. The dispatch manager uses it to put a cost on every run
// as if it had gone through the API, also when the run was paid by a subscription
// login. The owner can change any line (<data>/prices.json); the defaults below are
// the list prices as they were when this was written. See docs/DESIGN.md.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

export interface Price {
  /** Dollars per million tokens. */
  input: number;
  output: number;
  /** Tokens read from the prompt cache. */
  cacheRead: number;
  /** Tokens written to the prompt cache, kept five minutes or one hour. */
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** Anthropic's list prices of 2026-11. A cache write costs 1.25 (five minutes) or 2 (one hour) times the input price. */
const DEFAULTS: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2 },
};

export class PriceError extends Error {
  constructor(public status: number, message: string, public code: string) { super(message); }
}

const file = () => join(config.dataDir, "prices.json");
let own: Map<string, Price> | undefined;

function load(): Map<string, Price> {
  if (!own) {
    own = new Map();
    try {
      const parsed = JSON.parse(readFileSync(file(), "utf8"));
      if (Array.isArray(parsed)) for (const [model, price] of parsed) if (typeof model === "string" && price && typeof price === "object") own.set(model, price as Price);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(`${file()} cannot be read; the default prices are used:`, (err as Error).message);
    }
  }
  return own;
}

function save(): void {
  writeFileSync(file() + ".tmp", JSON.stringify([...load()], null, 2), { mode: 0o600 });
  renameSync(file() + ".tmp", file());
}

export interface PriceLine extends Price { model: string; source: "default" | "owner" }

export function listPrices(): PriceLine[] {
  const lines = new Map<string, PriceLine>();
  for (const [model, price] of Object.entries(DEFAULTS)) lines.set(model, { model, ...price, source: "default" });
  for (const [model, price] of load()) lines.set(model, { model, ...price, source: "owner" });
  return [...lines.values()].sort((a, b) => a.model.localeCompare(b.model));
}

const FIELDS = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"] as const;

/** Sets the owner's price for a model. `cacheRead` and the cache writes may be left out: they follow from `input`. */
export function setPrice(model: string, body: Record<string, unknown>): PriceLine {
  if (!/^[\w.\-\[\]:]{1,100}$/.test(model)) throw new PriceError(400, "the model id has unexpected characters", "invalid_price");
  const extra = Object.keys(body).find((k) => !(FIELDS as readonly string[]).includes(k));
  if (extra) throw new PriceError(400, `${extra} is not part of a price (${FIELDS.join(", ")})`, "invalid_price");
  const number = (name: (typeof FIELDS)[number], fallback?: number): number => {
    const v = body[name] ?? fallback;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100_000) throw new PriceError(400, `${name} must be a number from 0: dollars per million tokens`, "invalid_price");
    // Six decimals: 3 * 0.1 is to be 0.3, not 0.30000000000000004.
    return Math.round(v * 1e6) / 1e6;
  };
  const input = number("input");
  const price: Price = {
    input, output: number("output"),
    cacheRead: number("cacheRead", input * 0.1), cacheWrite5m: number("cacheWrite5m", input * 1.25), cacheWrite1h: number("cacheWrite1h", input * 2),
  };
  load().set(model, price);
  save();
  return { model, ...price, source: "owner" };
}

/** Takes the owner's price for a model away. Returns false when there was none. */
export function resetPrice(model: string): boolean {
  if (!load().delete(model)) return false;
  save();
  return true;
}

/**
 * The price of a model. The API names a model with or without a date at its end
 * (claude-haiku-5-5-20261001), so the longest line whose name the id starts with counts.
 */
export function priceOf(model: string): Price | undefined {
  const exact = load().get(model) ?? (Object.hasOwn(DEFAULTS, model) ? DEFAULTS[model] : undefined);
  if (exact) return exact;
  let best: PriceLine | undefined;
  for (const line of listPrices()) if (model.startsWith(line.model) && (!best || line.model.length > best.model.length)) best = line;
  return best;
}

/** Token counts of one model call or of a whole run. */
export interface Tokens { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }
export const noTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });

/** What these tokens cost at the model's list price, or undefined when the model has no line in the table. */
export function costOf(model: string, t: Tokens): number | undefined {
  const p = priceOf(model);
  if (!p) return undefined;
  const usd = (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite5m * p.cacheWrite5m + t.cacheWrite1h * p.cacheWrite1h) / 1_000_000;
  return Math.round(usd * 1e8) / 1e8;
}

/** The token counts in a `usage` object of the Messages API. */
export function tokensOfUsage(usage: any): Tokens {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const written = n(usage?.cache_creation_input_tokens);
  const hour = n(usage?.cache_creation?.ephemeral_1h_input_tokens);
  const five = usage?.cache_creation ? n(usage.cache_creation.ephemeral_5m_input_tokens) : Math.max(0, written - hour);
  return { input: n(usage?.input_tokens), output: n(usage?.output_tokens), cacheRead: n(usage?.cache_read_input_tokens), cacheWrite5m: five, cacheWrite1h: hour };
}
