// The application registry: the programs that may send tasks, and what each may ask
// for. An application has a domain (where its calls may come from), the models it may
// use and its requests, each with a price in credits. A task call that does not fit is
// refused before anything runs. See docs/DESIGN.md.
//
// An application's key is a client token: it says which program is calling, and the
// application's tasks run in that token's space.
import { checkedNetwork, type NetworkRules } from "./netpolicy.js";
import { lookup } from "node:dns/promises";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { config } from "./config.js";
import { checkedFormat, type Format } from "./format.js";

export class RegistryError extends Error {
  constructor(public status: number, message: string, public code: string) { super(message); }
}
const bad = (message: string) => new RegistryError(400, message, "invalid_application");

/** Limits of one run. Kept with the request now; the dispatch manager will enforce them. */
export interface RequestLimits { modelCalls?: number; costUsd?: number; minutes?: number }

/** The effort levels Claude Code takes. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/** One request an application may make. */
export interface RequestDef {
  /** The price of one call, in credits. */
  credit: number;
  /** How the request is treated and its reply shaped. The caller cannot send one of its own. */
  systemPrompt?: string;
  /**
   * The model this request always runs on. A caller cannot choose another: a request that
   * should run on another model is another request (for example chat-opus-5-5). Every
   * request has one; definitions written before this was required get the application's
   * first model.
   */
  model: string;
  /** The tools the agent may use. Unset: not restricted yet. */
  tools?: string[];
  subAgents?: boolean;
  /**
   * How hard the model thinks before it answers (Claude Code's --effort). Less effort is
   * faster and costs fewer output tokens. Unset: the model's own default.
   */
  effort?: Effort;
  limits?: RequestLimits;
  /**
   * The format of the call's `input`, in a small part of JSON Schema (see format.ts). With
   * it a call must carry an input that fits, or it is refused before it runs or is charged.
   */
  input?: Format;
  /** false: the call may not carry free `text` next to its input. */
  text?: boolean;
  /**
   * What a run may reach on the network besides the model (netpolicy.ts). Unset: nothing.
   * { allow: ["api.example.com", "*.cdn.example.com:8443"], publicInternet: false }
   */
  network?: NetworkRules;
}

export interface Application {
  name: string;
  title?: string;
  /**
   * Where calls may come from: IP addresses, address ranges (10.0.0.0/8), names (met by a
   * caller whose address the name points to), or "*" for anywhere.
   */
  domain: string[];
  /**
   * Browser pages that may call the API themselves, by host name (their Origin). Apart from
   * `domain`, because any program can write an Origin: for an application whose server makes
   * the calls, it must not open the door.
   */
  origins?: string[];
  /** The models of its requests, each once. Kept from the definition of each request. */
  models: string[];
  /**
   * What one of this application's credits is worth in US dollars, set by the owner. With
   * it the console shows a request's cost in the application's credits ($name) next to
   * its price. Kept apart from the definition, also for an application defined by a file.
   */
  creditUsd?: number;
  /**
   * The most the application's runs may cost in one day, in US dollars at API prices, set by
   * the owner. Once the day's runs have cost that much, new requests are refused with
   * `429 daily_cap_reached` until the next day (the server's time zone). Kept apart from
   * the definition, like creditUsd.
   */
  dailyUsd?: number;
  /**
   * Who keeps the balances of the application's users. "application": the application does,
   * and its calls name a task and no user; CCaaS charges nothing, and the balances it still
   * holds are frozen. Unset: CCaaS does. Set by the owner, kept apart from the definition.
   */
  balances?: "application";
  requests: Record<string, RequestDef>;
  enabled: boolean;
  /** The client token that is this application's key. */
  tokenId: string;
  /** The client token that is its top-up key, when it has one: a key that can add credit after a payment and do nothing else. */
  topupTokenId?: string;
  /**
   * "file": the application is defined by a file in the applications folder, read when the
   * server starts. The file is where it is changed; the console and the API only show it.
   */
  source?: "file";
  /** Set while a file application's file is gone: it is switched off until the file is back. */
  fileMissing?: boolean;
  createdAt: string;
  updatedAt: string;
}

export const MAX_APPLICATIONS = 100;
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MODEL = /^[\w.\-\[\]:]{1,100}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

