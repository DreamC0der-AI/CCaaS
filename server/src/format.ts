// The format of a request's input. A registered request may describe its `input` with a
// small part of JSON Schema; a call whose input does not fit is refused before anything
// runs or is charged. Only the words below are understood, and a format that uses any
// other is refused when it is registered, so that nothing looks checked that is not.

import { runInNewContext } from "node:vm";

export type Format = { [key: string]: unknown };

const TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"] as const;
type TypeName = (typeof TYPES)[number];
const WORDS = [
  "type", "description", "enum",
  "properties", "required", "additionalProperties",
  "items", "minItems", "maxItems",
  "minLength", "maxLength", "pattern",
  "minimum", "maximum",
];
const MAX_DEPTH = 8;
const MAX_SIZE = 20_000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;

/** Checks a format as it is registered. Throws an Error that says what is wrong and where. */
export function checkedFormat(v: unknown, at: string): Format {
  if (JSON.stringify(v ?? null).length > MAX_SIZE) throw new Error(`${at} is too large (more than ${MAX_SIZE} characters)`);
  walk(v, at, 1);
  return v as Format;
}

function walk(v: unknown, at: string, depth: number): void {
  if (!isObject(v)) throw new Error(`${at} must be an object that describes the input (type, properties, required, ...)`);
  if (depth > MAX_DEPTH) throw new Error(`${at} is nested deeper than ${MAX_DEPTH} levels`);
  const extra = Object.keys(v).find((k) => !WORDS.includes(k));
  if (extra) throw new Error(`${at}.${extra} is not understood; the words of a format are: ${WORDS.join(", ")}`);
  const types = v.type === undefined ? undefined : Array.isArray(v.type) ? v.type : [v.type];
  if (types && (!types.length || types.some((t) => !TYPES.includes(t as TypeName)))) throw new Error(`${at}.type must be one of ${TYPES.join(", ")}, or a list of them`);
  if (v.description !== undefined && typeof v.description !== "string") throw new Error(`${at}.description must be text`);
  if (v.enum !== undefined && (!Array.isArray(v.enum) || !v.enum.length || v.enum.length > 200 || v.enum.some((e) => e !== null && !["string", "number", "boolean"].includes(typeof e)))) {
    throw new Error(`${at}.enum must be a list of 1 to 200 texts, numbers, true, false or null`);
  }
  if (v.properties !== undefined) {
    if (!isObject(v.properties) || Object.keys(v.properties).length > 200) throw new Error(`${at}.properties must be an object of up to 200 fields`);
    for (const [name, sub] of Object.entries(v.properties)) walk(sub, `${at}.properties.${name}`, depth + 1);
  }
  if (v.required !== undefined && (!Array.isArray(v.required) || v.required.some((r) => typeof r !== "string"))) throw new Error(`${at}.required must be a list of field names`);
  if (Array.isArray(v.required) && isObject(v.properties)) {
    const unknown = (v.required as string[]).find((r) => !Object.hasOwn(v.properties as object, r));
    if (unknown && v.additionalProperties === false) throw new Error(`${at}.required names ${unknown}, which is not in properties while additionalProperties is false`);
  }
  if (v.additionalProperties !== undefined && typeof v.additionalProperties !== "boolean") throw new Error(`${at}.additionalProperties must be true or false`);
  if (v.items !== undefined) walk(v.items, `${at}.items`, depth + 1);
  for (const word of ["minItems", "maxItems", "minLength", "maxLength"]) {
    if (v[word] !== undefined && !count(v[word])) throw new Error(`${at}.${word} must be a whole number from 0`);
  }
  for (const word of ["minimum", "maximum"]) {
    if (v[word] !== undefined && (typeof v[word] !== "number" || !Number.isFinite(v[word]))) throw new Error(`${at}.${word} must be a number`);
  }
  if (v.pattern !== undefined) {
    if (typeof v.pattern !== "string" || v.pattern.length > 500) throw new Error(`${at}.pattern must be a regular expression of up to 500 characters`);
    try { new RegExp(v.pattern, "u"); } catch (err) { throw new Error(`${at}.pattern is not a regular expression (${(err as Error).message})`); }
  }
}

