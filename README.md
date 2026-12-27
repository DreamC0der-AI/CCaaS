# CCaaS: Claude Code as a Service

Claude Code running inside a Docker sandbox, with a small server in front of it.
You log Claude Code in once inside the container, and then use it from a browser
(a chat client like claude.ai) or from any program through the same HTTP API.

This is the first part of a future agent cowork platform. Version 1 is deliberately
small: one container, one user, one login token.

```
 browser / agent ──HTTP + token──▶  CCaaS server ──spawns──▶  claude -p (headless)
                                    (port 8787)               one working folder per session
                └──────────── one Docker container, two users inside, resource-limited ─────┘
```

## Quick start

You need Docker. On a Mac, Colima is a free way to get it:

```bash
brew install colima docker docker-compose docker-buildx
```

```bash
colima start --cpu 4 --memory 6
```

Then, in this folder:

```bash
./ccaas up
```

```bash
./ccaas login
```

`./ccaas login` runs Claude Code's own login inside the container. It prints a link;
open it in your browser, approve, and paste the code back into the terminal. The login
is stored in a Docker volume, so you do this once.

```bash
./ccaas token
```

Open <http://localhost:8787> and paste the token: that is the console. The chat demo, an
example application with its own server, users and simulated payment, is in
[applications/chat](applications/chat/README.md).

### Using an API key instead of the interactive login