const file = () => join(config.dataDir, "applications.json");
let apps: Application[] | undefined;

function load(): Application[] {
  if (!apps) {
    let text: string | undefined;
    try { text = readFileSync(file(), "utf8"); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (text === undefined) apps = [];
    else {
      // A registry that cannot be read must not count as empty and be written over.
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { /* reported below */ }
      if (!Array.isArray(parsed)) throw new RegistryError(500, `${file()} cannot be read: it is the application registry. Restore it or remove it.`, "registry_unavailable");
      apps = parsed as Application[];
      // Definitions from before a request had to name its model: it gets the first one.
      for (const app of apps) for (const def of Object.values(app.requests ?? {})) if (!def.model) def.model = app.models?.[0] ?? "";
    }
  }
  return apps;
}

function save(): void {
  writeFileSync(file() + ".tmp", JSON.stringify(apps, null, 2), { mode: 0o600 });
  renameSync(file() + ".tmp", file());
}

export const listApplications = (): Application[] => load();
export const getApplication = (name: string): Application | undefined => load().find((a) => a.name === name);
export const applicationOfToken = (tokenId: string): Application | undefined => load().find((a) => a.tokenId === tokenId);
/** The application a token is the top-up key of. */
export const topupApplicationOfToken = (tokenId: string): Application | undefined => load().find((a) => a.topupTokenId === tokenId);

/** Sets or removes an application's top-up key. Returns the token it had before, for the caller to revoke. */
export function setTopupToken(name: string, tokenId: string | undefined): string | undefined {
  const app = getApplication(name);
  if (!app) throw new RegistryError(404, "no such application", "application_not_found");
  const before = app.topupTokenId;
  if (tokenId) app.topupTokenId = tokenId; else delete app.topupTokenId;
  app.updatedAt = new Date().toISOString();
  save();
  return before;
}

export function checkedName(v: unknown): string {
  if (typeof v !== "string" || !NAME.test(v)) throw bad("name is required: 1 to 40 small letters, digits or . _ - , starting with a letter or digit");
  return v;
}

/** The registered request a task's session runs by, or undefined for a session that is no task of an application. */
export function requestOfTask(session: { application?: string; request?: string }): RequestDef | undefined {
  if (!session.application || !session.request) return undefined;
  const app = getApplication(session.application);
  return app && Object.hasOwn(app.requests, session.request) ? app.requests[session.request] : undefined;
}

// ---------- reading a definition ----------

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function subnet(entry: string): { address: string; prefix: number; family: "ipv4" | "ipv6" } | undefined {
  const i = entry.indexOf("/");
  if (i < 0) return undefined;
  const address = entry.slice(0, i);
  const prefix = Number(entry.slice(i + 1));
  const version = isIP(address);
  if (!version || !/^\d{1,3}$/.test(entry.slice(i + 1)) || prefix > (version === 4 ? 32 : 128)) return undefined;
  return { address, prefix, family: version === 4 ? "ipv4" : "ipv6" };
}

function checkedDomain(v: unknown): string[] {
  const list = typeof v === "string" ? [v] : v;
  if (!Array.isArray(list) || !list.length || list.length > 50) throw bad("domain is required: a list of IP addresses, address ranges (10.0.0.0/8), domain names, or \"*\" for anywhere");
  return [...new Set(list.map((raw) => {
    const entry = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (entry === "*" || isIP(entry) || subnet(entry) || (HOST.test(entry) && !/^[\d.]+$/.test(entry))) return entry;
    throw bad(`domain: ${JSON.stringify(raw)} is not an IP address, an address range, a domain name or "*". A domain name is written without http:// and without a port`);
  }))];
}

/** `models` is no longer needed: a definition that still has it gives its first to requests that name none. */
function checkedModels(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.length || v.length > 50 || v.some((m) => typeof m !== "string" || !MODEL.test(m))) {
    throw bad("models, when given, is a list of model ids; each request names its own model");
  }
  return [...new Set(v as string[])];
}

const positive = (v: unknown, what: string, whole: boolean): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || (whole && !Number.isInteger(v))) throw bad(`${what} must be a ${whole ? "whole " : ""}number above 0`);
  return v;
};

