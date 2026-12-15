// Network rules of a request: what a run of it may reach. The rules are part of the
// request's definition in the application registry (registry.ts) and are applied by the
// proxy of each sandboxed run (sandbox.ts). This file only decides; it opens nothing.
//
//   "network": { "allow": ["api.example.com", "*.cdn.example.com:8443", "db.internal:5432"],
//                "publicInternet": false }
//
// - Nothing listed and publicInternet unset: no network at all, only the model (which
//   does not go through these rules: it is reached through the CCaaS gateway).
// - allow: host names, with an optional port. "*.example.com" is any name under
//   example.com (not example.com itself). Without a port only 80 and 443.
// - publicInternet: true opens every public address on ports 80 and 443, on purpose.
// - A private address (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7, ...) is reached
//   only through a name listed exactly (no wildcard, not by publicInternet), or its
//   address listed exactly.
// - Loopback, link-local, cloud metadata addresses and this machine's own addresses are
//   never reached, whatever is listed.
import { isIP } from "node:net";

export interface NetworkRules { allow?: string[]; publicInternet?: boolean }

interface Entry { host: string; wildcard: boolean; port?: number; ip: boolean }

/** Why a connection was refused. Each is shown with the named error network_blocked. */
export type BlockReason =
  | "not_listed"        // the request does not list this host
  | "port_not_allowed"  // the host is listed, but not for this port
  | "private_address"   // it leads to a private address, and is not listed by its exact name
  | "local_address"     // loopback, link-local, cloud metadata or this machine: never
  | "unresolved";       // the name could not be looked up, so it could not be checked

export const BLOCK_REASONS: Record<BlockReason, string> = {
  not_listed: "this request may not reach this host",
  port_not_allowed: "this request may not reach this port of the host",
  private_address: "the host is on a private network, and the request does not list it by its exact name",
  local_address: "the host is this machine, its local network or a cloud metadata address, which is never reachable",
  unresolved: "the host name could not be looked up, so it could not be checked",
};

const NAME = /^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*$/;

/** Reads one entry of a request's allow list; a text is a problem. */
export function parseEntry(raw: string): Entry | string {
  let s = raw.trim().toLowerCase();
  let port: number | undefined;
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end < 0) return `${raw} is not an address`;
    const rest = s.slice(end + 1);
    s = s.slice(1, end);
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) return `${raw} is not an address with a port`;
      port = Number(rest.slice(1));
    }
    if (isIP(s) !== 6) return `${raw} is not an IPv6 address`;
  } else {
    const m = /^(.*):(\d{1,5})$/.exec(s);
    if (m && !m[1]!.includes(":")) { s = m[1]!; port = Number(m[2]); }
    if (s.includes(":")) return `${raw}: write an IPv6 address in brackets, as [2001:db8::1]:443`;
  }
  if (port !== undefined && (port < 1 || port > 65535)) return `${raw}: the port must be from 1 to 65535`;
  if (s.endsWith(".")) s = s.slice(0, -1);
  if (isIP(s)) return { host: s, wildcard: false, port, ip: true };
  const wildcard = s.startsWith("*.");
  const name = wildcard ? s.slice(2) : s;
  if (!NAME.test(name)) return `${raw} is not a host name (a name, *.name, or an address, each with an optional :port)`;
  if (wildcard && !name.includes(".")) return `${raw}: a wildcard must stand for names under a domain, as *.example.com`;
  return { host: name, wildcard, port, ip: false };
}