Create a file named `.env` next to `compose.yaml` containing `ANTHROPIC_API_KEY=...`
and run `./ccaas up` again. A token from `claude setup-token` works the same way as
`CLAUDE_CODE_OAUTH_TOKEN=...`. Either stays with the server: Claude Code is not given
it (see [The Claude credential](#the-claude-credential-and-the-gateway)).

## Deploying it beside an application

An application that needs a CCaaS runs it "side by side": the application in its own
container, CCaaS next to it from the published image
`ghcr.io/dreamc0der-ai/ccaas:<version>`, the two talking over HTTP with the
application's key. What the application may ask for is one JSON file in the
application's repository, registered when CCaaS starts.

[docs/DEPLOY.md](docs/DEPLOY.md) is the guide, written so that the application's own
agent can follow it; `deploy/` holds the template (compose file, application file, list
of secrets). `scripts/deploy-test.sh [image]` tries the template with a real image.

Versions: a tag `v0.3.0` on `main` publishes the image with the tags `0.3.0`, `0.3`
and `latest`, for linux/amd64 and linux/arm64 (`.github/workflows/image.yml`). The
image holds the server and Claude Code only: no login, no key, no data.

## Behind a proxy

If the machine reaches the internet through a local proxy (Clash, V2Ray and similar),
the container needs to be told, or `./ccaas login` fails with
`getaddrinfo EAI_AGAIN platform.claude.com`. Create `compose.override.yaml` next to
`compose.yaml` (it is git-ignored) and run `./ccaas up`:

```yaml
services:
  ccaas:
    environment:
      HTTPS_PROXY: http://192.168.5.2:7897   # Colima: 192.168.5.2 is the Mac. Use your proxy's port.
      HTTP_PROXY: http://192.168.5.2:7897
      NO_PROXY: localhost,127.0.0.1,::1
```

With Docker Desktop or OrbStack use `host.docker.internal` instead of `192.168.5.2`.
On a server with direct internet access none of this is needed.

## What you get

- **Console** at `/`, a page of its own behind the owner's login, in Chinese. It manages
  applications and finds exceptions. The overview says what needs a look now and how each
  application is doing; an application's page lists its tasks by TaskId with status,
  model, tokens, dollars and time; a task shows its calls by request type; the exceptions
  put the same error of the same request type in one line, with the TaskIds, and count the calls that were refused. It shows no
  user of an application, no balance, no price in credit and no prompt. One page for cost
  and model prices, one for the system. Every page has its own address, so Back, a reload
  and a link work. Only for an application whose balances CCaaS keeps, the settings have a
  panel to give or take back credit.

  ![The console](page-console.png)
- **Chat demo** in [applications/chat](applications/chat/README.md): an example of an
  application beside CCaaS. Its own small server holds the application's two keys, has
  its own users and makes their user tokens, and adds credit after a simulated payment.
- **What users say stays with the application.** The console and the owner's login show
  that a task ran, how it ended and what it cost, not what was said in it: only the
  application's own key reads that. Sessions that belong to no application are the owner's
  own and are listed, to read, on the System page.
- **HTTP API** under `/api/v1`: create sessions, send prompts, stream events (SSE),
  resume. The console uses only this API, and other clients (another front end, a
  CLI, an agent) can use all of it: each gets a token of its own (`./ccaas add-token
  <name>`), and a front end on another origin is
  allowed with `CCAAS_CORS_ORIGINS`. See [docs/API.md](docs/API.md).
  `node scripts/api-test.mjs http://localhost:8787 "$(./ccaas token)"` checks a running
  server over HTTP; with `--turns` it also runs a few short turns.
- **Resume**: each session is a real Claude Code session with its own working folder.
  Sending another message resumes it, also after a container restart. You can open
  the same session in a terminal with `./ccaas claude --resume <session id>`.
- **Headless browser**: the image has Chromium with Latin, CJK and emoji fonts, and
  sessions are told about it, so Claude can render a page or chart to a PNG or PDF and
  check its own pages.
- **Sandbox**: a read-only root filesystem, no privilege escalation, and memory, CPU
  and process limits. Only four volumes are writable. Inside, the server and Claude
  Code are separate unprivileged users: the server (`ccaas`) keeps `/data` to itself;
  Claude Code runs as `node` for your own sessions (`/home/node`, `/workspace`) and as
  a user of its own for each client token (`/spaces/c…`), with no Linux capabilities.
  No turn can read `/data`, another client's files, or the Claude credential, which
  the server keeps and adds to model calls itself. See
  [Security notes](#security-notes-for-v1).

## Tasks for your own programs

A program that wants Claude Code to work on many things at once sends each piece of
work with a name of its own choosing, a **track-id**, and gets the answer back with the
same track-id:

The program has to be registered first, in the **application registry**: where its
calls may come from (its domain), which models it may use, and which requests it may
make, each with a price in credits. A call that is not registered is refused. Describe
the program in a file, for example `chat-demo.json` (the chat demo keeps its own in `applications/chat/application.json`):

```json
{
  "name": "chat-demo",
  "domain": ["172.16.0.0/12"],
  "requests": {
    "chat": { "credit": 5, "model": "claude-haiku-5-5", "systemPrompt": "Answer the user's message briefly." }
  }
}
```

```bash
./ccaas add-app chat-demo.json
```

That prints the application's key once. Each request is charged to one of the
program's own end users, named by any id the program gives them (the **user token**).
A user starts with no credit, so give them some:

```bash
./ccaas topup chat-demo u-48213 100
```

The program sends its key and the user token with every call:

```sh
curl -sS -X POST http://localhost:8787/api/v1/tasks \
  -H "Authorization: Bearer $CHAT_DEMO_KEY" -H "Content-Type: application/json" \
  -d '{"request":"chat","userToken":"u-48213","trackId":"chat-0001","input":{"message":"Hello"}}'
# {"ok":true,"trackId":"chat-0001","request":"chat","credit":5,"charged":5,"creditLeft":95,"result":"…", ...}
```

A request that completes costs its price, and so does one stopped at a limit or at the
time limit, since the work was done; one that fails, or that the server could not run,
costs nothing ([Outcomes](docs/API.md#outcomes) has the full list). A user without
enough credit is refused (`402 quota_exceeded`) before anything runs.

A registered request can also say what a run of it may do, so that a fixed price is
safe: which tools the agent gets (`"tools": ["Read", "Write"]`), whether it may start
sub-agents (off unless `"subAgents": true`), and limits per run
(`"limits": { "modelCalls": 15, "costUsd": 0.12, "minutes": 5 }`). A run that reaches a
limit is stopped (and charged). Every run is given a cost in dollars at the API's
list prices, also while you run on a subscription login, and `./ccaas costs chat-demo`
shows that cost against the credits taken for each request, which is what you need to
set a price.

About the domain: a call from a program on the same Mac reaches the container through
Docker, and the server sees an address of Docker's own network for it (such as
`172.19.0.1`), not `127.0.0.1`. That address can change when the container is made
anew, so for local use register Docker's range, `172.16.0.0/12`. With the port bound
to this machine (the default), that means "from this Mac". A refused call says which
address it came from. For a deployed program, register its domain name instead. `"*"`
allows any place.

Different track-ids run in parallel, one per 1.5 GB of the container's memory (2 on a
4 GB server, at most 5) by default; more than that wait
their turn instead of failing. A later request with the same track-id continues that
conversation; a track-id belongs to the end user who first used it. A request can be words (`text`) or a fixed format (`input`, any JSON);
how it is treated is the registered request's `systemPrompt`. Each application's
track-ids and files are its own. What was said in a
task is read with the application's key only. See [Applications](docs/API.md#applications), [Quotas](docs/API.md#quotas) and
[Tasks by track-id](docs/API.md#tasks-by-track-id), and
[Dispatch](docs/API.md#dispatch-backends-limits-cost-and-the-record-of-runs). The whole
plan, with the API backends that come next, is in [docs/DESIGN.md](docs/DESIGN.md).

## Commands

| Command | What it does |
| --- | --- |
| `./ccaas up` | Build and start the container |
| `./ccaas https` | The same, with HTTPS (Caddy) in front |
| `./ccaas mail` | Print the newest login mail, when no mail server is set |
| `./ccaas down` | Stop it. Logins and sessions are kept in volumes |
| `./ccaas login` / `logout` | Log Claude Code in or out, inside the container |
| `./ccaas status` | Container state and Claude Code login state |
| `./ccaas token` | Print the login token for the web client and API |
| `./ccaas new-token` | Replace the generated login token |
| `./ccaas add-token <name>` | Make a token for one client of the API; it is printed once |
| `./ccaas tokens` | List the client tokens |
| `./ccaas revoke-token <id>` | End a client's token |
| `./ccaas logs` | Follow the server log |
| `./ccaas claude [args]` | Interactive Claude Code in the container |
| `./ccaas shell` | A shell in the container, as Claude's user (`node`) |
| `./ccaas backup` | Make a backup now (see [Backups](#backups)) |
| `./ccaas backups` | List the backups |
| `./ccaas restore <name>` | Put a backup back. It stops the server, saves what is there now as a backup of its own, and starts it again |
| `./ccaas remote <command>` | Look after a CCaaS on another machine ([Running a server](#running-a-server)) |
| `./ccaas add-admin-token <name> [days]` | Make a token for `./ccaas remote`; `admin-tokens`, `revoke-admin-token <id>` and `admin-log` go with it |
| `./ccaas reload-apps` | Read the application files again, without a restart |
| `./ccaas build-multiarch [image:tag]` | Build for linux/amd64 and linux/arm64, pushing if a tag is given |

## Settings

All optional. Put them in a `.env` file next to `compose.yaml`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | unset | API key for Claude, instead of `./ccaas login`. The server keeps it; Claude Code never sees it |
| `CLAUDE_CODE_OAUTH_TOKEN` | unset | Subscription token from `claude setup-token`. Kept by the server in the same way |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Where the gateway sends model calls, for example a gateway of your own |
| `CCAAS_OWNER_LOGIN` | `shielded` | `shielded`: no turn can read the Claude Code login. `direct`: your own sessions keep it, and with it the connectors of your claude.ai account; client tokens never get it. See [The Claude credential](#the-claude-credential-and-the-gateway) |
| `CCAAS_TOKEN` | generated | Login token for the web client and API (16+ characters) |
| `CCAAS_CORS_ORIGINS` | unset | Origins of other web front ends that may call the API from a browser, comma-separated (`https://app.example.com,http://localhost:3000`), or `*`. They authenticate with a token in `Authorization`, not the cookie |
| `CCAAS_PORT` | `8787` | Port on the host |
| `CCAAS_BIND` | `127.0.0.1` | Host address to listen on |
| `CCAAS_MODEL` | Claude Code's default | Model for new sessions |
| `CCAAS_PERMISSION_MODE` | `bypassPermissions` | Mode for new sessions. `default` asks before tool calls. Also `acceptEdits`, `dontAsk`, `plan` |
| `CCAAS_MAX_CONCURRENT_TURNS` | one per 1.5 GB of memory, 1 to 5 (2 on 4 GB) | Turns that may run at once, over all sessions and tasks; the others wait. A running turn takes roughly 200 to 400 MB of the container's memory (`CCAAS_MEMORY`), more when it runs tools or the browser |
| `CCAAS_MAX_TURNS_PER_APPLICATION` | half of `CCAAS_MAX_CONCURRENT_TURNS`, at least 1 | Requests one application may run at once while a request of another application waits for a place. Alone, an application uses every place |
| `CCAAS_IDLE_DAYS` | `30` | A session or task nobody has used for this many days is deleted with all its files (a cleanup when the server starts and once a day). `0` keeps them |
| `CCAAS_LOG_MAX_MB` / `CCAAS_LOG_FILES` | `10` / `5` | The server's log in `/data/logs/server.log`: its size before it is rotated, and how many files are kept. `docker logs` keeps at most 3 × 10 MB |
| `CCAAS_MAX_QUEUED_TASKS` | `100` | Requests to `POST /tasks` that may wait for a free place |
| `CCAAS_APPS_DIR` | `/apps` in the image | A folder of application files, registered when the server starts. See [Deploying it beside an application](#deploying-it-beside-an-application) |
| `CCAAS_APP_KEY_<NAME>` | unset | The key of the application `<name>` from that folder (32+ characters) |
| `CCAAS_TRUSTED_PROXIES` | none | Addresses or ranges of proxies in front of the server (Caddy), separated by commas. Only from these is `X-Forwarded-For` believed when an application's domain is checked |
| `CCAAS_SANDBOX` | `on` | `off` runs applications without the sandbox, which is allowed only in test mode. See [The sandbox](#the-sandbox) |
| `CCAAS_APPARMOR` | `ccaas-sandbox` | The AppArmor profile of the container. `unconfined` only where the machine has no AppArmor and Docker complains |
| `CCAAS_TEST_MODE` | `1` here, `0` in `deploy/` | `1`: applications may run on a Claude subscription login, and the console shows "Test mode". `0`: application requests are refused with `api_key_required` until `ANTHROPIC_API_KEY` is set. The owner's own sessions work either way |
| `CCAAS_STOP_GRACE_SEC` | `100` | On stop or restart, new runs are refused with `server_stopping` and running ones get this long to finish. Keep it below the compose `stop_grace_period` (120 s) |
| `CCAAS_BACKUP_HOUR` | `3` | Hour of the day (server time) for the automatic backup |
| `CCAAS_BACKUP_KEEP` | `7` | Automatic backups kept. `0` turns them off; `./ccaas backup` still works |
| `CCAAS_BACKUP_DIR` | `/backups` in the image | Where backups are written |
| `CCAAS_TURN_TIMEOUT_SEC` | `1800` | A turn is stopped after this long |
| `CCAAS_MAX_UPLOAD_MB` | `200` | Largest file that can be uploaded |
| `CCAAS_MEMORY` / `CCAAS_CPUS` | `4g` / `2` | Container limits |
| `CCAAS_LOGIN_EMAIL` | unset | Turns on email-link login for this one address |
| `CCAAS_SMTP_URL` | unset | Mail server for login mails, e.g. `smtps://user:password@smtp.example.com`. Unset: mails are written to `/data/outbox` |
| `CCAAS_MAIL_FROM` | `CCaaS <ccaas@localhost>` | Sender of login mails |
| `CCAAS_PUBLIC_URL` | `http://localhost:8787` | The address people open; used in login links |
| `CCAAS_SITE` | `localhost` | Host name Caddy serves with `./ccaas https` |
| `CCAAS_HTTPS_PORT` / `CCAAS_HTTP_PORT` | `443` / `80` | Host ports of Caddy |
| `CCAAS_HTTPS_BIND` | `127.0.0.1` | Host address Caddy listens on; `0.0.0.0` on a server |
| `CCAAS_SECURE_COOKIE` | unset | `1` marks the login cookie HTTPS-only. Behind Caddy this happens by itself |
| `CLAUDE_CODE_VERSION` | `latest` | Claude Code version baked into the image |

## HTTPS and email login

Both are off until you turn them on, and each works without the other.

**HTTPS.** `./ccaas https` starts Caddy in front of CCaaS. With no settings it serves
`https://localhost` with a certificate Caddy makes itself, so the browser warns once.
On a server, set these in `.env` and Caddy gets a real certificate by itself (the
domain must point at the machine, with ports 80 and 443 open):

```
CCAAS_SITE=ccaas.example.com
CCAAS_HTTPS_BIND=0.0.0.0
CCAAS_PUBLIC_URL=https://ccaas.example.com
```

Port 8787 stays bound to this machine only, so from outside everything goes through Caddy.

**Email login.** Set `CCAAS_LOGIN_EMAIL=you@example.com` in `.env`. The login page then
offers "Email me a login link". The link works once, for 15 minutes, and logs the
browser in for 30 days. Only that one address can get a link. The login token keeps working.

- To send real mail, also set `CCAAS_SMTP_URL` (and `CCAAS_MAIL_FROM` if the mail
  server insists on a sender).
- Without it nothing is sent: the mail is written to `/data/outbox` in the container,
  and `./ccaas mail` prints it. That is enough to try it on one machine.
- A program can log in the same way: `POST /api/v1/login/email`, read the mail, then
  `POST /api/v1/login/code` with the code from the link. The answer contains a token for
  `Authorization: Bearer`. See [docs/API.md](docs/API.md).

## Where things are stored

| Volume | Mounted at | Holds |
| --- | --- | --- |
| `ccaas_home` | `/home/node` | Your own sessions: Claude Code settings and conversation history |
| `ccaas_spaces` | `/spaces` | The Claude Code login (`/spaces/login`), and a home and workspace per client token (`/spaces/c…`) |
| `ccaas_data` | `/data` | CCaaS sessions, event logs, the generated login token, the usage ledger, unsent login mails, the application registry and price table, and the database `ccaas.db` |
| `ccaas_backups` | `/backups` | Backups of `/data`, one `.tar.gz` each |
| `ccaas_caddy` | Caddy's `/data` | HTTPS certificates |
| `ccaas_workspace` | `/workspace` | Your own sessions: one working folder each |

`./ccaas down` keeps them. `docker compose down -v` deletes them.

### Backups

Once a day (at 3 by the server's clock) the server writes a backup of `/data` to the
`ccaas_backups` volume and keeps the newest 7. A backup holds credit and its ledger, the
record of runs, the applications, the tokens and your own sessions. It does not hold the
tasks of applications (what their users sent and got back), the working folders, Claude Code's own conversation files or the Claude Code
login; those are in `ccaas_spaces` and `ccaas_home`. The backups are on the same machine,
so copy them elsewhere if the machine itself may be lost.

```bash
./ccaas backup
```

```bash
./ccaas backups
```

```bash
./ccaas restore ccaas-auto-2026-12-14T03-00-00Z.tar.gz
```

A backup made by hand is kept for 30 days at most. After a restore the tasks of
applications are gone: results not read yet are lost, and conversations start anew.

Restore asks first, stops the server, saves the current data as a new manual backup (so a
restore can be undone), puts the chosen one back and starts the server again. The console
shows the backups on the System page, with a button to make one.

**Top-ups after a payment.** `./ccaas topup-key <application>` (or 生成充值 key in the
application's settings in the console) makes a second key for an application. The application's own server uses it to
add credit once a user has paid: `POST /api/v1/quotas` with `{ userToken, credits,
paymentId }`. A payment id counts once, and the key can do nothing but top up and read
balances. `node scripts/topup-test.mjs http://localhost:8787 "$(./ccaas token)"` checks it.

**The database.** Credit balances, the credit ledger and the record of runs are in one
SQLite file, `/data/ccaas.db` (Node's built-in SQLite, no extra service). A balance and
the ledger line that explains it are written in one transaction, so after a crash both
are there or neither is. One container with one server process is what this is made
for; all reading and writing of these records goes through `server/src/db.ts`, which is
the one file to change for another database such as Postgres. A server that still has
the earlier files (`quotas.json`, `credits.jsonl`, `runs.jsonl`) brings them over on its
first start and keeps them as `<name>.imported`.

## The sandbox

Every run of an application runs in a sandbox of its own, built with bubblewrap (as
Anthropic's sandbox runtime is) and a small proxy inside the server:

- each end user of an application (`userToken`) has a Linux user and folders of their
  own, and a run sees only those: not other end users, not your files, not the server's
  data or the Claude login;
- Claude Code starts with the settings CCaaS writes, and nothing a run left behind;
- a run sees only its own processes, and nothing it starts outlives it;
- a run reaches the model, and on the network only what its request lists
  (`"network": { "allow": [...], "publicInternet": false }`). Private addresses only
  by their exact name; this machine and cloud metadata never. Each refusal is recorded
  as `network_blocked`, in the task's events and in the log.

The details are in [API.md, The sandbox](docs/API.md#the-sandbox). It needs three
settings on the container, which `compose.yaml` has, and an AppArmor profile in the
machine that runs Docker, which `./ccaas up` loads when it is missing (Colima's machine
on a Mac; on Linux it asks for `sudo`). `./ccaas sandbox-setup` does only that. The
console's System page and the log line `Sandbox:` say whether it is on. A run costs
no extra memory to speak of (two relays of about 2 MB).

Your own sessions and sessions of client tokens are not in the sandbox.

`scripts/sandbox-test.sh <image>` checks it in containers of its own (without Claude),
`scripts/sandbox-real-test.sh <image>` with real Claude Code runs, and
`node scripts/netpolicy-test.mjs` the network rules alone.

## Security notes for v1

- The port is bound to `127.0.0.1`. The token travels in plain HTTP there, so to reach
  CCaaS from another machine use `./ccaas https`, not the plain port.
- Sessions run with `bypassPermissions` unless you pick "Ask first": Claude Code can run
  any command *inside the container* without asking. The container is the boundary. It
  has outbound internet (runs of applications do not: see [The sandbox](#the-sandbox)). "Ask first" is a convenience for watching a session step by
  step, not a second sandbox.
- The server and Claude Code are two Linux users. A turn cannot read or change `/data`
  (the login token, client tokens, session logs, the login-mail outbox), cannot signal
  or inspect the server process, and gets none of the server's settings (`CCAAS_*`) in
  its environment. The container starts as root with five capabilities (CHOWN, SETUID,
  SETGID, SETPCAP, KILL) and nothing else; the entrypoint hands `/data` to the server's
  user and starts the server as that user with three of them (SETUID, SETGID, KILL), which
  it needs to start and stop Claude Code as the other user. Claude Code gets none.
  `node scripts/isolation-test.mjs http://localhost:8787 "$(./ccaas token)" --turns`
  checks this in the running container, with real turns.
- Each client token has a Linux user, a home and a workspace of its own
  (`/spaces/c20001`, ...), closed to everyone else, and the API shows a client only the
  sessions it created. A turn of one client cannot read another client's or your
  working folders, uploads or conversations. You see all sessions, those of applications
  without what was said in them. Clients still share
  your Claude account's usage, the machine's resources, the network and the process
  list (not each other's prompts or environment).
- `docker exec` enters the container as root (with only the capabilities above, so it
  cannot even read the other users' folders). Use `./ccaas shell` and `./ccaas claude`,
  which enter as `node`, and `./ccaas login`, `logout` and `status`, which run where
  the login is kept.
- Upgrading from an earlier version: start with this version's `compose.yaml`
  (`./ccaas up`), which adds the `spaces` volume. The first start hands an old `/data`
  to the server's user and moves the Claude Code login from `/home/node` to
  `/spaces/login`. Sessions and history are kept, and you stay logged in.
- HTML written by a session is rendered with a `Content-Security-Policy: sandbox` header,
  so its scripts run in an origin of their own and cannot use your login. Such a page can
  still load things from the internet, like any web page.
- Client tokens have names and can be revoked, and each is kept to its own sessions and
  space. Within that there are no scopes yet (which tools, which permission mode) and no
  usage limit per client.

### The Claude credential and the gateway

Claude Code is not given your Claude Code login or API key. The server keeps it, and
runs a small gateway on a port inside the container. Each turn's Claude Code is started
with the gateway's address and a key that is good for that turn only; it sends its model
calls there, and the gateway puts the real credential on them on the way out. It passes
model calls only. So a turn can use Claude, but a prompt that tricks it cannot read or
copy your login.

- A Claude Code login (`./ccaas login`) is kept in `/spaces/login`, under a user of its
  own. Its access token lasts some hours; when it is about to end, the server lets
  Claude Code renew it there (`claude mcp list`, which costs no model usage).
- An API key or a `claude setup-token` token in `.env` stays in the server's process.
- **What this costs:** a session can no longer load the connectors of your claude.ai
  account (Notion, Gmail, ...), because they need the login inside the session. Set
  `CCAAS_OWNER_LOGIN=direct` in `.env` and run `./ccaas up` to keep the login in your
  own sessions' home: your sessions then have the connectors again, and a turn of
  yours can read the login again. Client tokens go through the gateway either way.
  Switching moves the login between the two places; you stay logged in.
- `./ccaas claude` (an interactive Claude Code in the container) asks the server for a
  gateway key that lasts 12 hours.
- With Bedrock, Vertex or Foundry credentials (`CLAUDE_CODE_USE_BEDROCK` and the like)
  the gateway is not used, and Claude Code holds those credentials as before.
- **Subscriptions and other people.** Anthropic's terms let you use your subscription
  login for your own Claude Code, also on a server you run. They do not allow routing
  other people's requests through it. Before you give client tokens to other people's
  agents, switch to an API key: set `ANTHROPIC_API_KEY` in `.env`. Nothing else changes.
- `node scripts/console-test.mjs` checks the console in a real browser (Chrome). It starts
  a server of its own on a free port with an empty data folder in the temporary folder,
  fills it with sample data, walks every page, and removes the folder: it never touches
  a running CCaaS.
- `scripts/gateway-suite.sh <image>` checks what the gateway sends out, against a stand-in
  for the API; `node scripts/isolation-test.mjs ... --turns` checks with real turns that
  neither your own nor a client's turn can read the credential or another's files.

## Running a server

Three ways to the server, by how much they can do:

| | For | With |
| --- | --- | --- |
| **Look and adjust** | state, costs, daily caps, backups | `./ccaas remote`, an admin token |
| **Release** | programs, prompts, prices, models, network rules | a signed tag; the server fetches it itself |
| **On the server** (SSH) | first setup, logging Claude in, keys, restoring a backup, repairs | your SSH key |

### Looking after it from your machine

On the server, make a token (`./ccaas add-admin-token my-laptop`, or `POST /admin-tokens`
where there is only the compose file). On your machine:

```bash
./ccaas remote login https://ccaas.example.com
```

It asks for the token and keeps it in the macOS keychain (elsewhere in a file only you can
read). Then `./ccaas remote status`, `apps`, `costs`, `refusals`, `daily-cap <application>
<dollars>`, `backup`, `backups`, `log`. The token reaches no user data and cannot change an
application. It ends after 90 days: make a new one, log in again, and revoke the old one.
If it leaks, revoke it at once with `./ccaas revoke-admin-token <id>`.

### Releasing CCaaS

The server needs [the updater](deploy/updater/README.md) once.

1. Raise the version in `package.json`, `package-lock.json` and `VERSION` in
   `server/src/main.ts`, and say what changed in `docs/API.md` under Changes.
2. Open a pull request and merge it when its checks pass.
3. On the newest `main`:

   ```bash
   scripts/release.sh
   ```

It signs and pushes the tag. GitHub runs the tests again and publishes the image; the
server pulls it, makes a backup, waits for running requests, switches, checks, and goes
back by itself if a check fails. The script waits and says how it ended. The chat demo
follows with the same version.

An application is released from its own repository the same way, with its own tags. Its
prompts and prices are in its application file, so they arrive together with its code. If
it uses a model that is new to CCaaS, set the model's price first (`PUT /prices/:model`,
with the owner's token on the server).

### When something is wrong

| What you see | Do |
| --- | --- |
| `went_back` or `refused` in `/updates.json` | the old version runs. `journalctl -u ccaas-updater` on the server says why. Fix it and release a higher version |
| `needs_person` | neither version runs. The log names the backup; look before putting data back |
| a release is fine but wrong | release the old code under a higher version, or `ccaas-updater rollback <app>` on the server |
| `waiting` for long | its step says for what: running requests, an image not published yet, a full disk |
| every request fails, `loggedIn` is false in `./ccaas remote status` | the Claude login ended: log in again on the server |
| `daily_cap_reached` | `./ccaas remote costs`, then raise the cap with `./ccaas remote daily-cap` |

To put a CCaaS backup back, see [Backups](#backups). It replaces everything since then.

## Development

```bash
npm install
```

```bash
npm run dev
```

`npm run dev` runs the server directly on this machine (port 8787) with the local
`claude` command, storing data in `./.dev`. Outside the container it listens on 127.0.0.1 only and
uses the `acceptEdits` permission mode, because there is no sandbox around it. The server is in `server/src`, the web
client is in two parts: the console in `console/` (`src/console.ts` is the frame,
`src/pages/` has one file per page, `src/data.ts` makes tasks and exceptions of the record of calls,
`src/api.ts` has the shapes of what the API answers), and the example application,
the chat demo, in `applications/chat/`, which runs as a server of its own (and in a container of its own with
`docker compose -f applications/chat/compose.yaml up -d`).

## Roadmap

Later (old drafts in `docs/next-stage-drafts`): per-agent identities and keys, task dispatch with dependencies, git-backed
shared context, message envelopes and encryption, multiple users.