function checkedRequest(name: string, v: unknown, models: string[] | undefined): RequestDef {
  const at = `requests.${name}`;
  if (!isObject(v)) throw bad(`${at} must be an object`);
  const known = ["credit", "systemPrompt", "model", "tools", "subAgents", "effort", "limits", "input", "text", "network"];
  const extra = Object.keys(v).find((k) => !known.includes(k));
  if (extra) throw bad(`${at}.${extra} is not a setting of a request (${known.join(", ")})`);
  if (typeof v.credit !== "number" || !Number.isInteger(v.credit) || v.credit < 0 || v.credit > 1_000_000) throw bad(`${at}.credit is required: the price of one call, a whole number from 0`);
  const model = v.model ?? models?.[0];
  if (typeof model !== "string" || !MODEL.test(model)) throw bad(`${at}.model is required: the model this request always runs on. A request for another model is another request`);
  if (models && !models.includes(model)) throw bad(`${at}.model must be one of the models listed in models`);
  const def: RequestDef = { credit: v.credit, model };
  if (v.systemPrompt !== undefined && v.systemPrompt !== null) {
    if (typeof v.systemPrompt !== "string" || v.systemPrompt.length > 20_000) throw bad(`${at}.systemPrompt must be text of up to 20000 characters`);
    if (v.systemPrompt.trim()) def.systemPrompt = v.systemPrompt.trim();
  }
  if (v.tools !== undefined && v.tools !== null) {
    if (!Array.isArray(v.tools) || v.tools.length > 100 || v.tools.some((t) => typeof t !== "string" || !/^[\w.()*:\- ]{1,200}$/.test(t))) throw bad(`${at}.tools must be a list of tool names`);
    def.tools = [...new Set(v.tools as string[])];
  }
  if (v.subAgents !== undefined && v.subAgents !== null) {
    if (typeof v.subAgents !== "boolean") throw bad(`${at}.subAgents must be true or false`);
    def.subAgents = v.subAgents;
  }
  if (v.effort !== undefined && v.effort !== null) {
    if (typeof v.effort !== "string" || !(EFFORTS as readonly string[]).includes(v.effort)) throw bad(`${at}.effort must be one of ${EFFORTS.join(", ")}`);
    def.effort = v.effort as Effort;
  }
  if (v.limits !== undefined && v.limits !== null) {
    if (!isObject(v.limits)) throw bad(`${at}.limits must be an object`);
    const keys = ["modelCalls", "costUsd", "minutes"];
    const other = Object.keys(v.limits).find((k) => !keys.includes(k));
    if (other) throw bad(`${at}.limits.${other} is not a limit (${keys.join(", ")})`);
    const limits: RequestLimits = {
      modelCalls: positive(v.limits.modelCalls, `${at}.limits.modelCalls`, true),
      costUsd: positive(v.limits.costUsd, `${at}.limits.costUsd`, false),
      minutes: positive(v.limits.minutes, `${at}.limits.minutes`, false),
    };
    if (Object.values(limits).some((n) => n !== undefined)) def.limits = JSON.parse(JSON.stringify(limits));
  }
  if (v.input !== undefined && v.input !== null) {
    try { def.input = checkedFormat(v.input, `${at}.input`); } catch (err) { throw bad((err as Error).message); }
  }
  if (v.text !== undefined && v.text !== null) {
    if (typeof v.text !== "boolean") throw bad(`${at}.text must be true or false`);
    if (v.text === false && !def.input) throw bad(`${at}.text can only be false for a request that has an input format`);
    if (v.text === false) def.text = false;
  }
  try {
    const network = checkedNetwork(v.network, `${at}.network`);
    if (network) def.network = network;
  } catch (err) { throw bad((err as Error).message); }
  return def;
}

/** The browser pages that may call the API: host names, without http:// and without a port. */
function checkedOrigins(list: unknown): string[] | undefined {
  if (list === undefined || list === null) return undefined;
  if (!Array.isArray(list) || list.length > 50) throw bad("origins is a list of up to 50 host names of browser pages");
  const names = list.map((raw) => {
    const host = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (!HOST.test(host)) throw bad(`origins: ${JSON.stringify(raw)} is not a host name. It is written without http:// and without a port`);
    return host;
  });
  return names.length ? [...new Set(names)] : undefined;
}

type Definition = Pick<Application, "title" | "domain" | "origins" | "models" | "requests" | "enabled">;