/** Checks the network rules of a request in the registry. Returns them as kept, or undefined for none. */
export function checkedNetwork(v: unknown, at: string): NetworkRules | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) throw new Error(`${at} must be an object: { "allow": [...], "publicInternet": false }`);
  const o = v as Record<string, unknown>;
  const extra = Object.keys(o).find((k) => k !== "allow" && k !== "publicInternet");
  if (extra) throw new Error(`${at}.${extra} is not a network setting (allow, publicInternet)`);
  const rules: NetworkRules = {};
  if (o.allow !== undefined && o.allow !== null) {
    if (!Array.isArray(o.allow) || o.allow.length > 100) throw new Error(`${at}.allow must be a list of up to 100 host names`);
    const seen = new Set<string>();
    for (const item of o.allow) {
      if (typeof item !== "string") throw new Error(`${at}.allow must be a list of host names`);
      const e = parseEntry(item);
      if (typeof e === "string") throw new Error(`${at}.allow: ${e}`);
      const text = `${e.wildcard ? "*." : ""}${e.ip && e.host.includes(":") ? `[${e.host}]` : e.host}${e.port ? `:${e.port}` : ""}`;
      const kind = classifyAddress(e.ip ? e.host : "", new Set());
      if (e.ip && LOCAL.has(kind)) throw new Error(`${at}.allow: ${item} is a ${kind} address, which a run can never reach`);
      seen.add(text);
    }
    if (seen.size) rules.allow = [...seen];
  }
  if (o.publicInternet !== undefined && o.publicInternet !== null) {
    if (typeof o.publicInternet !== "boolean") throw new Error(`${at}.publicInternet must be true or false`);
    if (o.publicInternet) rules.publicInternet = true;
  }
  return rules.allow || rules.publicInternet ? rules : undefined;
}

// ---------- addresses ----------

export type AddressClass = "public" | "private" | "loopback" | "link-local" | "metadata" | "this machine" | "unspecified" | "multicast" | "reserved";
/** The classes never reached, whatever is listed. */
const LOCAL = new Set<AddressClass>(["loopback", "link-local", "metadata", "this machine", "unspecified", "multicast", "reserved"]);

function v4(ip: string): number {
  const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}
const in4 = (n: number, base: string, bits: number) => bits === 0 || (n >>> (32 - bits)) === (v4(base) >>> (32 - bits));

function class4(ip: string): AddressClass {
  const n = v4(ip);
  if (["100.100.100.200", "168.63.129.16", "192.0.0.192", "169.254.169.254", "169.254.170.2"].includes(ip)) return "metadata";
  if (in4(n, "0.0.0.0", 8)) return "unspecified";
  if (in4(n, "127.0.0.0", 8)) return "loopback";
  if (in4(n, "169.254.0.0", 16)) return "link-local";
  if (in4(n, "224.0.0.0", 4)) return "multicast";
  if (in4(n, "240.0.0.0", 4)) return "reserved"; // and 255.255.255.255
  if (in4(n, "10.0.0.0", 8) || in4(n, "172.16.0.0", 12) || in4(n, "192.168.0.0", 16) || in4(n, "100.64.0.0", 10) || in4(n, "198.18.0.0", 15)) return "private";
  if (in4(n, "192.0.0.0", 24) || in4(n, "192.0.2.0", 24) || in4(n, "198.51.100.0", 24) || in4(n, "203.0.113.0", 24)) return "reserved";
  return "public";
}

/** The eight 16-bit groups of an IPv6 address. */
function groups6(ip: string): number[] {
  let s = ip.split("%")[0] ?? "";
  const tail: number[] = [];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const n = v4(dotted[1]!);
    tail.push(n >>> 16, n & 0xffff);
    s = s.slice(0, -dotted[1]!.length) + "0:0";
  }
  const [head, rest] = s.includes("::") ? (s.split("::") as [string, string]) : [s, undefined];
  const a = head ? head.split(":").map((h) => parseInt(h, 16)) : [];
  const b = rest !== undefined && rest !== "" ? rest.split(":").map((h) => parseInt(h, 16)) : [];
  const g = rest === undefined ? a : [...a, ...new Array(8 - a.length - b.length).fill(0), ...b];
  if (tail.length) g.splice(6, 2, ...tail);
  return g;
}

