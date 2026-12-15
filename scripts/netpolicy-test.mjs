// The network rules of a request (server/src/netpolicy.ts), on their own: what the
// registry accepts, how addresses are classed, and what a run may connect to. No server,
// no network: names are "looked up" in a table here.
//
//   node scripts/netpolicy-test.mjs
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "netpolicy-test-"));
const out = join(dir, "netpolicy.mjs");
await build({ entryPoints: [new URL("../server/src/netpolicy.ts", import.meta.url).pathname], outfile: out, format: "esm", platform: "node", bundle: true, logLevel: "error" });
const { checkedNetwork, classifyAddress, decide } = await import(out);
rmSync(dir, { recursive: true, force: true });

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${JSON.stringify(detail)}` : ""}`); }
}
const throws = (f) => { try { f(); return false; } catch (err) { return err.message; } };

console.log("\nWhat the registry accepts");
check("no rules: undefined (only the model)", checkedNetwork(undefined, "n") === undefined && checkedNetwork({}, "n") === undefined && checkedNetwork({ allow: [], publicInternet: false }, "n") === undefined);
check("names, wildcards, ports and addresses are kept, written one way",
  JSON.stringify(checkedNetwork({ allow: ["API.Example.com.", "*.cdn.example.com:8443", "db:5432", "10.0.0.5", "[2606:4700::1111]:443", "api.example.com"] }, "n"))
  === JSON.stringify({ allow: ["api.example.com", "*.cdn.example.com:8443", "db:5432", "10.0.0.5", "[2606:4700::1111]:443"] }),
  checkedNetwork({ allow: ["API.Example.com.", "*.cdn.example.com:8443", "db:5432", "10.0.0.5", "[2606:4700::1111]:443", "api.example.com"] }, "n"));
for (const bad of ["127.0.0.1", "169.254.169.254", "[::1]", "0.0.0.0", "[::ffff:127.0.0.1]", "[fd00:ec2::254]"]) {
  check(`${bad} is refused: never reachable`, /never reach/.test(throws(() => checkedNetwork({ allow: [bad] }, "n")) || ""), throws(() => checkedNetwork({ allow: [bad] }, "n")));
}
for (const bad of ["exa mple.com", "*", "*.com", "http://x.com", "x.com:0", "x.com:70000", "2001:db8::1", "a/b"]) {
  check(`"${bad}" is not an entry`, !!throws(() => checkedNetwork({ allow: [bad] }, "n")), bad);
}
check("an unknown setting is refused", /not a network setting/.test(throws(() => checkedNetwork({ open: true }, "n")) || ""));
check("publicInternet must be true or false", !!throws(() => checkedNetwork({ publicInternet: "yes" }, "n")));
check("at most 100 entries", !!throws(() => checkedNetwork({ allow: Array.from({ length: 101 }, (_, i) => `h${i}.example.com`) }, "n")));

console.log("\nAddresses");
const own = new Set(["172.18.0.3", "fd00::3"]);
const classes = {
  "8.8.8.8": "public", "10.1.2.3": "private", "172.20.0.1": "private", "192.168.1.1": "private", "100.64.0.1": "private",
  "127.0.0.53": "loopback", "169.254.169.254": "metadata", "169.254.1.1": "link-local", "0.0.0.0": "unspecified", "224.0.0.1": "multicast",
  "255.255.255.255": "reserved", "172.18.0.3": "this machine", "::ffff:172.18.0.3": "this machine", "fd00::3": "this machine",
  "::1": "loopback", "::": "unspecified", "::ffff:127.0.0.1": "loopback", "::ffff:7f00:1": "loopback", "::127.0.0.1": "loopback",
  "64:ff9b::a9fe:a9fe": "metadata", "2002:a00:1::": "private", "2002:7f00:1::": "loopback", "fe80::1": "link-local",
  "fd12::1": "private", "fd00:ec2::254": "metadata", "ff02::1": "multicast", "2606:4700::1111": "public", "2001:db8::1": "reserved",
};
for (const [ip, want] of Object.entries(classes)) {
  const got = classifyAddress(ip, own);
  check(`${ip}: ${want}`, got === want, got);
}