/** Checks what the owner sent for an application. Every part is required except title and enabled. */
function checkedDefinition(body: Record<string, unknown>): Definition {
  const known = ["name", "title", "domain", "origins", "models", "requests", "enabled"];
  const extra = Object.keys(body).find((k) => !known.includes(k));
  if (extra) throw bad(`${extra} is not a setting of an application (${known.join(", ")})`);
  if (body.title !== undefined && body.title !== null && (typeof body.title !== "string" || body.title.length > 120)) throw bad("title must be text of up to 120 characters");
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") throw bad("enabled must be true or false");
  const listed = checkedModels(body.models);
  if (!isObject(body.requests) || !Object.keys(body.requests).length || Object.keys(body.requests).length > 100) throw bad("requests is required: at least one request, by name");
  const requests: Record<string, RequestDef> = {};
  for (const [name, def] of Object.entries(body.requests)) {
    if (!NAME.test(name)) throw bad(`requests: ${JSON.stringify(name)} is not a name (small letters, digits, . _ -)`);
    requests[name] = checkedRequest(name, def, listed);
  }
  const models = [...new Set(Object.values(requests).map((r) => r.model))];
  return {
    title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined,
    domain: checkedDomain(body.domain), origins: checkedOrigins(body.origins), models, requests, enabled: body.enabled !== false,
  };
}

// ---------- changing the registry ----------

/** Registers an application. `makeKey` makes its key (a client token) once the definition has passed. */
export function createApplication(body: Record<string, unknown>, makeKey: (name: string) => string): Application {
  const name = checkedName(body.name);
  const def = checkedDefinition(body);
  const list = load();
  if (list.some((a) => a.name === name)) throw new RegistryError(409, `there is already an application named ${name}`, "name_taken");
  if (list.length >= MAX_APPLICATIONS) throw new RegistryError(409, `no more than ${MAX_APPLICATIONS} applications`, "too_many_applications");
  const now = new Date().toISOString();
  const app: Application = { name, ...def, tokenId: makeKey(name), createdAt: now, updatedAt: now };
  list.push(app);
  save();
  return app;
}

const fromFile = (app: Application) => new RegistryError(409, `the application ${app.name} is defined by a file in the applications folder: change the file and restart CCaaS, or have it read again (POST /applications/reload)`, "defined_by_file");

/** Replaces an application's definition. Its name and key stay. */
export function replaceApplication(name: string, body: Record<string, unknown>): Application {
  const app = getApplication(name);
  if (!app) throw new RegistryError(404, "no such application", "application_not_found");
  if (app.source === "file") throw fromFile(app);
  if (body.name !== undefined && body.name !== name) throw bad("an application's name cannot be changed");
  Object.assign(app, checkedDefinition(body), { updatedAt: new Date().toISOString() });
  save();
  return app;
}

/** Sets what one credit of the application is worth in US dollars, or clears it. */
export function setCreditRate(name: string, usd: number | undefined): Application {
  const app = getApplication(name);
  if (!app) throw new RegistryError(404, "no such application", "application_not_found");
  if (usd !== undefined && (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0 || usd > 1_000_000)) throw bad("creditUsd must be a number of dollars above 0, or null to clear it");
  if (usd === undefined) delete app.creditUsd; else app.creditUsd = usd;
  app.updatedAt = new Date().toISOString();
  save();
  return app;
}

/** Says who keeps the balances of the application's users: CCaaS, or the application itself. */
export function setBalances(name: string, keeper: "application" | "ccaas"): Application {
  const app = getApplication(name);
  if (!app) throw new RegistryError(404, "no such application", "application_not_found");
  if (keeper !== "application" && keeper !== "ccaas") throw bad('balances must be "application" or "ccaas"');
  if (keeper === "ccaas") delete app.balances; else app.balances = "application";
  app.updatedAt = new Date().toISOString();
  save();
  return app;
}

/** Sets the most the application's runs may cost in a day, in US dollars, or clears it. */
export function setDailyCap(name: string, usd: number | undefined): Application {
  const app = getApplication(name);
  if (!app) throw new RegistryError(404, "no such application", "application_not_found");
  if (usd !== undefined && (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0 || usd > 1_000_000)) throw bad("dailyUsd must be a number of dollars above 0, or null to clear it");
  if (usd === undefined) delete app.dailyUsd; else app.dailyUsd = usd;
  app.updatedAt = new Date().toISOString();
  save();
  return app;
}