function class6(ip: string): AddressClass {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups6(ip);
  const g = [g0, g1, g2, g3, g4, g5, g6, g7] as const;
  const embedded = (hi: number, lo: number) => class4(`${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`);
  if (g.every((x) => x === 0)) return "unspecified";
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return "loopback";
  // IPv4 inside IPv6: mapped (::ffff:a.b.c.d), compatible (::a.b.c.d), translated, NAT64 and 6to4.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return embedded(g[6], g[7]);
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return embedded(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return embedded(g[6], g[7]);
  if (g[0] === 0x2002) return embedded(g[1], g[2]);
  if ((g[0] === 0xfd00 && g[1] === 0x0ec2) || ip === "fd20:ce::254" || ip === "fd00:c1::a9fe:a9fe" || ip === "fd00:42::42") return "metadata";
  if ((g[0] & 0xffc0) === 0xfe80) return "link-local";
  if ((g[0] & 0xff00) === 0xff00) return "multicast";
  if ((g[0] & 0xfe00) === 0xfc00) return "private";
  if (g[0] === 0x2001 && g[1] === 0x0db8) return "reserved";
  return "public";
}

/** What kind of address this is. `own`: the addresses of this machine's interfaces. */
export function classifyAddress(ip: string, own: Set<string>): AddressClass {
  const kind = isIP(ip);
  if (!kind) return "reserved";
  if (own.has(ip)) return "this machine";
  // An IPv4 address written as IPv6 (::ffff:a.b.c.d) is this machine too when a.b.c.d is.
  const m = kind === 6 ? /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip) : null;
  if (m && own.has(m[1]!)) return "this machine";
  return kind === 4 ? class4(ip) : class6(ip);
}

// ---------- deciding ----------

export interface Decision {
  ok: boolean;
  reason?: BlockReason;
  /** Where to connect: an address that was checked, or (through a parent proxy) the name. */
  connect?: string;
  viaParent?: boolean;
}

const WEB_PORTS = new Set([80, 443]);
/** Names that only a local network knows: never handed to a parent proxy by name. */
const LOCAL_NAME = /(^|\.)(local|localhost|internal|intranet|lan|home|corp|private|home\.arpa)$/;

function matches(entries: Entry[], host: string, port: number): { exact: boolean } | "port" | undefined {
  let portOnly = false;
  for (const e of entries) {
    const nameOk = e.wildcard ? host.endsWith(`.${e.host}`) : host === e.host;
    if (!nameOk) continue;
    if (e.port ? e.port === port : WEB_PORTS.has(port)) return { exact: !e.wildcard };
    portOnly = true;
  }
  return portOnly ? "port" : undefined;
}

export interface Resolver { (host: string): Promise<string[]> }

/**
 * Decides whether a run may connect to host:port. The name is looked up once here, and
 * the address that passed is the one connected to, so a name cannot be pointed elsewhere
 * between the check and the connection, also through a parent proxy (which is sent the
 * checked address, not the name). A name that cannot be looked up here (a machine that
 * reaches the internet only through a parent proxy) is handed to that proxy by name only
 * when the request lists it exactly: then the parent proxy looks it up, and its address
 * is not checked here. publicInternet and wildcards never reach a name this way.
 */
export async function decide(rules: NetworkRules | undefined, rawHost: string, port: number, resolve: Resolver, own: Set<string>, parentProxy: boolean): Promise<Decision> {
  const host = rawHost.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  // Only a plain host name or address is matched, looked up or handed on.
  if (!isIP(host) && !NAME.test(host)) return { ok: false, reason: "not_listed" };
  const entries = (rules?.allow ?? []).map(parseEntry).filter((e): e is Entry => typeof e !== "string");
  const listed = matches(entries, host, port);
  if (listed === "port") return { ok: false, reason: "port_not_allowed" };
  const publicOk = rules?.publicInternet === true && WEB_PORTS.has(port);
  if (!listed && !publicOk) return { ok: false, reason: "not_listed" };
  const exact = listed !== undefined && listed.exact;

  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try { addresses = await resolve(host); } catch { addresses = []; }
    if (!addresses.length) {
      if (parentProxy && exact && !LOCAL_NAME.test(host)) return { ok: true, connect: host, viaParent: true };
      return { ok: false, reason: "unresolved" };
    }
  }
  let sawPrivate = false;
  for (const a of addresses) {
    const kind = classifyAddress(a, own);
    if (LOCAL.has(kind)) continue;
    if (kind === "private") {
      if (!exact) { sawPrivate = true; continue; }
      return { ok: true, connect: a };
    }
    // A public address: through the parent proxy if there is one, as the checked address
    // (the run's own TLS still names the host), so the parent cannot be led elsewhere by its own lookup.
    return { ok: true, connect: a, ...(parentProxy ? { viaParent: true } : {}) };
  }
  return { ok: false, reason: sawPrivate ? "private_address" : "local_address" };
}
