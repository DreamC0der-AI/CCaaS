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

Open <http://localhost:8787>, paste the token, and start a session.

### Using an API key instead of the interactive login

Create a file named `.env` next to `compose.yaml` containing `ANTHROPIC_API_KEY=...`
and run `./ccaas up` again. A token from `claude setup-token` works the same way as
`CLAUDE_CODE_OAUTH_TOKEN=...`.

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

- **Web client** at `/`: session list, streaming replies, cost and timing per turn, a
  Stop button, and a "Raw" switch that shows every event exactly as Claude Code emitted it.
- **Tool calls, folded**: what Claude does between two pieces of text is one line
  ("4 actions · Read, Write ×2"). Click it for one row per step, and a row for that
  step's input and output (diffs for edits). It is open while Claude works and folds after.
- **Model and permission mode per session**, next to the Attach button. A change applies
  from the next message. "Bypass permissions" lets Claude Code run tools without asking;
  "Ask first" shows Allow, Always allow and Deny buttons on each tool call that needs permission.
- **Edit and retry**: under your last message, Edit changes it and Retry asks for a new
  reply. Either one takes that message and Claude's reply out of the conversation and
  continues from just before it. Files Claude changed in the meantime stay as they are.
- **Session settings** (the Settings button): instructions that are added to Claude's
  system prompt, the working folder (a folder inside `/workspace`; give two sessions the
  same one to let them share files), cloning a git repository into the session, and
  which of the Claude account's connectors the session may use.
- **Side by side**: up to four sessions next to each other, each one fully usable. Made
  for watching agents that work together.
- **Usage by day**: turns, tokens and cost per day and model, from the account menu.
- **Light and dark**, following the system or set in the account menu, and a layout for phones.
- **Attachments**: attach files to a message with the + button in the message box, by
  dropping them on the page, or by pasting. They land in the session's `uploads/` folder
  and Claude Code is told where they are.
- **Artifacts**: whatever a turn makes is shown under it, pictures inline and everything
  else as a card (page, document, data, code). A card opens the artifact in place of the
  chat, with a back arrow. HTML is rendered in a sandboxed frame, Markdown is formatted,
  and both have a Source switch. "Artifacts" in the list on the left shows everything
  Claude made in the open session, and under "All files" its whole working folder with
  download and delete.
- **Account and settings**: the button at the bottom left opens a menu with the session's
  settings, raw events, usage by day, the theme and Log out.
- **Layout**: the page follows the Claude-style thread of
  [assistant-ui](https://github.com/assistant-ui/assistant-ui): one centred column, a
  rounded message box, quiet one-line steps for tool calls. It is imitated in plain
  TypeScript and CSS; assistant-ui itself (React) is not a dependency.
- **HTTP API** under `/api/v1`: create sessions, send prompts, stream events (SSE),
  resume. The web client uses only this API, and other clients (another front end, a
  CLI, an agent) can use all of it: each gets a token of its own (`./ccaas add-token
  <name>`, or "API tokens" in the account menu), and a front end on another origin is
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
  and process limits. Only three volumes are writable. Inside, the server and Claude
  Code are two unprivileged users: the server (`ccaas`) keeps `/data` to itself, and
  Claude Code (`node`) has `/home/node` and `/workspace`, no Linux capabilities, and
  cannot read `/data`. See [Security notes](#security-notes-for-v1).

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
| `./ccaas build-multiarch [image:tag]` | Build for linux/amd64 and linux/arm64, pushing if a tag is given |

## Settings

All optional. Put them in a `.env` file next to `compose.yaml`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | unset | API key for Claude Code, instead of `./ccaas login` |
| `CLAUDE_CODE_OAUTH_TOKEN` | unset | Subscription token from `claude setup-token` |
| `CCAAS_TOKEN` | generated | Login token for the web client and API (16+ characters) |
| `CCAAS_CORS_ORIGINS` | unset | Origins of other web front ends that may call the API from a browser, comma-separated (`https://app.example.com,http://localhost:3000`), or `*`. They authenticate with a token in `Authorization`, not the cookie |
| `CCAAS_PORT` | `8787` | Port on the host |
| `CCAAS_BIND` | `127.0.0.1` | Host address to listen on |
| `CCAAS_MODEL` | Claude Code's default | Model for new sessions |
| `CCAAS_PERMISSION_MODE` | `bypassPermissions` | Mode for new sessions. `default` asks before tool calls. Also `acceptEdits`, `dontAsk`, `plan` |
| `CCAAS_MAX_CONCURRENT_TURNS` | `4` | Turns that may run at once |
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
| `ccaas_home` | `/home/node` | Claude Code login, settings, conversation history |
| `ccaas_data` | `/data` | CCaaS sessions, event logs, the generated login token, the usage ledger, unsent login mails |
| `ccaas_caddy` | Caddy's `/data` | HTTPS certificates |
| `ccaas_workspace` | `/workspace` | One working folder per session |

`./ccaas down` keeps them. `docker compose down -v` deletes them.

## Security notes for v1

- The port is bound to `127.0.0.1`. The token travels in plain HTTP there, so to reach
  CCaaS from another machine use `./ccaas https`, not the plain port.
- Sessions run with `bypassPermissions` unless you pick "Ask first": Claude Code can run
  any command *inside the container* without asking. The container is the boundary. It
  has outbound internet. "Ask first" is a convenience for watching a session step by
  step, not a second sandbox.
- The server and Claude Code are two Linux users. A turn cannot read or change `/data`
  (the login token, client tokens, session logs, the login-mail outbox), cannot signal
  or inspect the server process, and gets none of the server's settings (`CCAAS_*`) in
  its environment. The container starts as root with five capabilities (CHOWN, SETUID,
  SETGID, SETPCAP, KILL) and nothing else; the entrypoint hands `/data` to the server's
  user and starts the server as that user with three of them (SETUID, SETGID, KILL), which
  it needs to start and stop Claude Code as the other user. Claude Code gets none.
  `node scripts/isolation-test.mjs http://localhost:8787 "$(./ccaas token)" --turns`
  checks this in the running container, with one real turn.
- All turns share one user. A turn can read and change every session's working folder,
  Claude Code's conversation history, and the Claude Code login in `/home/node`. A
  client token can therefore see other clients' work, though not the server's data.
- `docker exec` enters the container as root (with only the capabilities above). Use
  `./ccaas shell`, `./ccaas claude` and `./ccaas login`, which enter as `node`; a plain
  `docker exec ccaas-ccaas-1 claude auth login` would not find the login.
- Upgrading from a version with one user: start with this version's `compose.yaml`
  (`./ccaas up`). The first start hands the existing `/data` to the server's user;
  sessions, history and the Claude Code login are kept.
- HTML written by a session is rendered with a `Content-Security-Policy: sandbox` header,
  so its scripts run in an origin of their own and cannot use your login. Such a page can
  still load things from the internet, like any web page.
- Client tokens have names and can be revoked, but no scopes: each reaches every session.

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
client in `web/`.

## Roadmap

Later (old drafts in `docs/next-stage-drafts`): per-agent identities and keys, task dispatch with dependencies, git-backed
shared context, message envelopes and encryption, multiple users.