export function deleteApplication(name: string): Application | undefined {
  const list = load();
  const i = list.findIndex((a) => a.name === name);
  if (i < 0) return undefined;
  // One whose file is gone can be removed; while the file is there it would only come back.
  const app = list[i]!;
  if (app.source === "file" && !app.fileMissing) throw fromFile(app);
  list.splice(i, 1);
  save();
  return app;
}

// ---------- applications from files ----------

/** The environment variable that may carry an application's key: CCAAS_APP_KEY_CHAT_DEMO for "chat-demo", CCAAS_APP_KEY_MY_APP for "my-app". */
export const keyVariable = (name: string) => `CCAAS_APP_KEY_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

export interface FileReport { file: string; application?: string; ok: boolean; message: string }

/** Reads the application files of a folder and checks each. Nothing is registered. */
export function readApplicationFiles(dir: string): { reports: FileReport[]; found: { file: string; name: string; def: Definition }[] } {
  const reports: FileReport[] = [];
  const found: { file: string; name: string; def: Definition }[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith(".")).sort()) {
    try {
      let body: unknown;
      try { body = JSON.parse(readFileSync(join(dir, file), "utf8")); } catch (err) { throw new Error(`it is not JSON (${(err as Error).message})`); }
      if (!isObject(body)) throw new Error("it must hold one JSON object");
      const name = checkedName(body.name);
      const def = checkedDefinition(body);
      const twice = found.find((f) => f.name === name);
      if (twice) throw new Error(`${twice.file} already defines the application ${name}`);
      found.push({ file, name, def });
      reports.push({ file, application: name, ok: true, message: `${Object.keys(def.requests).length} request(s): ${Object.entries(def.requests).map(([n, r]) => `${n} (${r.credit})`).join(", ")}` });
    } catch (err) {
      reports.push({ file, ok: false, message: (err as Error).message });
    }
  }
  return { reports, found };
}

/** The key the deployment gives an application: CCAAS_APP_KEY_<NAME>, or the file <name>.key in the folder. */
export function givenKey(dir: string, name: string): string | undefined {
  const fromEnv = process.env[keyVariable(name)]?.trim();
  if (fromEnv) return fromEnv;
  try { return readFileSync(join(dir, `${name}.key`), "utf8").trim() || undefined; } catch { return undefined; }
}

/**
 * Registers the applications of the folder: a new one is made, one that exists takes the
 * file's definition and the given key. A file that is wrong is reported and skipped; what
 * was registered from it before stays as it was. An application whose file is gone is
 * switched off, and keeps its users' credit. `setKey` stores the key (a client token)
 * and returns the token's id.
 */
export function syncApplicationFiles(dir: string, setKey: (name: string, key: string) => string): FileReport[] {
  let read: ReturnType<typeof readApplicationFiles>;
  try { read = readApplicationFiles(dir); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    return [{ file: dir, ok: false, message: `the applications folder cannot be read (${(err as Error).message})` }];
  }
  const list = load();
  const now = new Date().toISOString();
  let dirty = false;
  const reports = read.reports.filter((r) => !r.ok);
  const seen = new Set(read.reports.map((r) => r.application).filter(Boolean));
  for (const { file, name, def } of read.found) {
    try {
      const key = givenKey(dir, name);
      const have = list.find((a) => a.name === name);
      let tokenId: string;
      try {
        if (!key) throw new Error(`no key: set ${keyVariable(name)} (at least 32 random characters), or put it in ${name}.key next to the file`);
        if (!have && list.length >= MAX_APPLICATIONS) throw new Error(`no more than ${MAX_APPLICATIONS} applications`);
        tokenId = setKey(name, key);
      } catch (err) {
        // A key that was taken away or is no longer accepted must not leave the old key
        // working: the application is switched off until a good key is given.
        if (have && have.enabled) {
          have.enabled = false;
          have.updatedAt = now;
          dirty = true;
          throw new Error(`${(err as Error).message}. The application is switched off until it has a key`);
        }
        throw err;
      }
      // The top-up key is made by the owner, not written in the file: it stays with the application.
      const next = { ...def, tokenId, source: "file" as const, ...(have?.topupTokenId ? { topupTokenId: have.topupTokenId } : {}), ...(have?.creditUsd ? { creditUsd: have.creditUsd } : {}), ...(have?.dailyUsd ? { dailyUsd: have.dailyUsd } : {}), ...(have?.balances ? { balances: have.balances } : {}) };
      if (!have) {
        list.push({ name, ...next, createdAt: now, updatedAt: now });
        dirty = true;
        reports.push({ file, application: name, ok: true, message: "registered" });
      } else {
        const { createdAt: _c, updatedAt: _u, name: _n, ...old } = have;
        const flat = (v: object) => JSON.stringify(Object.entries(JSON.parse(JSON.stringify(v))).sort());
        const same = flat(old) === flat(next);
        if (!same) {
          for (const k of Object.keys(old)) delete (have as unknown as Record<string, unknown>)[k];
          Object.assign(have, next, { updatedAt: now });
          dirty = true;
        }
        reports.push({ file, application: name, ok: true, message: same ? "unchanged" : "updated from its file" });
      }
    } catch (err) {
      reports.push({ file, application: name, ok: false, message: (err as Error).message });
    }
  }
  // Files that are wrong name no application we could match, so nothing is switched off for them:
  // only when every file read well is a missing one taken as gone.
  if (read.reports.every((r) => r.ok)) {
    for (const app of list) {
      if (app.source !== "file" || seen.has(app.name) || app.fileMissing) continue;
      app.fileMissing = true;
      app.enabled = false;
      app.updatedAt = now;
      dirty = true;
      reports.push({ file: "(gone)", application: app.name, ok: false, message: "its file is gone: the application is switched off (its users' credit is kept). Put the file back, or remove the application" });
    }
  }
  if (dirty) save();
  return reports;
}

// ---------- where a call comes from ----------

const plain = (address: string) => (address.startsWith("::ffff:") && isIP(address.slice(7)) === 4 ? address.slice(7) : address);

let proxies: BlockList | undefined;
function trustedProxies(): BlockList {
  if (!proxies) {
    proxies = new BlockList();
    for (const entry of config.trustedProxies) {
      const net = subnet(entry);
      if (net) proxies.addSubnet(net.address, net.prefix, net.family);
      else if (isIP(entry)) proxies.addAddress(entry, isIP(entry) === 4 ? "ipv4" : "ipv6");
      else console.error(`CCAAS_TRUSTED_PROXIES: ${entry} is not an address or an address range; it is not used`);
    }
  }
  return proxies;
}

/**
 * The address a request comes from. What a proxy in front says (X-Forwarded-For) is
 * believed only when the connection itself comes from a proxy named in
 * CCAAS_TRUSTED_PROXIES; anyone else could write that header as they like.
 */
export function callerAddress(req: IncomingMessage): string {
  const peer = plain(req.socket.remoteAddress ?? "");
  const version = isIP(peer);
  const forwarded = req.headers["x-forwarded-for"] !== undefined;
  if (version && trustedProxies().check(peer, version === 4 ? "ipv4" : "ipv6")) {
    const said = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => plain(s.trim())).filter(Boolean).pop();
    if (said && isIP(said)) return said;
  } else if (forwarded && version) untrustedProxy(peer);
  return peer;
}

// ---------- warnings about the address filter ----------

const warned = new Set<string>();
/** What the owner should know about the address filter: in the log once, and in GET /status. */
export const filterWarnings: string[] = [];
function warn(key: string, text: string): void {
  if (warned.has(key) || warned.size > 100) return;
  warned.add(key);
  filterWarnings.push(text);
  console.error(`WARNING: ${text}`);
}

/**
 * A request came through a proxy (it says who it is for in X-Forwarded-For) that is not
 * in CCAAS_TRUSTED_PROXIES: to the domain filter every caller then looks like the proxy.
 */
function untrustedProxy(peer: string): void {
  const open = load().filter((a) => a.enabled && a.domain.some((d) => d === "*" || covers(d, peer))).map((a) => a.name);
  warn(`proxy ${peer}`, `requests come through a proxy at ${peer} (they carry X-Forwarded-For), which is not in CCAAS_TRUSTED_PROXIES: every caller looks like ${peer} to the domain filter.` +
    (open.length ? ` The domain of ${open.join(", ")} lets ${peer} in, so it lets everyone in.` : "") + ` Set CCAAS_TRUSTED_PROXIES=${peer}.`);
}

/** Whether a domain entry (an address or range) holds this address. */
function covers(entry: string, address: string): boolean {
  const version = isIP(address);
  if (!version) return false;
  const family = version === 4 ? "ipv4" : "ipv6";
  const list = new BlockList();
  const net = subnet(entry);
  if (net) list.addSubnet(net.address, net.prefix, net.family);
  else if (isIP(entry)) list.addAddress(entry, isIP(entry) === 4 ? "ipv4" : "ipv6");
  else return false;
  return list.check(address, family);
}

/**
 * When CCaaS has a public address (CCAAS_PUBLIC_URL), an application whose domain is
 * anywhere ("*") or a wide private range (such as 172.16.0.0/12, which on a Mac stands for
 * "this Mac") lets in more than meant: behind a proxy, everyone. Said once at start.
 */
export function checkDomainsForPublicUse(): void {
  let host = "";
  try { host = new URL(config.publicUrl).hostname; } catch { return; }
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost")) return;
  for (const app of load().filter((a) => a.enabled)) {
    const wide = app.domain.filter((d) => {
      if (d === "*") return true;
      const net = subnet(d);
      return net !== undefined && net.prefix <= (net.family === "ipv4" ? 16 : 48);
    });
    if (wide.length) warn(`domain ${app.name}`, `CCaaS is public (${config.publicUrl}), and the domain of the application ${app.name} lets in ${wide.join(", ")}. That is meant for trying it on one machine; on a server, name the application's own addresses or domain.`);
  }
}