console.log("\nWhat a run may connect to");
const dns = {
  "example.com": ["93.184.215.14"], "api.example.com": ["93.184.215.15"], "x.cdn.example.com": ["93.184.215.16"],
  "db": ["172.20.0.9"], "db.example.com": ["10.0.0.9"], "rebind.example.com": ["127.0.0.1"], "meta.example.com": ["169.254.169.254"],
  "mixed.example.com": ["10.0.0.1", "93.184.215.20"], "self.example.com": ["172.18.0.3"],
};
const resolve = async (h) => { if (dns[h]) return dns[h]; throw new Error("ENOTFOUND"); };
const d = (rules, host, port, parent = false) => decide(rules, host, port, resolve, own, parent);
const cases = [
  ["no rules: nothing", undefined, "example.com", 443, { ok: false, reason: "not_listed" }],
  ["listed: reached, at the address that was checked", { allow: ["example.com"] }, "example.com", 443, { ok: true, connect: "93.184.215.14" }],
  ["listed, port 80 too", { allow: ["example.com"] }, "example.com", 80, { ok: true }],
  ["listed without a port: not 22", { allow: ["example.com"] }, "example.com", 22, { ok: false, reason: "port_not_allowed" }],
  ["listed with a port: only that port", { allow: ["example.com:8443"] }, "example.com", 443, { ok: false, reason: "port_not_allowed" }],
  ["name case and the dot at the end do not matter", { allow: ["example.com"] }, "EXAMPLE.com.", 443, { ok: true }],
  ["a wildcard: names under it", { allow: ["*.cdn.example.com"] }, "x.cdn.example.com", 443, { ok: true }],
  ["a wildcard: not the name itself", { allow: ["*.example.com"] }, "example.com", 443, { ok: false, reason: "not_listed" }],
  ["a host that is not a plain name is refused", { allow: ["*.example.com"] }, "a b.example.com", 443, { ok: false, reason: "not_listed" }],
  ["…also with publicInternet", { publicInternet: true }, "x.example.com/../", 443, { ok: false, reason: "not_listed" }],
  ["a name that only ends the same is not under it", { allow: ["*.example.com"] }, "badexample.com", 443, { ok: false, reason: "not_listed" }],
  ["a private host listed exactly: reached", { allow: ["db:5432"] }, "db", 5432, { ok: true, connect: "172.20.0.9" }],
  ["a private host under a wildcard: not", { allow: ["*.example.com"] }, "db.example.com", 443, { ok: false, reason: "private_address" }],
  ["a private host with publicInternet: not", { publicInternet: true }, "db.example.com", 443, { ok: false, reason: "private_address" }],
  ["a listed name that leads to loopback: never", { allow: ["rebind.example.com"] }, "rebind.example.com", 443, { ok: false, reason: "local_address" }],
  ["a listed name that leads to the metadata address: never", { allow: ["meta.example.com"] }, "meta.example.com", 80, { ok: false, reason: "local_address" }],
  ["a listed name that leads to this machine: never", { allow: ["self.example.com"] }, "self.example.com", 443, { ok: false, reason: "local_address" }],
  ["a name with a private and a public address: the public one, under a wildcard", { allow: ["*.example.com"] }, "mixed.example.com", 443, { ok: true, connect: "93.184.215.20" }],
  ["publicInternet: a public name on 443", { publicInternet: true }, "example.com", 443, { ok: true }],
  ["publicInternet: not on other ports", { publicInternet: true }, "example.com", 25, { ok: false, reason: "not_listed" }],
  ["publicInternet: a public address", { publicInternet: true }, "8.8.8.8", 443, { ok: true, connect: "8.8.8.8" }],
  ["publicInternet: not the metadata address", { publicInternet: true }, "169.254.169.254", 80, { ok: false, reason: "local_address" }],
  ["publicInternet: not loopback written as IPv6", { publicInternet: true }, "[::ffff:127.0.0.1]", 80, { ok: false, reason: "local_address" }],
  ["a listed private address: reached", { allow: ["10.0.0.5"] }, "10.0.0.5", 443, { ok: true }],
  ["a name that cannot be looked up: refused", { allow: ["nowhere.example.com"] }, "nowhere.example.com", 443, { ok: false, reason: "unresolved" }],
  ["…with a parent proxy, a listed one goes to it by name", { allow: ["nowhere.example.com"] }, "nowhere.example.com", 443, { ok: true, connect: "nowhere.example.com", viaParent: true }, true],
  ["…with a parent proxy, publicInternet does not hand a name on", { publicInternet: true }, "nowhere.example.com", 443, { ok: false, reason: "unresolved" }, true],
  ["…nor does a wildcard", { allow: ["*.example.com"] }, "nowhere.example.com", 443, { ok: false, reason: "unresolved" }, true],
  ["…nor a local name, even listed", { allow: ["printer.local"] }, "printer.local", 443, { ok: false, reason: "unresolved" }, true],
  ["…with a parent proxy, publicInternet does not reach single names", { publicInternet: true }, "intranet", 80, { ok: false, reason: "unresolved" }, true],
  ["with a parent proxy, a public address goes to it as the checked address", { allow: ["example.com"] }, "example.com", 443, { ok: true, connect: "93.184.215.14", viaParent: true }, true],
  ["with a parent proxy, a private one is still connected to directly", { allow: ["db:5432"] }, "db", 5432, { ok: true, connect: "172.20.0.9" }, true],
];
for (const [name, rules, host, port, want, parent] of cases) {
  const got = await d(rules, host, port, parent);
  check(name, Object.entries(want).every(([k, v]) => got[k] === v), got);
}

console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  failed: ${f}`);
process.exit(failures.length ? 1 : 0);
