// The service itself: Claude Code and its login, the backends, application files that
// could not be read, and the records that deleted applications left behind.
import { get, put } from "../api.js";
import { go, at } from "../router.js";
import { sessionColumns } from "./sessions.js";
import { button, chip, h, head, hint, notice, openDialog, section, table } from "../ui.js";

export async function systemPage(): Promise<Node[]> {
  const [status, backends, { files }, records, loose] = await Promise.all([get.status(), get.backends(), get.applications(), get.records(), get.sessions("", 200)]);
  const claude = status.claude ?? {};
  const row = (label: string, value: Node | string) => h("div", "kv", h("span", "hint", label), h("span", null, value));
  const credential: Record<string, string> = {
    shielded: "kept by the server; no run can read it", direct: "the owner's sessions hold it; applications' runs do not", none: "every run holds it (a development setup)",
  };
  const parts: Node[] = [head("System")];
  if (!claude.installed) parts.push(notice("bad", "Claude Code is not installed in this container, so no request can run."));
  else if (!claude.loggedIn) parts.push(notice("bad", "Claude Code is not logged in, so no request can run. Log in with ./ccaas login on the machine that runs the container."));
  parts.push(h("div", "card kvs",
    row("CCaaS", `version ${status.version}, API ${status.apiVersion}`),
    row("Claude Code", claude.installed ? String(claude.version ?? "installed") : "not installed"),
    row("Login", claude.loggedIn ? h("span", null, chip("logged in", "ok"), claude.authMethod ? ` by ${claude.authMethod}` : "") : chip("not logged in", "bad")),
    row("Where the login is", credential[status.isolation?.credential] ?? String(status.isolation?.credential ?? "")),
    row("Runs are kept apart", status.isolation?.clientSpaces ? "yes: each application runs as a user of its own" : "no: everything runs as the server's user (a development setup)"),
  ));

  parts.push(section("Backends"), hint("A backend is one way of running an agent on a model. The first backend that serves a request's model runs it."));
  parts.push(table<(typeof backends)[number]>([
    { head: "Backend", cls: "strong", cell: (b) => b.name },
    { head: "What it is", cls: "wrap", cell: (b) => b.title },
    { head: "Runs agents", cell: (b) => (b.agent ? "yes" : "no") },
  ], backends));

  parts.push(section("Application files"));
  if (!files?.folder) parts.push(hint("No folder of application files is set. Applications are registered here in the console or through the API."));
  else if (!files.problems.length) parts.push(hint(`Applications are also read from ${files.folder} when CCaaS starts. Every file there could be used.`));
  else {
    parts.push(hint(`Applications are also read from ${files.folder} when CCaaS starts. These files could not be used:`));
    parts.push(table<(typeof files.problems)[number]>([
      { head: "File", cls: "mono", cell: (p) => p.file }, { head: "Application", cell: (p) => p.application ?? "" }, { head: "What is wrong", cls: "wrap", cell: (p) => p.message },
    ], files.problems));
  }

  parts.push(section("Sessions outside applications"));
  if (!loose.sessions.length) parts.push(hint("None. Every session on this server belongs to an application and is read there, under Sessions."));
  else {
    parts.push(hint("These sessions were started with the owner's login, not by an application, so no user was charged for them. They can be read here."));
    parts.push(table(sessionColumns(undefined), loose.sessions, { href: (s) => at.session(undefined, s.id) }));
  }

  const left = records.filter((r) => !r.registered);
  parts.push(section("Records of deleted applications"));
  if (!left.length) parts.push(hint("None. When an application is deleted, its users' credit, its ledger and its runs stay on record until you remove them here."));
  else {
    parts.push(hint("These applications were deleted. Their users' credit, their ledger and their runs are still on record."));
    parts.push(table<(typeof left)[number]>([
      { head: "Application", cls: "strong", cell: (r) => r.name },
      { head: "", cell: (r) => h("div", "acts", button("Remove its records", () => openDialog({
        title: `Remove every record of ${r.name}?`,
        body: [h("p", null, "Its users' credit, its ledger lines and its runs are removed for good. This cannot be undone.")],
        submit: "Remove", danger: true,
        run: async () => { await put.forget(r.name); go(at.system()); },
      }))) },
    ], left));
  }
  return parts;
}
