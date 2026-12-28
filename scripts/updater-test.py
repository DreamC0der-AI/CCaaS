#!/usr/bin/env python3
"""Rehearses deploy/updater/ccaas-updater with real git, signatures and Docker: a small program
with a database, released again and again, well and badly. CCaaS is played by this script.

  scripts/updater-test.py        needs Docker and node:22-alpine; takes about a minute
"""
import http.server, json, os, shutil, sqlite3, subprocess, sys, tempfile, threading, uuid
from pathlib import Path

root = Path(tempfile.mkdtemp(prefix=".updater-test-", dir=Path(__file__).resolve().parent.parent))  # a folder Docker's machine can see
updater = Path(__file__).resolve().parent.parent / "deploy/updater/ccaas-updater"
project = f"updatertest{uuid.uuid4().hex[:8]}"
passed, failed = 0, 0


def check(name, ok, got=""):
    global passed, failed
    if ok:
        passed += 1
    else:
        failed += 1
    print(f"  {'ok   ' if ok else 'FAIL '} {name}" + ("" if ok else f"\n        got: {str(got)[-1500:]}"), flush=True)


def sh(*cmd, cwd=None, ok=True):
    p = subprocess.run([str(c) for c in cmd], cwd=cwd, capture_output=True, text=True)
    if ok and p.returncode:
        raise RuntimeError(f"{cmd}: {p.stderr}")
    return p.stdout.strip()


# ---------- CCaaS, played here ----------
ccaas = {"busy": False, "reads": [], "auth": set()}


class Fake(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def answer(self, body):
        ccaas["auth"].add(self.headers["Authorization"])
        data = json.dumps(body).encode()
        self.send_response(200); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)

    def do_GET(self):
        self.answer({"applications": [{"name": "demo", "busy": ccaas["busy"]}, {"name": "other", "busy": True}]})

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        requests = json.loads((root / "apps/demo.json").read_text())["requests"]
        ccaas["reads"].append(sorted(requests))
        if (root / "apps/stage.json").exists():
            ccaas["stage"] = json.loads((root / "apps/stage.json").read_text())
        self.answer({"files": [{"file": "demo.json", "ok": "wrong" not in requests, "message": ""}]})


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake)
threading.Thread(target=server.serve_forever, daemon=True).start()

# ---------- the program and its repository ----------
repo = root / "repo"
PROGRAM = """
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
const { version, breaks, schema } = JSON.parse(readFileSync("/app/about.json", "utf8"));
const db = new DatabaseSync("/data/demo.db");
if (breaks === "start") throw new Error("this version does not start");
if (Number(db.prepare("PRAGMA user_version").get().user_version) < schema) db.exec(`PRAGMA user_version = ${schema}`);
const notes = db.prepare("SELECT count(*) AS n FROM notes").get().n;
createServer((q, r) => { r.statusCode = q.url === "/status" && breaks === "check" ? 500 : 200; r.end(JSON.stringify({ ok: true, version: breaks === "version" ? "0" : version, notes })); }).listen(8080);
"""


def release(version, sign=True, tag=None, breaks=None, schema=1, requests=("ask",), key="good"):
    (repo / "about.json").write_text(json.dumps({"version": version, "breaks": breaks, "schema": schema}))
    (repo / "demo.json").write_text(json.dumps({"name": "demo", "requests": {r: {} for r in requests}}))
    sh("git", "add", "-A", cwd=repo)
    sh("git", "commit", "-qm", version, cwd=repo)
    tag = tag or f"demo-{version}"
    if sign:
        sh("git", "-c", "gpg.format=ssh", "-c", f"user.signingkey={root / key}", "tag", "-s", "-m", tag, tag, cwd=repo)
    else:
        sh("git", "tag", "-a", "-m", tag, tag, cwd=repo)


def do(*args):
    p = subprocess.run([sys.executable, updater, *args], env={**os.environ, "CCAAS_UPDATER_CONFIG": str(root / "etc/config.json")}, capture_output=True, text=True)
    return p.stdout + p.stderr


def now():
    return json.loads((root / "public/updates.json").read_text())["apps"]["demo"]


def running():
    c = sh("docker", "compose", "ps", "-q", "demo", cwd=root / "project")
    return sh("docker", "inspect", "-f", "{{.Config.Image}}", c).split(":")[-1] if c else None


def file_now():
    return sorted(json.loads((root / "apps/demo.json").read_text())["requests"])