// What a domain name points to, kept for five minutes (half a minute when the lookup failed).
const resolved = new Map<string, { at: number; until: number; addresses: string[] }>();
async function addressesOf(host: string, fresh = false): Promise<string[]> {
  const hit = resolved.get(host);
  // `fresh`: the caller was not among the kept addresses. A container made anew has a new
  // address, so the name is looked up again, at most every five seconds.
  if (hit && hit.until > Date.now() && !(fresh && Date.now() - hit.at > 5_000)) return hit.addresses;
  let addresses: string[] = [];
  try { addresses = (await lookup(host, { all: true })).map((a) => plain(a.address)); } catch { /* points nowhere */ }
  if (resolved.size > 1000) resolved.clear();
  resolved.set(host, { at: Date.now(), until: Date.now() + (addresses.length ? 300_000 : 30_000), addresses });
  return addresses;
}

const hostOf = (origin: string | undefined): string | undefined => {
  if (!origin) return undefined;
  try { return new URL(origin).hostname.toLowerCase(); } catch { return undefined; }
};

/**
 * Whether a call may come from here for this application. An address or range in the
 * domain list must hold the caller's address; a name must point to it. A browser page is
 * let in by its Origin only when the application lists it in `origins`.
 */
export async function comesFromDomain(app: Application, address: string, origin: string | undefined): Promise<boolean> {
  const version = isIP(address);
  const family = version === 4 ? "ipv4" : "ipv6";
  const page = hostOf(origin);
  if (page && app.origins?.includes(page)) return true;
  for (const entry of app.domain) {
    if (entry === "*") return true;
    const net = subnet(entry);
    if (net) {
      if (!version) continue;
      const range = new BlockList();
      range.addSubnet(net.address, net.prefix, net.family);
      if (range.check(address, family)) return true;
    } else if (isIP(entry)) {
      if (!version) continue;
      const one = new BlockList();
      one.addAddress(entry, isIP(entry) === 4 ? "ipv4" : "ipv6");
      if (one.check(address, family)) return true;
    } else if ((version && ((await addressesOf(entry)).includes(address) || (await addressesOf(entry, true)).includes(address)))) return true;
  }
  return false;
}

/** Whether a browser page of this origin belongs to a registered application, so that it may read the API's answers. */
export function originIsRegistered(origin: string): boolean {
  const page = hostOf(origin);
  if (!page) return false;
  try { return load().some((a) => a.enabled && a.origins?.includes(page)); } catch { return false; }
}