const typeOf = (v: unknown): TypeName => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? "number" : (typeof v as TypeName));
const fits = (v: unknown, t: TypeName) => (t === "integer" ? typeof v === "number" && Number.isInteger(v) : typeOf(v) === t);
const show = (v: unknown) => { const s = JSON.stringify(v) ?? "nothing"; return s.length > 60 ? `${s.slice(0, 57)}...` : s; };

// A pattern can be slow on text made for it (an expression that tries very many ways).
// The server does one thing at a time, so every match runs under a time limit, and all
// the matches of one input share 100 ms. undefined: the time ran out.
let patternMsLeft = 0;
function matches(pattern: string, value: string): boolean | undefined {
  if (patternMsLeft < 1) return undefined;
  const started = Date.now();
  try {
    return runInNewContext("new RegExp(p, 'u').test(v)", { p: pattern, v: value }, { timeout: Math.ceil(patternMsLeft) }) === true;
  } catch {
    return undefined;
  } finally {
    patternMsLeft -= Date.now() - started;
  }
}

/** What is wrong with an input, as one sentence that names the field, or undefined when it fits. */
export function inputProblem(format: Format, value: unknown): string | undefined {
  patternMsLeft = 100;
  return problemAt(format, value, "input");
}

function problemAt(format: Format, value: unknown, at: string): string | undefined {
  const types = format.type === undefined ? undefined : ((Array.isArray(format.type) ? format.type : [format.type]) as TypeName[]);
  if (types && !types.some((t) => fits(value, t))) return `${at} must be ${types.join(" or ")}, and is ${typeOf(value)}`;
  if (Array.isArray(format.enum) && !format.enum.includes(value as never)) return `${at} must be one of ${format.enum.map(show).join(", ")}, and is ${show(value)}`;
  if (typeof value === "string") {
    // Counted in characters as a person sees them, not in UTF-16 units.
    const length = [...value].length;
    if (typeof format.minLength === "number" && length < format.minLength) return `${at} must have at least ${format.minLength} character(s)`;
    if (typeof format.maxLength === "number" && length > format.maxLength) return `${at} must have at most ${format.maxLength} character(s)`;
    if (typeof format.pattern === "string") {
      const fit = matches(format.pattern, value);
      if (fit === undefined) return `${at} could not be checked against its pattern in time`;
      if (!fit) return `${at} does not fit the pattern ${format.pattern}`;
    }
  }
  if (typeof value === "number") {
    if (typeof format.minimum === "number" && value < format.minimum) return `${at} must be at least ${format.minimum}`;
    if (typeof format.maximum === "number" && value > format.maximum) return `${at} must be at most ${format.maximum}`;
  }
  if (Array.isArray(value)) {
    if (typeof format.minItems === "number" && value.length < format.minItems) return `${at} must have at least ${format.minItems} item(s)`;
    if (typeof format.maxItems === "number" && value.length > format.maxItems) return `${at} must have at most ${format.maxItems} item(s)`;
    if (format.items !== undefined) {
      for (let i = 0; i < value.length; i++) {
        const problem = problemAt(format.items as Format, value[i], `${at}[${i}]`);
        if (problem) return problem;
      }
    }
  }
  if (typeOf(value) === "object") {
    const object = value as Record<string, unknown>;
    const properties = (format.properties ?? {}) as Record<string, Format>;
    for (const name of (format.required ?? []) as string[]) {
      if (!Object.hasOwn(object, name)) return `${at}.${name} is required`;
    }
    for (const [name, sub] of Object.entries(object)) {
      if (Object.hasOwn(properties, name)) {
        const problem = problemAt(properties[name]!, sub, `${at}.${name}`);
        if (problem) return problem;
      } else if (format.additionalProperties === false) {
        return `${at}.${name} is not a field of this request; its fields are: ${Object.keys(properties).join(", ") || "none"}`;
      }
    }
  }
  return undefined;
}