try:
    for d in ("repo", "project", "data", "etc", "public", "apps"):
        (root / d).mkdir()
    for k in ("good", "bad"):
        sh("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", root / k)
    (root / "etc/signers").write_text(f'release namespaces="git" {(root / "good.pub").read_text()}')
    sh("git", "init", "-q", cwd=repo)
    for k, v in (("user.name", "test"), ("user.email", "test@example.test"), ("commit.gpgsign", "false")):
        sh("git", "config", k, v, cwd=repo)
    (repo / "server.mjs").write_text(PROGRAM)
    (repo / "Dockerfile").write_text('FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node", "--disable-warning=ExperimentalWarning", "server.mjs"]\n')
    db = sqlite3.connect(root / "data/demo.db")
    db.executescript("PRAGMA journal_mode=WAL; CREATE TABLE notes (t TEXT); INSERT INTO notes VALUES ('kept');")
    db.close()
    os.chmod(root / "data", 0o777)
    (root / "project/compose.yaml").write_text(f"""name: {project}
services:
  demo:
    image: ${{DEMO_IMAGE:?}}
    init: true
    environment: {{ KEY: "${{DEMO_KEY}}" }}
    volumes: ["{root}/data:/data"]
    healthcheck: {{ test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"], interval: 2s, start_period: 5s }}
""")
    (root / "project/.env").write_text("DEMO_KEY=secret-stays\n")
    (root / "ccaas.env").write_text("CCAAS_TOKEN=owner\n")
    (root / "etc/config.json").write_text(json.dumps({
        "home": str(root / "home"), "status_file": str(root / "public/updates.json"), "signers": str(root / "etc/signers"), "known_hosts": "/dev/null", "check_seconds": 12, "min_free_gb": 1,
        "ccaas": {"url": f"http://127.0.0.1:{server.server_port}", "env_file": str(root / "ccaas.env")},
        "apps": [{"name": "demo", "repo": f"file://{repo}", "tags": "demo-", "image": project, "image_var": "DEMO_IMAGE", "build": ".", "project_dir": str(root / "project"), "service": "demo",
                  "database": str(root / "data/demo.db"), "app_file": {"from": "demo.json", "to": str(root / "apps/demo.json")}, "wait_for": ["demo"],
                  "trial": {"data": "/data", "port": 8080, "path": "/"}, "checks": [{"port": 8080, "path": "/status", "has": {"version": "$version"}}]}]}))

    print("The first release, and one that changes the requests")
    release("1.0.0", requests=("ask", "old"))
    out = do("tick")
    check("1.0.0 runs", running() == "1.0.0" and now()["state"] == "ok" and now()["running"] == "1.0.0", out)
    check("the settings keep their other lines", "DEMO_KEY=secret-stays" in (root / "project/.env").read_text())
    ccaas["reads"].clear()
    release("1.1.0", requests=("ask", "new"))
    ccaas["busy"] = True
    out = do("tick")
    check("it waits while a request is running", running() == "1.0.0" and now()["state"] == "waiting" and now()["step"] == "requests_running", out)
    ccaas["busy"] = False
    out = do("tick")
    check("then 1.1.0 runs", running() == "1.1.0" and now()["state"] == "ok", out)
    check("both sets of requests were open during the switch, the old one closed after", ccaas["reads"] == [["ask", "new", "old"], ["ask", "new"]] and file_now() == ["ask", "new"], ccaas["reads"])
    check("a round with nothing new does nothing", do("tick") == "")
    backup = Path(json.loads(do("status"))["last_backup"])
    check("the backup holds the data, the file and the settings", sqlite3.connect(backup / "demo.db").execute("SELECT t FROM notes").fetchone() == ("kept",) and (backup / "demo.json").exists() and (backup / "env").exists())

    print("Tags that do not count")
    release("1.2.0", sign=False)
    release("1.2.1", key="bad")
    sh("git", "tag", "-f", "demo-9.0.0", "demo-1.0.0", cwd=repo, ok=False)
    out = do("tick")
    check("unsigned, signed by a stranger, and an old signed tag under a new name", running() == "1.1.0" and out.count("not signed") == 3, out)

    print("Bad releases")
    release("1.3.0", breaks="start")
    out = do("tick")
    check("one that does not start is stopped by the trial; what runs is not touched", running() == "1.1.0" and now()["state"] == "refused" and now()["step"] == "trial", out)
    release("1.4.0", requests=("ask", "wrong"))
    out = do("tick")
    check("an application file CCaaS refuses: back", running() == "1.1.0" and now()["state"] == "went_back" and now()["step"] == "application_file" and file_now() == ["ask", "new"], out)
    release("1.5.0", breaks="check", requests=("ask", "newer"), schema=2)
    out = do("tick")
    check("one that starts but fails its checks goes back, with its file", running() == "1.1.0" and now()["state"] == "went_back" and now()["step"] == "check" and file_now() == ["ask", "new"], out)
    check("a failed release is not tried again", do("tick") == "" and now()["state"] == "went_back")
    check("the data was not put back", sqlite3.connect(root / "data/demo.db").execute("PRAGMA user_version").fetchone()[0] == 2)

    print("Cut short, and taken back by hand")
    release("1.6.0")
    do("tick")
    check("a good release after bad ones runs", running() == "1.6.0" and now()["state"] == "ok", now())
    state = json.loads((root / "home/state.json").read_text())
    state["demo"]["open"] = True
    (root / "home/state.json").write_text(json.dumps(state))
    out = do("tick")
    check("a switch cut short goes back at the next round", running() == "1.1.0" and now()["step"] == "cut_short", out)
    do("retry", "demo")
    do("tick")
    check("retry tries it again", running() == "1.6.0", now())
    out = do("rollback", "demo")
    check("rollback goes back, and it stays so", running() == "1.1.0" and do("tick") == "" and now()["step"] == "taken_back", out)
    do("pause", "demo")
    release("1.7.0")
    do("tick")
    check("paused: a release waits", running() == "1.1.0" and now()["state"] == "paused")
    do("resume", "demo")
    do("tick")
    check("resumed: it runs", running() == "1.7.0" and now()["state"] == "ok", now())

    print("A trial site first")
    config = json.loads((root / "etc/config.json").read_text())
    live = config["apps"][0]
    (root / "project2").mkdir(); (root / "data2").mkdir(); os.chmod(root / "data2", 0o777)
    shutil.copy(root / "data/demo.db", root / "data2/demo.db")
    (root / "project2/compose.yaml").write_text((root / "project/compose.yaml").read_text().replace(f"name: {project}", f"name: {project}s").replace(f"{root}/data:", f"{root}/data2:"))
    (root / "project2/.env").write_text("DEMO_KEY=other\n")
    live["tried_on"] = "stage"
    config["apps"].insert(0, {**{k: v for k, v in live.items() if k != "tried_on"}, "name": "stage", "tags": "demo-stage-", "image": f"{project}-stage", "project_dir": str(root / "project2"), "database": str(root / "data2/demo.db"),
                              "app_file": {"from": "demo.json", "to": str(root / "apps/stage.json"), "set": {"name": "stage", "domain": ["stage"]}}})
    (root / "etc/config.json").write_text(json.dumps(config))
    stage = lambda: json.loads((root / "public/updates.json").read_text())["apps"]["stage"]
    image = lambda name: sh("docker", "image", "inspect", "-f", "{{.Id}}", name)
    release("2.0.0", tag="demo-stage-2.0.0")
    out = do("tick")
    check("a trial release runs on the trial site only", stage()["running"] == "2.0.0" and running() == "1.7.0" and now()["state"] == "ok", out)
    check("its application file has its own name", ccaas["stage"] == {"name": "stage", "domain": ["stage"], "requests": {"ask": {}}}, ccaas.get("stage"))
    sign = lambda tag: sh("git", "-c", "gpg.format=ssh", "-c", f"user.signingkey={root / 'good'}", "tag", "-s", "-m", tag, tag, "demo-stage-2.0.0^{commit}", cwd=repo)
    sign("demo-2.0.1")
    out = do("tick")
    check("a live release that was not tried waits", running() == "1.7.0" and now()["state"] == "waiting" and now()["step"] == "not_tried_on_stage", out)
    sh("git", "tag", "-d", "demo-2.0.1", cwd=repo)
    sign("demo-2.0.0")
    out = do("tick")
    check("the tried one goes live, with the same image", running() == "2.0.0" and now()["state"] == "ok" and image(f"{project}:2.0.0") == image(f"{project}-stage:2.0.0"), out)
    release("2.1.0", tag="demo-stage-2.1.0")
    do("tick")
    release("2.1.0", requests=("ask", "more"))
    out = do("tick")
    check("the same version from another commit waits", running() == "2.0.0" and now()["step"] == "not_tried_on_stage", out)
    release("2.2.0", tag="demo-stage-2.2.0")
    do("tick")
    do("rollback", "stage")
    sh("git", "tag", "-d", "demo-2.1.0", cwd=repo)
    sh("git", "-c", "gpg.format=ssh", "-c", f"user.signingkey={root / 'good'}", "tag", "-s", "-m", "x", "demo-2.2.0", "demo-stage-2.2.0^{commit}", cwd=repo)
    out = do("tick")
    check("one taken back on the trial site waits", running() == "2.0.0" and now()["release"] == "2.2.0" and now()["step"] == "not_tried_on_stage", out)
    text = (root / "public/updates.json").read_text()
    check("the public file holds no path, key or message", str(root) not in text and "secret" not in text and "Error" not in text, text)
    check("CCaaS was asked with the owner's token", ccaas["auth"] == {"Bearer owner"})
finally:
    sh("docker", "compose", "down", "-t", "1", cwd=root / "project", ok=False)
    if (root / "project2").exists():
        sh("docker", "compose", "down", "-t", "1", cwd=root / "project2", ok=False)
    images = sh("docker", "images", project, "-q", ok=False).split() + sh("docker", "images", f"{project}-stage", "-q", ok=False).split()
    if images:
        sh("docker", "rmi", "-f", *set(images), ok=False)
    shutil.rmtree(root, ignore_errors=True)
print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
