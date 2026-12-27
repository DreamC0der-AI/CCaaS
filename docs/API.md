# CCaaS HTTP API (v1)

This is the contract between the CCaaS server and its clients. The console that ships
with CCaaS uses exactly this API and nothing else, so anything the page does, another
client (a second front end, a CLI, another agent) can do too.

Contents: [Basics](#basics) · [Authentication](#authentication) · [Client tokens](#client-tokens) · [Applications](#applications) · [Quotas](#quotas) · [Dispatch](#dispatch-backends-limits-cost-and-the-record-of-runs) ·
[Other origins (CORS)](#other-origins-cors) · [Status](#status) ·
[Sessions](#sessions) · [Turns](#turns) · [Tasks by track-id](#tasks-by-track-id) · [Events](#events) · [Event stream (SSE)](#event-stream-sse) ·
[Tool approvals](#tool-approvals) · [Files](#files) · [Git](#git) · [Usage](#usage) ·
[Client flows](#client-flows) · [Limits](#limits) · [Known rough edges](#known-rough-edges)

## Basics

- **Base URL**: `http://localhost:8787/api/v1` (or your HTTPS address with `/api/v1`).
  Every path below is relative to it. Everything outside `/api` is the web page's static
  files.
- **Version**: `v1` is part of the path. A change that would break a client of `v1`
  goes into a new version next to it; additions (new fields, new routes, new event
  types, new error codes) arrive within `v1`, so ignore what you do not know.
  `GET /health` and `GET /status` name the version in `apiVersion`. The same routes
  without the version (`/api/status`) are an alias of `v1`, kept for clients written
  before the version existed; new clients should not use it.
- **How it works**: a *session* is one Claude Code conversation with a working folder.
  Each prompt you send starts a *turn*: the server runs one headless Claude Code process,
  appends everything it emits to the session's *event log*, and pushes the same events to
  anyone listening on the session's event stream. The log is the source of truth; a
  client rebuilds the conversation from it.
- **Request bodies**: every call documented with a body needs
  `Content-Type: application/json` and a JSON object, at most 1 MB. Without the header
  the answer is `415`, even when the body is `{}`. The exception is a file upload
  (`PUT …/files/…`), whose body is the raw file. Calls documented without a body
  (`/logout`, `/interrupt`, `DELETE`) need neither.
- **Responses** are JSON, except file contents and the event stream.
- **Errors** are `{ "error": "<message for a person>", "code": "<code for a program>" }`.
  Branch on the status and `code`; the wording of `error` can change, a `code` does not.

| Status | Meaning |
| --- | --- |
| `400` | A field is missing or malformed |
| `401` | No valid token (`login required`), or a wrong token or code at login |
| `403` | The token may not do this (a client token managing tokens), or a preflight from an origin that is not allowed |
| `404` | No such route, session, file, permission request, or token |
| `409` | Not possible in the current state, e.g. the session is already running a turn |
| `413` | Body over 1 MB, or upload over the upload limit |
| `415` | A JSON body was expected and `Content-Type: application/json` is missing |
| `429` | Too many turns running, too many tasks waiting, or too many wrong login tokens |
| `402` | An end user of an application has too little credit for the request |
| `503` | The server cannot take the request now: no API key outside test mode, no sandbox, or the server is restarting |
| `502` | `git clone` failed, or a turn that was waited for failed |
| `504` | A turn that was waited for ran into the turn timeout |
| `500` | `{ "error": "internal error", "code": "internal" }`; details are in the server log |

Every error has a `code`. Where nothing more specific applies it is the general one
for its status:

| Status | General `code` | More specific codes |
| --- | --- | --- |
| `400` | `invalid_request` | `invalid_cursor`, `attachment_not_found`, `invalid_input`, `invalid_track_id`, `invalid_user_token`, `model_fixed`, `set_by_registry`, `application_required` |
| `401` | `unauthorized` | `wrong_token` (`POST /login`), `wrong_code` (`POST /login/code`) |
| `402` | | `quota_exceeded` (the end user has too little credit) |
| `429` | | `daily_cap_reached` (the application's runs have cost its daily cap today; see `PUT /applications/:name/daily-cap`) |
| `403` | `forbidden` | `owner_required`, `origin_not_allowed`, `application_not_registered`, `application_disabled`, `domain_not_allowed`, `request_not_allowed`, `tasks_only`, `topup_only` |
| `404` | `not_found` | `session_not_found`, `file_not_found`, `permission_not_found`, `token_not_found` |
| `409` | `conflict` | `session_busy` (a turn is running), `track_id_taken` (the track-id belongs to another end user), `over_limit`, `nothing_to_retry`, `folder_fixed` (`cwd` after the first prompt), `folder_exists` (clone target), `name_taken`, `too_many_tokens`, `turn_interrupted` |
| `410` | `gone` | `session_deleted` (also a task deleted while its request ran) |
| `413` | `too_large` | `file_too_large` |
| `415` | `unsupported_media_type` | |
| `429` | `rate_limited` | `server_busy` (too many turns on the server), `queue_full` (too many tasks waiting), `too_many_attempts` (wrong login tokens) |
| `503` | `unavailable` | `api_key_required` (CCaaS runs on a Claude subscription login and test mode is off, see [Tasks](#tasks-by-track-id)), `sandbox_unavailable` (runs of applications need the sandbox, and it cannot start), `server_stopping` (the server is restarting; try again in a minute), `server_restarted`, `not_started`, `no_free_space` (every end-user space is taken) |
| `501` | | `no_backend` (no backend serves the request's model) |
| `502` | `upstream_failed` | `turn_failed`, `git_clone_failed` |
| `504` | `timeout` | `turn_timed_out` |
| `500` | `internal` | |

## Authentication

Every call except `GET /health` and the `/login…` and `/logout` calls needs a token,
sent either way:

- `Authorization: Bearer <token>`, for programs.
- the `ccaas_token` cookie, which the login calls set, for the web page that this
  server serves. It is `HttpOnly`, `SameSite=Strict`, valid 30 days, and `Secure` when
  the request came over HTTPS. The cookie is only taken from requests of the server's
  own page: a request whose `Origin` header names another origin must use
  `Authorization` (see [Other origins](#other-origins-cors)).

If both are present the `Authorization` header wins. Three kinds of token are accepted:

- the **login token**: one long-lived secret, printed by `./ccaas token` (or set with
  `CCAAS_TOKEN`). It does not expire. It is the owner's.
- an **issued token**: returned by `POST /login/code` after an email-link login. Valid
  30 days; `POST /logout` ends it. Also the owner's.
- a **client token**: one per named client, made and revoked by the owner. See
  [Client tokens](#client-tokens).

Every token reaches every session and file; there are no scopes. What separates them
is identity (what a client does is recorded under its name), revocation (one client's
token can be ended alone), and that only the owner can manage tokens.

| Call | Body | Result |
| --- | --- | --- |
| `GET /health` | | `{ ok: true, version, apiVersion, emailLogin }`. No token needed. `emailLogin` says whether email-link login is switched on |
| `GET /whoami` | | `{ client: { kind, id, name } }`: whose token this is. `kind` is `"owner"` (then `id` and `name` are `"owner"`) or `"client"` (the token's `id` and `name`) |
| `POST /login` | `{ token }` | `{ ok: true }` and the cookie. Any of the three kinds of token is accepted. `401` if wrong. After 10 wrong tokens in a minute from one address, further wrong ones are answered after a second with `429`. A correct token is always accepted. A program that sends `Authorization: Bearer` never needs this call |
| `POST /login/email` | `{ email }` | Always `{ ok: true }`. If email-link login is on and the address is the owner's (`CCAAS_LOGIN_EMAIL`), a login link is mailed. At most 5 links per 15 minutes |
| `POST /login/code` | `{ code }` | The code is the part after `#login=` in the mailed link. `{ ok: true, token, expiresAt }` and the cookie. `401` if wrong, used already, or older than 15 minutes. Codes are kept in memory, so a server restart cancels unused ones |
| `POST /logout` | | `{ ok: true }`, clears the cookie, and ends the token if it was an issued one. The login token is not affected |

## Client tokens

Give each client of the API (another front end, a CLI, an agent) a token of its own,
so that clients can be told apart and one can be shut out without touching the rest.
Only the owner (the login token or an email-link login) can call these; a client
token gets `403 owner_required`. What a client token reaches is described
[below](#what-a-client-token-reaches).

| Call | Body | Result |
| --- | --- | --- |
| `GET /tokens` | | `{ tokens: [{ id, name, createdAt, lastUsedAt? }] }`. Never the secrets |
| `POST /tokens` | `{ name }` | `201 { token: { id, name, createdAt }, secret }`. `secret` is the token to send as `Authorization: Bearer`; it is shown this once and only its hash is stored. `name`: up to 60 characters, unique (`409 name_taken`). At most 200 tokens |
| `DELETE /tokens/:id` | | `{ ok: true }`. The token stops working at once. `404 token_not_found` if there is none |
| `POST /gateway/keys` | | Owner only. `201 { env: { ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, NO_PROXY, no_proxy }, expiresAt }`: what a Claude Code started by hand in the container needs to reach Claude through the gateway (`./ccaas claude` uses it). The key lasts 12 hours or until the server restarts. `409 gateway_not_used` when the owner's Claude Code holds its own login |

The same from the machine that runs CCaaS: `./ccaas add-token <name>`, `./ccaas tokens`,
`./ccaas revoke-token <id>`; and in the web page under Account & settings, "API tokens".

What is recorded under a client's identity, as `{ id, name }` with `id` `"owner"` or
the token's id and `name` as it was at that time:

- `createdBy` on a session it created;
- `by` on a `prompt` event it sent;
- `by` on a `permission_response` event for an approval it answered.

`lastUsedAt` is the time of the token's last call, written to disk at most once a
minute. Requests are not signed.

### Admin tokens

For looking after CCaaS from another machine (`./ccaas remote`), so that the owner's login
token never has to leave the server. The owner makes them:

| Call | Body | Result |
| --- | --- | --- |
| `GET /admin-tokens` | | `{ tokens: [{ id, name, createdAt, expiresAt, lastUsedAt? }] }` |
| `POST /admin-tokens` | `{ name, days? }` | `201 { token, secret }`. The secret is shown this once. `days`: 1 to 366, 90 unless given |
| `DELETE /admin-tokens/:id` | | `{ ok: true }`. It stops working at once |
| `GET /admin-log` | | `{ entries: [{ ts, by, name, action, status, from?, detail? }] }`, newest first, `?limit=` up to 1000. Every call with an admin token, also a refused one |

An admin token may call these and nothing else (`403 admin_only`): `GET /whoami`, `/status`,
`/applications`, `/prices`, `/runs/summary`, `/runs/totals`, `/refusals`, `/backups`,
`/admin-log`; `PUT /applications/:name/daily-cap` with a number (it cannot take a cap away);
`POST /backups`, one every ten minutes. Its answers are shorter than the owner's: no
prompts, keys, user tokens, track-ids or balances. It cannot change an application: who can
change a prompt or a network rule could send what users write to a place of their own.

### What a client token reaches

**Its own sessions, and nothing else.** A client token lists, reads, changes, prompts
and deletes only the sessions it created. Any other session, the owner's or another
client's, is answered `404 session_not_found`, as if it did not exist. `GET /sessions`,
`GET /permissions` and `GET /usage` show a client its own sessions, approvals and turns.
The owner sees and reaches everything of a client that is not an application, and can
prompt its session; that turn still runs in the client's space. Of an application's tasks
the owner sees only that they exist: see
[What the owner sees of an application's tasks](#what-the-owner-sees-of-an-applications-tasks). A session carries `space`: the id of the client token
it belongs to, absent for the owner's.

**A space of its own on the machine.** In the Docker image each client token has an
operating-system user of its own (`c20001`, `c20002`, ...), with a home folder (Claude
Code's settings and conversation history) and a workspace under
`/spaces/<user>/`, closed to every other user. A client's sessions run as that user.
So a turn of one client cannot read or change another client's working folders,
uploads or conversations, nor the owner's (`/workspace`, `/home/node`). Working
folders (`cwd`) count from the client's own workspace, which `GET /status` names as
`workspaceRoot`. The user is given to one token only and is not reused after the token
is revoked; the revoked client's sessions stay, visible to the owner, until deleted.

**Not the Claude credential.** Claude Code is not given the Claude Code login or API
key. The server keeps it, and Claude Code sends its model calls through a gateway
inside the server, with a key that is good for that one turn; the gateway puts the
credential on the call on its way out, and passes model calls only
(`/v1/messages`, `/v1/messages/count_tokens`). A turn can use Claude, but cannot read
or copy the login. By default this holds for the owner's turns too. With
`CCAAS_OWNER_LOGIN=direct` the owner's own sessions keep the login in their home (and
with it the connectors of the owner's claude.ai account); client turns never do.
`GET /status` reports which as `isolation.credential`.

**Not the server's data, and it cannot become the owner.** The server's data folder
(the login token, the token list, the session logs, login mails) belongs to the
server's user alone, so a turn, whoever started it, cannot read or change it, and the
server hands a turn none of its own settings. Everything the server does inside a
workspace (files, folders, git) it does as that space's user, so a link planted in a
working folder leads nowhere its client could not go itself. The `403 owner_required`
on the token routes is therefore a real limit, and revoking a token ends that client's
access.

`node scripts/isolation-test.mjs` checks all of this against a running container, with
real turns, and `scripts/gateway-suite.sh <image>` checks what the gateway sends out.
`GET /status` reports it as `isolation`; `separateUser` and `clientSpaces` are `false`
and `credential` is `"none"` when the server runs outside the image (`npm run dev`) or
the container was not started the way `compose.yaml` starts it. Then all clients share
one user, a turn can read the login token, and a client token is as powerful as the
owner, apart from which sessions the API shows it.

What clients still share: the Claude account behind the server (its usage and rate
limits; there are no limits per client yet), the machine's CPU, memory and `/tmp`
(a client's files there are readable by its own user only), the network, and the list
of running processes: one client can see that another's Claude Code is running, with
its model and session id, but not its prompts or environment. A turn of a client token has outbound
internet. There are no scopes within a token (which tools, which permission mode).

If the Claude account is a subscription (a Claude Code login), mind Anthropic's terms
before giving tokens to other people: a subscription login is for its owner's own use
of Claude Code. For clients that act for others, use an API key (`ANTHROPIC_API_KEY`),
which the gateway handles the same way.

## Applications

The application registry: the programs that may send [tasks](#tasks-by-track-id), and
what each may ask for. A task call that is not registered is refused before anything
runs. Only the owner can call these (`403 owner_required` otherwise).

```jsonc
// Application
{
  "name": "chat-demo",                    // 1 to 40 small letters, digits or . _ - ; cannot be changed
  "title": "Chat demo",   // optional
  "domain": ["172.16.0.0/12"],       // where calls may come from; see below
  "origins": ["app.example.com"],    // optional: browser pages that may call the API themselves
  "requests": {                      // the requests it may make, by name
    "chat": {
      "credit": 5,                   // required: the price of one call in the application's credit ($chat-demo), a whole number from 0
      "model": "claude-haiku-5-5",   // required: the model the request always runs on
      "systemPrompt": "…",           // optional: how the request is treated and its reply shaped
      "tools": ["Read", "Write"],    // optional: the tools the agent may use
      "subAgents": false,            // optional
      "effort": "low",               // optional: how hard the model thinks (low, medium, high, xhigh, max)
      "limits": { "modelCalls": 15, "costUsd": 0.12, "minutes": 5 },  // optional
      "input": { "type": "object", "required": ["message"], "properties": { "message": { "type": "string" } } },
                                     // optional: the format of the call's input; see "The format of a request"
      "text": false                  // optional, with "input": the call may not carry free text
    }
  },
  "enabled": true,                   // false switches the application off without removing it
  "models": ["claude-haiku-5-5"],    // set by the server: the models of its requests, each once
  "creditUsd": 0.1,                  // set with PUT /applications/:name/credit-rate: what one credit is worth in dollars
  "dailyUsd": 50,                    // set with PUT /applications/:name/daily-cap: the most its runs may cost in a day
  "tokenId": "tok_…", "createdAt": "…", "updatedAt": "…",  // set by the server
  "source": "file"                   // set by the server, only for an application that comes from a file; see below
}
```

Each application counts in a credit of its own, written `$` and its name (`$chat-demo`,
`$myapp`): the quota manager keeps one application's credit apart from another's, and
the console never adds them up. `credit` is what the [quota manager](#quotas) charges for
one call, in that credit.

A request runs on one model, always: a call cannot choose another. A request that should
run on another model is another request, for example `chat` and `chat-opus-5-5`, each with
its own price. So each request has one cost. A definition may still list `models`, as
before; a request that names no model then gets the first, and a request's model must be
one of them. Definitions saved before this get their first model on each request that
named none.

**Models.** `model` is a Claude model id. The price table (`GET /prices`) knows
`claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5`; the
owner can add others. The registry takes any id that is written like one, so a misspelt
model is found only when its first call fails (`failed`, not charged).
`check-apps` and the server's start log warn about a request whose model no backend
serves, or that has no price (its runs cannot be costed, and with `limits.costUsd` they
are stopped at the first model call). A request cannot set Claude's thinking, effort or
the longest reply: Claude Code's own defaults for the model apply.

**Sizes.** `systemPrompt` is up to 20,000 characters, an `input` format up to 20,000
characters, and the `input` of one call up to 500,000 characters as JSON
(`413` past that). An application's key cannot upload files (`403 tasks_only`), so
fixed reference material goes into `systemPrompt`, or into the `input` of each call when
it is larger. The model reads it on every call, so it counts toward the cost of every run.

What one credit is worth in dollars is the owner's setting, not part of the definition,
so it can be set also for an application from a file. The console does not use it. `tools`, `subAgents`
and `limits` say what a run of the request may do; the
[dispatch manager](#dispatch-backends-limits-cost-and-the-record-of-runs) enforces them.

| Call | Body | Result |
| --- | --- | --- |
| `GET /applications` | | Each with `spentTodayUsd`: what its runs cost since midnight in the server's time zone, which the daily cap is held against. `{ applications: [Application], files: { folder, problems: [{ file, application?, message }] } }`. `files` is about [applications from files](#applications-from-files) |
| `POST /applications` | `{ name, title?, domain, requests, enabled? }` | `201 { application, key }`. `key` is the application's key, to send as `Authorization: Bearer`; it is shown this once. `400 invalid_application` says what is wrong with the definition; `409 name_taken`. At most 100 applications |
| `GET /applications/:name` | | `{ application }`, or `404 application_not_found` |
| `PUT /applications/:name/credit-rate` | `{ creditUsd }` | Owner only. `{ application }`. What one credit of the application is worth in dollars, above 0; `null` clears it. Works also for an application from a file, and is kept across restarts |
| `PUT /applications/:name/daily-cap` | `{ dailyUsd }` | Owner only. `{ application }`. The most the application's runs may cost in one day, in dollars at API prices (the simulated cost the record of runs shows), above 0; `null` clears it. Once today's runs cost that much, `POST /tasks` answers `429 daily_cap_reached` with `dailyUsd`, `spentUsd` and `resetsAt`, and nothing is charged, until midnight in the server's time zone (`TZ`). A run that is going on when the cap is reached finishes. Works also for an application from a file, and is kept across restarts. `./ccaas daily-cap <name> <dollars\|off>` does the same |
| `PUT /applications/:name/balances` | `{ balances }` | Owner only. `{ application }`. `"application"`: the application keeps its users' balances itself, see [An application that keeps the balances itself](#an-application-that-keeps-the-balances-itself). `"ccaas"`: CCaaS does, as at first. `409 requests_running` while a request of it runs or waits. Kept across restarts. `./ccaas balances <name> <application\|ccaas>` does the same |
| `PUT /applications/:name` | `{ title?, domain, origins?, requests, enabled? }` | `{ application }`. Replaces the whole definition; name and key stay. Running tasks are not touched; the next call is checked against the new definition. `409 defined_by_file` for an application that comes from a file |
| `DELETE /applications/:name` | | `{ ok: true, deletedTasks }`. The key stops working at once, and the application's tasks are deleted with it: running requests are stopped, and its sessions, working folders and Claude Code conversations are removed. Its credit, ledger and record of runs stay, for the owner's accounts, until `DELETE /records/:name`. `409 defined_by_file` for an application whose file is there |

The same from the machine that runs CCaaS: `./ccaas apps`, `./ccaas add-app <file.json>`,
`./ccaas set-app <name> <file.json>`, `./ccaas remove-app <name>`.

**The key.** An application's key is a [client token](#client-tokens) named
`app:<name>`; `GET /tokens` shows it with `application`. It cannot be revoked on its
own (`409 application_key`): delete the application. A key does one thing: it sends
tasks and reads what they made. Its other calls that are not a `GET` answer
`403 tasks_only`, so a program cannot open a free session next to its registered
requests. `GET /whoami` answers `{ client, application }`, with the application's name
for a key and `null` otherwise.

**The domain** is a filter on where an application's calls may come from. Each entry
of the list is one of:

- an IP address (`203.0.113.7`) or an address range (`10.0.0.0/8`): the call must
  arrive from it;
- a name (`chat.example.com`, or a container's name, without `http://` and without a
  port): the call must arrive from an address the name points to;
- `"*"`: any place.

An application whose browser pages call the API themselves lists their host names in
`origins`, apart from `domain`: a call whose `Origin` names one is let in, and the browser
may read the answer, as if the origin were in [`CCAAS_CORS_ORIGINS`](#other-origins-cors).
Any program can write any `Origin`, so an application whose server makes the calls leaves
`origins` out: then a stolen key is of no use from another address.

A call from elsewhere answers `403 domain_not_allowed`, and the message names the
address it came from. This holds for every call made with the application's key, the
reading ones included, as does `403 application_disabled` while it is switched off. Three things to know:

- The domain is a filter, not a proof of who calls; the key is the proof, and a call
  needs both.
- Behind Docker's port forwarding the server sees an address of Docker's own network
  for calls from the machine itself (such as `172.19.0.1`), the same for every program
  on it, and it can change when the container is made anew. For local use register
  Docker's range, `172.16.0.0/12`. Locally the domain therefore says "from this
  machine", and the key tells the programs apart.
- Behind a proxy (Caddy) every call arrives from the proxy. Name the proxy in
  `CCAAS_TRUSTED_PROXIES` (addresses or ranges, separated by commas); from those, the
  address in `X-Forwarded-For` is used. From anyone else that header is ignored.

### The format of a request

A request may say what its `input` must look like. A call to `POST /tasks` whose input
does not fit is refused with `400 invalid_input` before a task exists and before any
credit is set aside; the message names the field (`input.message is required`,
`input.tags[1] must be string, and is number`). Without `input` in the definition,
any JSON is taken as before.

There are two places that speak about the format, and they do different work:
`systemPrompt` tells the agent what comes in and how the reply must be shaped;
`input` is checked by CCaaS itself, without a model.

The format is written in a small part of JSON Schema. These words are understood, and a
definition that uses any other word is refused (`400 invalid_application`), so that
nothing looks checked that is not:

| Word | Meaning |
| --- | --- |
| `type` | `string`, `number`, `integer`, `boolean`, `object`, `array`, `null`, or a list of them |
| `enum` | the value must be one of the list |
| `properties` | the fields of an object, each with a format of its own |
| `required` | the fields an object must have |
| `additionalProperties` | `false`: fields that are not in `properties` are refused. Default: let through |
| `items` | the format of every item of a list |
| `minItems`, `maxItems` | how many items a list may have |
| `minLength`, `maxLength` | how many characters a text may have |
| `pattern` | a regular expression the text must fit. All patterns of one call share 100 ms; past that the call is refused |
| `minimum`, `maximum` | the range of a number |
| `description` | a note for people; not checked |

At most 8 levels deep and 20000 characters. With a format, the call must carry `input`.
`"text": false` also refuses free `text` next to it, for a request that should take its
fixed fields and nothing else.

The format of the reply is not checked, on purpose: `systemPrompt` asks for it, and the
application checks what comes back. A run whose reply does not fit is charged like any
run that completed, and sending the request again is charged again. So ask for a simple
format plainly in `systemPrompt`, and give the run room in its `limits` to finish it.

### Applications from files

For a deployed application the registry is filled from files, so that what the
application may ask for lives in the application's own repository
([DEPLOY.md](DEPLOY.md) is the guide). When the server starts it reads every `*.json`
file in the folder `CCAAS_APPS_DIR` (`/apps` in the Docker image; no folder, no files).
Each file holds one application, in the format of `POST /applications` with its `name`.

- **The key** is given by the deployment, not made by the server: the environment
  variable `CCAAS_APP_KEY_<NAME>` (the name in capitals, `_` for every other sign:
  `my-app` reads `CCAAS_APP_KEY_MY_APP`), or else a file `<name>.key` next to the JSON
  file. At least 32 characters; not the owner's login token; not the key of another
  application. Only its hash is kept. A new value at the next start replaces the old.
- A file application has `"source": "file"`. The file is where it is changed:
  `PUT` and `DELETE` answer `409 defined_by_file`, and the console shows it without
  Edit. Credit, runs and costs work as for any application.
- At each start a new file is registered, a changed one replaces the definition (name,
  key id, users' credit and tasks stay), an unchanged one is left alone. A file with
  the name of an application made in the console takes that application over.
- A file that is wrong (not JSON, a setting that does not pass) is not used; what was
  registered from it before stays in force. A file whose key is missing or not accepted
  is not used either, and an application registered from it before is switched off, so
  that taking a key away never leaves the old key working. The start log says so, and
  `GET /applications` lists it under `files.problems`.
- When a file is gone, its application is switched off (`enabled: false`,
  `fileMissing: true`) and keeps its users' credit; it can then be deleted, or comes
  back with the file. Nothing is switched off while any file of the folder is wrong.
- `POST /applications/reload` (owner only) reads the folder again without a restart, by the
  same rules: `{ files: [{ file, application?, ok, message }] }`. Runs go on. Keys from the
  environment are those the server started with.
- `node /opt/ccaas/server.js check-apps [folder]` checks the files of a folder without
  starting anything: one line per file, exit status 1 when one is wrong.

A domain name in `domain` may be the name of a container in the same Docker network
(the compose service name of the application): the call must then arrive from that
container. CCaaS looks the name up through Docker's own name service, like any
container: a compose service name, a container name and a network alias all work, and
a name several containers carry lets in each of them. So where several applications
share one CCaaS network, each must use a name of its own (its application name, not
`app`). When the container is made anew and has a new address, the name is looked up
again.

## Quotas

The quota manager: how much credit each end user of each application has left. Credit
is counted per request, never per token: every registered request has a price
(`credit`), and a call names the end user it is for with `userToken`, any id the
application gives that user. A balance belongs to one pair of application and user
token. A pair that was never topped up has zero.

How a request is charged:

1. When `POST /tasks` accepts the request, its price is set aside. A user with less
   than the price available gets `402 quota_exceeded` and no task is made. Checking and
   setting aside are one step, so requests arriving together cannot spend more than is
   there.
2. When the work was done, the price is spent: the request completed (`completed`), or
   it ran until a limit stopped it, its request's own (`over_limit`) or the server's time
   limit (`timed_out`). The model calls were made, so the user pays.
3. When it fails (`failed`), is stopped with `/interrupt` (`interrupted`), never starts
   (`not_started`) or is cut short because the server stopped (`server_restarted`), the
   price is given back and nothing is charged.
4. When the task is deleted while its request runs (`deleted`), the price is spent: the
   caller could have read the answer as it came.

The table in [Outcomes](#outcomes) says the same for each ending.

```jsonc
// Quota
{ "application": "chat-demo", "userToken": "u-48213",
  "balance": 12,     // credit the user has
  "reserved": 5,     // of it, set aside for requests that are running or waiting
  "available": 7 }   // what a new request can use

// 402 quota_exceeded
{ "error": "not enough credit: chat costs 5, and this user has 2 left", "code": "quota_exceeded",
  "price": 5, "application": "chat-demo", "userToken": "u-48213", "balance": 2, "reserved": 0, "available": 2 }
```

| Call | Body | Result |
| --- | --- | --- |
| `GET /quotas` | | `{ quotas: [Quota] }`: every pair that has a balance. `?application=` and `?userToken=` narrow it |
| `GET /quotas?limit=` | | One page of a long list: `{ quotas: [Quota with updatedAt], total, totals: { balance, reserved, available } }`, where `total` and `totals` count the whole list. `?limit=` (1 to 200), `?offset=`, `?sort=recent` (last change first, the default), `most`, `least` or `token`, `?application=`, `?search=` (any part of a user token, case ignored), `?registered=1` to leave out applications that were deleted |
| `POST /quotas` | `{ application, userToken, credits, note?, paymentId? }` | Owner only. Adds `credits` (a whole number) to the balance; a number below 0 takes credit back. `{ quota }`. `404 application_not_found`, `400 invalid_quota`, `400 invalid_user_token`; `409 not_enough_credit` when more would be taken back than is available |
| `POST /quotas` with a top-up key | `{ userToken, credits, paymentId, note? }` | The application's own server, after it took a payment. Adds `credits` (a whole number above 0) for a user of the key's application. `paymentId` (1 to 200 characters, the payment's id at the payment provider) is required and counts once per application: `{ quota, duplicate: false }` the first time, `{ quota, duplicate: true }` with nothing added when the same payment is sent again for the same user and credits, `409 payment_id_used` when it is sent for anything else. `400 payment_id_required`, `400 invalid_quota`, `403 topup_only` for another application |
| `POST /applications/:name/key` | | Owner only. Gives the application a new key: `201 { application, key }`, the key shown this once. The key it had stops working at once; the application's tasks, conversations and files stay as they are. `409 defined_by_file` for an application from a file, whose key the deployment gives |
| `POST /applications/:name/topup-key` | | Owner only. Makes the application's top-up key: `201 { application, key }`, the key shown this once. Making one again replaces the one before, which stops working |
| `DELETE /applications/:name/topup-key` | | Owner only. Removes it |
| `GET /quotas/ledger` | | `{ entries: [Entry] }`, newest first; each entry has an `id`. `?application=`, `?userToken=`, `?search=` (any part of a user token), `?kind=` (`topup`, `spent`, `returned` or `refused`), `?since=` or `?days=`, `?before=<id>` for the next page, `?registered=1`, `?limit=` (default 100, at most 1000). With `?runs=1` and one application, each `spent` or `returned` entry has `run`: the run it is about |
| `GET /quotas/totals` | | `{ application, userToken, totals }` for `?application=` (required) and optionally `?userToken=`, `?since=` or `?days=`: for each kind of ledger line, `{ lines, credits }` |
| `GET /records` | | Owner only. `{ applications: [{ name, registered }] }`: every application that has a balance, a ledger line or a run, also those that were deleted |
| `DELETE /records/:application` | | Owner only. Removes the credit, ledger lines and runs of an application that was deleted: `{ application, removed: { balances, ledger, runs } }`. `409 application_registered` while it is registered, `404` when it has none. The ledger is otherwise never changed: use this for test applications or ones whose records are not wanted |

**The top-up key.** An application has two keys with two jobs. Its application key sends
tasks and can never add credit, so a task key that leaks cannot make credit. Its top-up
key adds credit and reads its application's balances and ledger, and can do nothing
else (`403 topup_only`): no tasks, no sessions. It is held to the application's domain
and on/off switch like the application key. Only the application's server should hold
it. The flow: the user pays in the application, the payment provider confirms to the
application's server, and that server calls `POST /quotas` with the top-up key and the
payment's id. Because a payment counts once, the server can safely send the call again
when it did not get an answer. The ledger line is a `topup` with `source: "payment"`
and the `paymentId`. Taking credit back (a refund) is the owner's, by hand.

The owner sees and tops up everything. An application's key may read `GET /quotas` and
`GET /quotas/ledger` and gets its own application's only, so a program can show a user
their balance; it cannot top up. The same from the machine that runs CCaaS:
`./ccaas quotas [application]`, `./ccaas topup <application> <user token> <credits>`.

The ledger has one line for everything that changes or tries a balance:

```jsonc
// Entry
{ "ts": "…", "kind": "spent",        // topup | spent | returned | refused
  "application": "chat-demo", "userToken": "u-48213",
  "credits": -5,                      // how the balance changed: above 0 for a top-up, below for spending, 0 otherwise
  "balance": 7,                       // the balance after this line
  "request": "chat", "trackId": "chat-2026-000123",   // on spent, returned and refused
  "price": 5, "outcome": "failed",    // on returned (how the request ended) and refused
  "source": "manual", "note": "…" }   // on topup
```

Things to know:

- CCaaS trusts the application to say which user a request is for. It does not know
  the users, and a user token is not a secret.
- A top-up's `source` is `"manual"` when the owner adds it, and `"payment"` when the
  application's server adds it with its top-up key.
- A request that the caller stops waiting for still runs to its end once it has
  started, and is charged if it completes.
- Balances are kept by application name. They stay when an application is deleted and
  are there again if one of that name is registered later.

## Dispatch: backends, limits, cost and the record of runs

The dispatch manager takes an accepted task request, picks the backend for its model,
runs it inside the limits of its registered request, counts what it used, and keeps a
record of the run.

### Backends

A backend is one way of running an agent on a model. `GET /backends` (owner only)
lists them: `{ backends: [{ name, title, agent }] }`. Today there is one,
`claude-code`, which serves every model whose id starts with `claude-`. A task whose
model no backend serves answers `501 no_backend` before anything is charged; an
application may already list such a model for a backend that comes later.

### What a registered request may do

Set on the request in the [registry](#applications), enforced on every run:

| Setting | What it does |
| --- | --- |
| `tools` | The built-in tools the agent gets, by Claude Code's names (`Read`, `Write`, `Edit`, `Bash`, `WebSearch`, ...). `[]`: none. Left out: all of them |
| `subAgents` | Unless `true`, the tools that start sub-agents (`Task`, `Agent`, `Workflow`) are taken away, whatever `tools` says |
| `effort` | How hard the model thinks before it answers: `low`, `medium`, `high`, `xhigh` or `max` (Claude Code's `--effort`). Less effort answers sooner and uses fewer output tokens; for a request that writes text from material it is given, `low` is often enough. Left out: the model's own default |
| `limits.modelCalls` | How many calls to the model one run may make. Every step of the agent is one call; sub-agents and Claude Code's own small helper calls count too |
| `limits.costUsd` | What one run may cost at list prices. It is checked before every model call, so a run can pass it by the cost of one call |
| `limits.minutes` | How long one run may take |
| `network` | What a run may reach besides the model: `{ "allow": [...], "publicInternet": false }`. Left out: nothing. See [The sandbox](#the-sandbox) |

A limit that is left out is not applied; only the server's turn timeout
(`CCAAS_TURN_TIMEOUT_SEC`, 30 minutes) stops such a run, as `timed_out`. That timeout
holds for every run: a `limits.minutes` above it has no effect. There is no other
default and no other maximum.

A run that reaches a limit is stopped: its outcome is `over_limit`, `POST /tasks`
answers `409 over_limit` with the limit in `error`, and the user is charged the
request's price, because the model calls were made. Set limits with room to spare, so
that a normal run never reaches them.

The limits on model calls and cost are enforced where every model call of the run
passes, in the gateway that also holds the Claude credential. It does not depend on
the agent's cooperation, and a sub-agent's calls pass the same place. This needs the
Docker image; on a development run without the gateway only `tools`, `subAgents`,
`limits.minutes` and Claude Code's own budget stop (`limits.costUsd`) apply.

### The sandbox

In the Docker image every run of an application runs in a sandbox of its own
(bubblewrap, the tool Anthropic's own sandbox runtime is built on):

- **A space per end user.** Each `userToken` of an application has an operating-system
  user and folders of its own (`/spaces/c<uid>/`: home, workspace, temporary files).
  One end user's runs cannot see another's files, the owner's, the server's data, the
  backups or the Claude login. When all of an end user's tasks are deleted, their space
  is emptied and its user is given back, for new end users once the unused ones are
  gone. At most 4999 end users and client tokens have a space at once
  (`503 no_free_space` after that).
- **The settings are CCaaS's.** Claude Code reads only the settings file CCaaS writes
  anew before each run (`--setting-sources user`), and no MCP servers of its own
  (`--strict-mcp-config`). A hook or setting a run leaves in its home is gone at the
  next run.
- **Processes.** A run sees only its own processes, and nothing it starts outlives it.
  It cannot make namespaces of its own. The image's files are read-only.
- **Network.** A run has no network of its own. It reaches the model through the CCaaS
  gateway, and everything else through a proxy of its own (`HTTPS_PROXY` inside the
  run), which lets through only what the request's `network` allows:

  ```jsonc
  "network": {
    "allow": ["api.github.com", "*.example.com", "db.internal:5432", "10.0.0.5:8080"],
    "publicInternet": false
  }
  ```

  - Nothing listed: no network but the model.
  - WebFetch reads a listed site without first asking `api.anthropic.com` whether the
    site may be read (Claude Code's `skipWebFetchPreflight`): that call would be
    refused, and the request's list is what decides.
  - `allow`: host names or addresses, each with an optional `:port`; without one, ports
    80 and 443. `*.example.com` is any name under `example.com`, not `example.com`
    itself. IPv6 in brackets: `[2001:db8::1]:443`. Up to 100.
  - `publicInternet: true` opens every public address on ports 80 and 443, on purpose.
  - A **private address** (another container, an office network: `10/8`, `172.16/12`,
    `192.168/16`, `100.64/10`, `fc00::/7`) is reached only by a name or address listed
    **exactly**: not under a wildcard, not by `publicInternet`.
  - **Never**: loopback, link-local, cloud metadata addresses (`169.254.169.254` and the
    like) and the container's own addresses, whatever is listed. The registry refuses
    such an address in `allow`.
  - A name is looked up once by the proxy, and the address that passed is the one
    connected to.

  A refused connection gets `403` from the proxy, with `X-Proxy-Error: network_blocked`
  and the reason. Each refusal is recorded with the named error `network_blocked`: a
  `blocked` event in the task's events (`{ code, host, port, reason, text }`, once per
  host, port and reason), `blocked` in `turn_end`, in the reply of `POST /tasks` and in
  the run's line of `GET /runs` (`[{ host, port, reason, count }]`, and `?blocked=1`
  lists only such runs), and a line in the server's log. The reasons:

  | `reason` | Meaning |
  | --- | --- |
  | `not_listed` | the request does not list this host |
  | `port_not_allowed` | the host is listed, but not for this port |
  | `private_address` | the host is on a private network and is not listed by its exact name |
  | `local_address` | loopback, link-local, cloud metadata or this machine: never |
  | `unresolved` | the name could not be looked up, so it could not be checked |

  A tool that ignores `HTTPS_PROXY` reaches nothing: there is no other way out.
  Where the container itself reaches the internet through a proxy (`HTTPS_PROXY` on the
  container, see the README), the run's proxy sends it the checked address. A name the
  container cannot look up itself is handed on by name only when the request lists it
  exactly (then that proxy does the lookup, unchecked); `publicInternet` and wildcards
  do not reach such names.

The sandbox needs three settings on the container, which `compose.yaml` has: the
AppArmor profile `ccaas-sandbox` (loaded into the machine once, `./ccaas sandbox-setup`),
the seccomp profile `docker/seccomp-ccaas.json` and `systempaths=unconfined`. Without
them requests of applications are refused with `503 sandbox_unavailable`, and
`GET /status` says why (`sandbox`). Whenever the sandbox can start, every run of an
application is in it, test mode or not. Only when it cannot start does
`CCAAS_TEST_MODE=1` let the requests run without it, for trying an application out;
`GET /status` (`sandbox`) and the start log line `Sandbox:` say which is the case.
The owner's own sessions and sessions of client tokens are not sandboxed.

Cost: no process per run beyond two small relays (`socat`, about 2 MB each); the
proxy is part of the server.

### Cost

Every run gets a cost in dollars as if all of its model calls had been paid at the
provider's list price, also when the run was covered by a subscription login.
`turn_end` events and the replies of `POST /tasks` carry it:

```jsonc
"cost": {
  "modelCalls": 3,               // counted by the gateway; absent on a development run
  "tokens": { "input": 14, "output": 212, "cacheRead": 77830, "cacheWrite5m": 0, "cacheWrite1h": 38915 },
  "simulatedUsd": 0.0087,        // at list prices
  "realUsd": 0,                  // what was really paid: 0 on a subscription login, the same as simulatedUsd on an API key
  "unpriced": ["some-model"],    // only when a model that was called has no line in the price table
  "countedBy": "gateway"         // or "claude-code": taken from Claude Code's own report at the end of the turn
}
```

The **price table** holds, per model, dollars per million tokens. Owner only.

| Call | Body | Result |
| --- | --- | --- |
| `GET /prices` | | `{ prices: [{ model, input, output, cacheRead, cacheWrite5m, cacheWrite1h, source }] }`. `source` is `"default"` (built in) or `"owner"` |
| `PUT /prices/:model` | `{ input, output, cacheRead?, cacheWrite5m?, cacheWrite1h? }` | `{ price }`. Left out, the cache prices follow from `input`: reads 0.1 times, writes 1.25 times (five minutes) and 2 times (one hour). `400 invalid_price` |
| `DELETE /prices/:model` | | `{ ok, price }`: back to the built-in line, or `null` when there is none. `404 price_not_found` |

A model id with a date at its end is priced by the line it starts with. The built-in
lines are Anthropic's list prices at the time of writing; check them against the
provider's price page and correct them with `PUT` when prices change. Past runs keep
the cost they were given.

### The record of runs

One line per request of a task, written when the request has ended and its credit is
settled.

| Call | Result |
| --- | --- |
| `GET /runs` | `{ runs: [Run], total }`, newest first; `total` counts every run the filters select. `?application=`, `?request=`, `?userToken=`, `?outcome=` (`completed`, `over_limit`, `timed_out`, or `other` for every other ending), `?search=` (any part of a user token or a track id), `?blocked=1` (only runs the sandbox refused something, `network_blocked`), `?since=<time>` or `?days=N`, `?limit=` (default 100, at most 1000), `?offset=` for the next page |
| `GET /runs/totals` | `{ totals: [Totals] }`: for each application and model, `runs`, `completed`, `overLimit`, `timedOut`, `charged` (credits), `costUsd` and `tokens` (by kind). With `?by=request` for each request type too, named in `request`. The same filters, and `?registered=1` |
| `GET /runs/summary` | `{ summary: [Summary] }`: cost against credit for each request of each application, one summary per model it ran on. The same filters, `?registered=1` to leave out applications that were deleted, and `?last=N` to count only the newest N runs of each request |

```jsonc
// Run
{ "ts": "…", "application": "chat-demo", "request": "chat", "userToken": "u-48213", "trackId": "chat-2026-000123",
  "sessionId": "8c1f…", "model": "claude-haiku-5-5", "backend": "claude-code",
  "outcome": "completed",          // or failed, interrupted, timed_out, over_limit, deleted, not_started, server_restarted (see Outcomes)
  "overLimit": "…",                // which limit stopped it, on over_limit
  "durationMs": 5210, "credit": 5, "charged": 5, "cost": { … },
  "blocked": [{ "host": "example.org", "port": 443, "reason": "not_listed", "count": 1 }] }   // only when the sandbox refused something

// Summary
{ "application": "chat-demo", "request": "chat", "model": "claude-haiku-5-5",
  "runs": 30, "completed": 28, "overLimit": 1, "other": 1,
  "creditsCharged": 140,
  "cost": { "total": 1.12, "average": 0.04, "median": 0.035, "p90": 0.07, "max": 0.10 },   // simulated dollars over the completed runs; null when there are none
  "costOfAllRuns": 1.25,           // the runs that were not charged included
  "modelCalls": { "average": 4.2, "max": 9 } }
```

The owner sees everything; an application's key sees its own application's runs. The
summary is what setting a price needs: put `limits.costUsd` just above `cost.max` of
normal runs, and the credit between `cost.average` and that limit (see "How to set a
price per call" in [the design](DESIGN.md)). The same from the machine that runs
CCaaS: `./ccaas prices`, `./ccaas runs [application]`, `./ccaas costs [application]`.

`node scripts/dispatch-test.mjs` checks all of this with real turns.

## Other origins (CORS)

A web front end served from another origin can call the API from the browser when its
origin is allowed in `CCAAS_CORS_ORIGINS`: a comma-separated list such as
`https://app.example.com,http://localhost:3000`, or `*` for any origin. It is unset by
default, which allows none. An origin is scheme, host and port, without a trailing slash.

- Such a front end authenticates with `Authorization: Bearer <token>`, best with a
  [client token](#client-tokens) of its own. The cookie is not available to it:
  `Access-Control-Allow-Credentials` is never sent, and the server ignores the cookie
  on any request whose `Origin` is not the server's own. So allowing an origin does not
  hand it the login of the built-in page.
- Preflight requests (`OPTIONS`) are answered with `204` for an allowed origin:
  methods `GET, POST, PUT, PATCH, DELETE`, headers `Authorization, Content-Type, Accept,
  Last-Event-ID, Cache-Control`, cached for 10 minutes. A preflight from any other
  origin gets `403 origin_not_allowed` and no CORS headers. Chrome's private-network
  preflight is answered too, so a public page can call a server on `localhost`.
- Responses to an allowed origin, including errors, files and the event stream, carry
  `Access-Control-Allow-Origin: <that origin>` and `Vary: Origin`.
- A browser's `EventSource` cannot send `Authorization`. From another origin, read the
  [event stream](#event-stream-sse) with `fetch` and a stream reader instead (send
  `Accept: text/event-stream`).
- For the same reason `<img src>` and `<iframe src>` cannot point at a session's files
  from another origin. Fetch the file with the token and show it from a blob URL.

Programs that are not browsers send no `Origin` and are not affected by any of this.

## Backups

The owner's login only. A backup is one archive of the data folder: credit and its
ledger, the record of runs, the applications, the tokens and the owner's own sessions. The
tasks of applications (what their users sent and got back), working folders, Claude Code's own record of conversations and the Claude Code
login are not in it. One is made every day at `CCAAS_BACKUP_HOUR` (3, the server's time
zone) and the newest `CCAAS_BACKUP_KEEP` (7) are kept, in `/backups` in the image. Of those made
by hand as many are kept, each for 30 days at most.

After a restore the applications' tasks are gone: a result nobody had read yet is lost, and
a track-id used again starts a new conversation. An application keeps its own copy of what
it wants to show later.

| Call | Result |
| --- | --- |
| `GET /backups` | `{ folder, keep, hour, backups: [{ name, kind, createdAt, bytes }] }`, newest first; `kind` is `auto` or `manual` |
| `POST /backups` | `201 { backup }`: one made now |

Putting one back needs the server stopped, so it is not an API call: `./ccaas restore
<name>` (see [docs/DEPLOY.md](DEPLOY.md#backups)).

## Status

`GET /status` describes the server. Call it once at start to learn whether Claude Code
is logged in and what a session may be set to.

```jsonc
{
  "version": "0.4.1",
  "apiVersion": "v1",
  "claude": {
    "installed": true,
    "version": "2.1.336 (Claude Code)",
    "loggedIn": true,
    "authMethod": "claude.ai",   // optional, as Claude Code reports it
    "apiKeyInEnv": false,        // ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN is set
    "credential": "shielded",    // the same as isolation.credential
    "detail": "…"                // optional, only when something is wrong
  },
  "defaults": { "permissionMode": "bypassPermissions", "model": null },
  "permissionModes": ["bypassPermissions", "acceptEdits", "dontAsk", "plan", "default"],
  "clientNotes": ["none", "web"],
  "models": [{ "id": "claude-fable-5-2", "label": "Fable 5.2" }, { "id": "claude-opus-5-5", "label": "Opus 5.5" }],
  "connectors": [{ "name": "notion", "status": "connected" }],
  "workspaceRoot": "/workspace",
  "isolation": { "separateUser": true, "clientSpaces": true, "credential": "shielded" },
  "testMode": false,               // CCAAS_TEST_MODE=1: applications may run on a subscription login
  "credentialKind": "api-key",     // what pays for model calls: "api-key", "subscription" or "cloud"
  "sandbox": { "on": true, "refused": false, "problem": null }, // see "The sandbox"; problem: the owner's only
  "warnings": []                   // the owner's only: things to fix in the setup, such as a proxy that is not trusted
}
```

- `isolation.separateUser` is true when Claude Code runs as an operating-system user
  of its own and cannot read the server's data. `isolation.clientSpaces` is true when
  each client token has a user, home and workspace of its own. `isolation.credential`
  says where the Claude credential is: `"shielded"` (the server keeps it; no turn can
  read it), `"direct"` (the owner's sessions hold the Claude Code login; client turns
  do not), `"none"` (every turn holds it). See
  [What a client token reaches](#what-a-client-token-reaches).
- `workspaceRoot` is the caller's own: `/workspace` for the owner, `/spaces/<user>/work`
  for a client token.

- `models` is only the list the web page offers. A session accepts any model id Claude
  Code accepts. `defaults.model: null` means Claude Code's own default.
- `connectors` are the MCP servers Claude Code reported the last time one of the
  owner's turns started, so the list is empty until the first turn has run. Their names
  are what `disabledConnectors` takes. The connectors of the owner's claude.ai account
  (named `claude.ai …`) need the Claude Code login within the session's reach: they are
  listed, and load, only with `CCAAS_OWNER_LOGIN=direct`, and only in the owner's
  sessions. A client token always gets an empty list.
- If `claude.loggedIn` is false, turns will fail until someone runs `./ccaas login` or
  sets an API key.

## Sessions

A session is one Claude Code conversation plus a working folder. Its `id` is a UUID.

```jsonc
// Session
{
  "id": "c172b701-7d94-43b6-95c9-0a714f6aebd8",
  "title": "Write fizzbuzz.py and run it",
  "cwd": "/workspace/c172b701-7d94-43b6-95c9-0a714f6aebd8",
  "model": "claude-fable-5-2",          // absent: the server default, else Claude Code's default
  "permissionMode": "bypassPermissions",
  "systemPrompt": "…",                  // optional: added to Claude's system prompt on every turn
  "disabledConnectors": ["notion"],     // optional: connectors whose tools this session may not use
  "clientNote": "none",                 // "none" | "web": what Claude is told about the client, see below
  "createdBy": { "id": "tok_3f9a1c2b7d4e", "name": "my-cli" },  // who created it; id "owner" for the owner. Absent on old sessions
  "status": "idle",                     // "idle" | "running" (a turn is in progress)
  "waiting": false,                     // true while the running turn waits for a tool approval
  "claudeSessionId": "uuid",            // optional: Claude Code's own conversation id once it differs from id
  "createdAt": "2026-12-07T14:14:38.000Z",
  "updatedAt": "2026-12-07T14:14:49.975Z",
  "lastSeq": 21,                        // seq of the newest event in the log
  "turns": 1,                           // prompts sent (a retry does not count again)
  "totalCostUsd": 0.0055
}
```

| Call | Body | Result |
| --- | --- | --- |
| `GET /sessions?limit=&cursor=&application=` | | `{ sessions: [Session], nextCursor }`, most recently updated first, in pages. See below |
| `POST /sessions` | `{ title?, model?, permissionMode?, systemPrompt?, cwd?, disabledConnectors?, clientNote? }` | `201 { session }` |
| `GET /sessions/:id` | | `{ session }` |
| `PATCH /sessions/:id` | any of the same seven fields | `{ session }`. `400` if no known field is given |
| `DELETE /sessions/:id` | | `{ ok: true }`. Stops a running turn, deletes the log, and deletes the session's own folder. `?keepWorkspace=1` keeps the folder |

Fields:

- `title`: up to 120 characters. A session created without one is called "New session"
  and is renamed to the first 60 characters of its first prompt.
- `model`: a model id (letters, digits, `. - _ : [ ]`). In `PATCH`, `null` or `""`
  goes back to the default.
- `permissionMode`: one of `permissionModes` from `/status`; it is passed to Claude Code
  as is. `bypassPermissions` never asks. `default` asks before tool calls that need
  permission. `acceptEdits` allows file edits and asks for the rest. `plan` lets Claude
  plan without changing anything. `dontAsk` refuses what is not already allowed instead
  of asking. See [Tool approvals](#tool-approvals).
- `systemPrompt`: up to 20,000 characters. `""` or `null` in `PATCH` removes it.
- `disabledConnectors`: up to 100 connector names. `[]` or `null` in `PATCH` enables all.
- `cwd`: a folder inside the workspace root, absolute or relative to it. It is created
  if missing and several sessions may share one. Without it the session gets a folder
  of its own, `<workspaceRoot>/<id>`. A chosen folder is never deleted with the session.
  In `PATCH` it can only change before the first prompt (`409` afterwards).

- `clientNote`: what the server tells Claude about the client on every turn.
  - `"none"` (the default): nothing about the client. Describe your client yourself in
    `systemPrompt` if Claude should know how its output is shown.
  - `"web"`: the note for the web page that ships with CCaaS. It says the user reads
    the chat in a browser with no terminal, that images and `.html` files written to
    the working folder are shown inline, and that attached files arrive in `uploads/`.
    The built-in page asks for it on the sessions it creates. Do not use it for a
    client that does not show files that way.

  In `PATCH`, `null` or `""` means `"none"`. Sessions created before this field existed
  were all made by the web page and count as `"web"`. Independently of `clientNote`,
  when the server runs in the Docker image Claude is told that a headless Chromium is
  installed and how to call it; that is about the machine, not the client. Nothing
  else is added to Claude Code's own system prompt.

Changes made with `PATCH` apply from the next turn; a running turn is not affected.

### Paging the session list

`?application=<name>` narrows the list to the sessions of one application, and an empty
`?application=` to those that belong to none. `GET /sessions` returns at most `limit` sessions (default 100, at most 500) and
`nextCursor`. To get the next page, send the same call with `cursor=<nextCursor>`;
`nextCursor: null` means that was the last page. The cursor is opaque
(`400 invalid_cursor` for anything else). The order is by `updatedAt`, newest first,
so a session that changes while you page can turn up a second time or be missed on
that pass; key your copy by `id`.

## Turns

### Send a prompt

`POST /sessions/:id/messages`

```jsonc
{
  "text": "Write fizzbuzz.py and run it",
  "attachments": ["uploads/data.csv"],  // optional: up to 50 paths of files in the working folder
  "retry": false,                        // optional, see below
  "wait": false                          // optional, same as ?wait=1
}
```

- `text` is required unless there are attachments (the prompt then reads
  "See the attached files.") or it is a retry.
- `attachments` are files that already exist in the working folder; upload them first
  (see [Files](#files)). Claude is told their paths and reads them itself.
- The first prompt of a session creates the Claude Code conversation. Every later
  prompt resumes it. There is no separate "resume" call.

Two ways to get the answer:

| Mode | Response |
| --- | --- |
| default | `202 { ok: true, seq }` at once. `seq` is the `prompt` event's number. Follow the turn on the [event stream](#event-stream-sse) or by polling [events](#events) |
| `?wait=1` (or `"wait": true`) | The request stays open until the turn ends. `200 { ok: true, result, seq, events }` when it completed; an error status when it did not, see below. `result` is Claude's final text. `events` are all log events of the turn, starting with the prompt |

With `wait`, the status tells how the turn went. Only a completed turn answers `200`:

| Turn | Status | `code` | Body |
| --- | --- | --- | --- |
| Completed | `200` | | `{ ok: true, result, seq, events }` |
| Failed: Claude Code reported an error (not logged in, unknown model, API error, …), could not be started, or ended without a result | `502` | `turn_failed` | `{ ok: false, error, code, result, seq, events }` |
| Stopped by `/interrupt` | `409` | `turn_interrupted` | the same |
| Stopped by the turn timeout | `504` | `turn_timed_out` | the same |
| The session was deleted meanwhile | `410` | `session_deleted` | the same |

In the error cases `error` says what went wrong (for `turn_failed`: Claude Code's own
message when it gave one), `result` is Claude's final text if there was one, else
`null`, and `events` still holds the turn's log. These are the same outcomes that
`turn_end.outcome` carries for a client that follows the stream instead.

Closing a waiting request does not stop the turn; use `/interrupt` for that.

Errors before the turn starts: `400` text missing or an attachment not found
(`attachment_not_found`), `409 session_busy` the session is already running a turn,
`429 server_busy` too many turns are running on the server.

### Stop a turn

`POST /sessions/:id/interrupt` → `{ ok: true, interrupted }`. `interrupted` is `false`
when no turn was running. The turn ends with a `turn_end` event that has
`interrupted: true`, usually within a moment and at most five seconds later.

### Edit or retry the last prompt

Send `"retry": true` to `POST …/messages` to replace the session's last prompt:

- with `text`: the last prompt is replaced by the new text (an edit);
- without `text`: the same prompt is sent again (a retry).

If `attachments` is left out, the old prompt's attachments are reused; send `[]` to
drop them. `409 nothing_to_retry` if the session has no prompt yet.

The old prompt and everything after it leave the conversation: Claude continues from a
copy that ends just before it, and `claudeSessionId` changes. The log keeps the old
events and gets a `rewind` event in front of the new `prompt`. Files changed in the
working folder are not put back.

## Tasks by track-id

For a program that hands Claude Code pieces of work and wants each answer back with
the name it gave the work. The program picks a **track-id** for each piece of work and
sends requests with it; every reply carries the same track-id. Different track-ids
run in parallel. A task is a session that is found by its track-id, so reading its
events and files works as for any session.

Tasks come from [registered applications](#applications) only. The program calls with
its application's key and names one of the application's requests.

`POST /tasks`

```jsonc
{
  "request": "chat",             // required: one of the application's requests
  "userToken": "u-48213",           // required: the application's id for the end user; their quota is charged
  "trackId": "chat-2026-000123",   // required: 1 to 200 letters, digits or . _ : -
  "text": "…",                      // a question or instruction in words
  "input":{"message":"Hello"},  // or a request in a fixed format: any JSON
  "model": "claude-haiku-5-5",      // optional: if given, it must be the request's own model
  "fresh": false,                   // optional: true starts this track-id over
  "wait": true,                     // optional: false answers at once (202)
  "application": "chat-demo"             // only with the owner's token: which application the call is for
}
```

`text`, `input` or both are required; `input` is given to Claude as JSON after the
text. The track-id may also be sent as the `X-Track-Id` header.

The call is checked against the registry first, in this order, and refused before a
task exists:

| Refusal | When |
| --- | --- |
| `503 server_stopping` | the server is restarting and takes no new requests; try again in a minute |
| `400 application_required` | the owner's token without `application` |
| `403 application_not_registered` | the token is not an application's key, or the owner named an application that does not exist |
| `403 application_disabled` | the application is switched off |
| `403 domain_not_allowed` | the call does not come from a place in the application's domain |
| `403 request_not_allowed` | `request` is missing or is not one of the application's requests |
| `400 model_fixed` | `model` is given and is not the request's model: a request always runs on its own model |
| `501 no_backend` | no backend serves the model yet |
| `400 set_by_registry` | the call carries `systemPrompt` or `permissionMode`: those are the registered request's, not the caller's |
| `400 invalid_track_id` | `trackId` (or the `X-Track-Id` header) is missing: 1 to 200 letters, digits or `. _ : -`. An email address is refused |
| `413 too_large` | `input` is over 500,000 characters as JSON |
| `400 invalid_input` | the request has a [format](#the-format-of-a-request) and `input` is missing or does not fit it, or it carries `text` where the request takes none |
| `400 invalid_request` | neither `text` nor `input`, or `fresh` is not `true` or `false` |
| `400 invalid_user_token` | `userToken` is missing: 1 to 200 letters, digits or `. _ : -`. An email address is refused |
| `409 track_id_taken` | the track-id exists and belongs to another end user of the application (see "Whose track-id" below) |
| `503 api_key_required` | CCaaS runs on a Claude subscription login and test mode is off (see "The Claude credential" below) |
| `503 sandbox_unavailable` | the sandbox for runs of applications cannot start on this machine; `GET /status` says why |
| `409 session_busy` | `fresh: true` while this track-id is running a request |
| `402 quota_exceeded` | the user has less credit available than the request costs; see [Quotas](#quotas) |

How the request runs is the registry's word: the system prompt of the registered
request, and its model. A track-id may be continued with another request of the
same application; that request then runs by its own definition.

With the owner's token the same calls work for any application, named as `application`
in the body of `POST /tasks` and as `?application=<name>` on the others; they are held
to the application's domain like the application's own. `GET /tasks` without it lists
the tasks of every application. `GET` and `DELETE /tasks/:trackId` without it reach
tasks made with the owner's token before there was a registry.

The answer, when the request has finished:

```jsonc
{
  "ok": true,
  "trackId": "chat-2026-000123",
  "application": "chat-demo",
  "request": "chat",
  "userToken": "u-48213",
  "credit": 5,                // the registered price of this request
  "charged": 5,               // what this run was charged: the price, or 0 when the outcome is not charged (see Outcomes)
  "creditLeft": 7,            // what the user has available now
  "backend": "claude-code",
  "cost": { "modelCalls": 3, "simulatedUsd": 0.0087, "realUsd": 0, "tokens": { … }, "countedBy": "gateway" },   // see Dispatch
  "model": "claude-haiku-5-5",
  "result": "…",              // Claude's final text
  "outcome": "completed",     // see Outcomes
  "created": true,            // this request started the task; false: it went on with it
  "conversation": "new",      // "new", "continued", or "lost": the task had a conversation, but it was gone, so this request started with nothing
  "sessionId": "8c1f…",       // the session behind the task
  "seq": 1,                   // the seq of this request's prompt event
  "queuedMs": 0,              // how long it waited for a free place
  "durationMs": 5210,
  "costUsd": 0.0123,
  "files": [{ "path": "chart.png", "size": 48211 }],  // files the request wrote, if any
  "blocked": [{ "host": "example.org", "port": 443, "reason": "not_listed", "count": 1 }]   // only when the sandbox refused a connection (network_blocked)
}
```

The `X-Track-Id` response header repeats the track-id. `?events=1` adds `events`, this
request's events; its `prompt` and `turn_end` events carry `trackId`. A request that
did not finish well answers `502 turn_failed`, `409 turn_interrupted`, `409 over_limit`
(it reached a limit of its registered request) or
`504 turn_timed_out` with the same body plus `error` and `code`, as
[`POST …/messages?wait=1`](#send-a-prompt) does.

- **The same track-id continues.** A later request with a track-id that exists goes on
  in the same conversation, with what was said before. A new track-id starts with
  nothing. `fresh: true` starts an existing track-id over; the earlier conversation is
  deleted with all its files. `fresh` must be `true` or `false`;
  anything else is a 400, so a mistyped value never continues or restarts by accident.
  Track-ids are exact, capitals included, and the rule holds across a server restart.
- **In parallel, up to a limit.** Up to `CCAAS_MAX_CONCURRENT_TURNS` requests (by
  default one per 1.5 GB of memory, at most 5: 2 on a 4 GB server) run at once, counted over all sessions and tasks. A request over the limit is not
  refused: it waits for a free place, roughly in the order of arrival, and `queuedMs`
  says how long. Two requests for the same track-id run one after the other. When
  `CCAAS_MAX_QUEUED_TASKS` (default 100) are waiting, a new one gets `429 queue_full`.
  The places and the queue are shared by all applications. So that one busy application
  cannot hold every place, an application runs at most its share at once
  (`CCAAS_MAX_TURNS_PER_APPLICATION`, default half the places and at least 1: 1 on a 4 GB
  server) while a request of another application waits for a place. Alone, an
  application may use every place.
- **Waiting or not.** By default the call answers when the request has finished, so
  keep the connection open; if the caller goes away while its request is still waiting
  for a place, the request is dropped, and once it runs it runs to the end. With
  `wait: false` the call answers `202 { ok, trackId, application, request, userToken, credit, sessionId, created, status: "accepted" }`
  at once and the result is read with `GET /tasks/:trackId` (its `status` is
  `"running"` until the request has ended; then `last` holds what the waiting reply
  would have said: `outcome`, `result`, `charged`, `creditLeft`, `cost`, `blocked`, and
  for a run that did not complete its `code` and `error`, such as which limit was reached).
  To show progress while it runs, the application's key may also read the task's
  session: `GET /sessions/{sessionId}/events`, as a stream with
  `Accept: text/event-stream` (see [Event stream](#event-stream-sse)).
- **Whose track-id.** A track-id is the application's own, so the same track-id under
  two applications names two tasks. Within an application it belongs to the end user
  who first used it: a request for that track-id with another `userToken` is refused
  with `409 track_id_taken`, so one user can never continue, read into or take over
  another's conversation. Make track-ids per user (for example
  `<userToken>.<conversation>`), not shared between users.
- **The Claude credential.** A Claude subscription login is for the owner's own use, so
  requests of applications (which serve end users) need an Anthropic API key
  (`ANTHROPIC_API_KEY`). Without one they are refused with `503 api_key_required`,
  unless the owner has switched test mode on (`CCAAS_TEST_MODE=1`, shown as
  `testMode` in `GET /status`) to try the application out on a subscription.

| Call | Result |
| --- | --- |
| `GET /tasks` | `{ tasks: [Task], running, limit, queued }`: the caller's tasks, how many turns run on the server now, the limit, and how many requests wait |
| `GET /tasks/:trackId` | `{ task: Task }`, or `404 task_not_found` |
| `DELETE /tasks/:trackId` | `{ ok: true }`. Stops a running request, with everything it started, and deletes the task: its session, working folder, uploads and Claude Code's conversation |
| `DELETE /tasks?userToken=` | `{ ok: true, application, userToken, deletedTasks }`. Deletes every task of the application whose last request was for this user token, in the same way. The application's key, or the owner with `?application=`. The user's credit and ledger stay |

**How long a task lives.** A task, like every session, lives until it is deleted or until
nobody has used it for `CCAAS_IDLE_DAYS` (30 by default): a cleanup when the server
starts and once a day then deletes it with all its files. A later request with its
track-id starts a new task (`created: true`, `conversation: "new"`).

```jsonc
// Task
{ "trackId": "chat-2026-000123", "application": "chat-demo", "request": "chat", "userToken": "u-48213",   // the request it last made, and for whom
  "sessionId": "8c1f…", "status": "idle",   // or "running"
  "turns": 2,                               // requests that have started, counted when each starts
  "queued": 0,                              // requests of this track-id accepted and waiting for a place
  "model": "claude-fable-5-2", "createdAt": "…", "updatedAt": "…", "totalCostUsd": 0.03,
  "last": {                                 // the last finished request, or null
    "outcome": "over_limit", "result": null, "endedAt": "…",
    "code": "over_limit",                   // only when it did not complete: the code and error a waiting call gets
    "error": "the request was stopped: it has made 8 model calls, the limit of its request",
    "request": "chat", "credit": 5, "charged": 5, "creditLeft": 7,   // what it was charged, and what the user had left then
    "cost": { … }, "files": [ … ], "blocked": [ … ] } }               // as in the reply, when there were any
```

A task whose last request ended before 0.4.1 has only `outcome`, `result` and
`endedAt` in `last`.

**Sending a request again safely.** There is no key that makes a request count once,
so a request sent twice runs and is charged twice. When the connection breaks before
the answer came, read the task before sending again:

1. Before sending, keep the task's `turns` (`0` when `GET /tasks/:trackId` answers `404`).
2. After the break, `GET /tasks/:trackId`:
   - `status: "running"`, or `queued` above 0: the request is there. Do not send it
     again; read the task again later (or follow its events).
   - `turns` grew and the task is idle: it ran. `last` is its answer and what it was charged.
   - `turns` is the same, nothing is queued, and the task is idle (or `404`): it never
     started, nothing was charged. Send it again.

A waiting call whose caller goes away while it waits for a place is dropped, so the
last case happens; once a request has started, it runs to its end.

### An application that keeps the balances itself

CCaaS then knows the application, its registered requests and its tasks, and nothing of
its users. The owner switches it with `PUT /applications/:name/balances`. From then on:

- **A call names a task and no user.** `userToken` is refused (`400 user_token_not_taken`).
  The `trackId` is the TaskId: one thing a user asked for. Make it at random, without the
  user's id or the name of a step in it, and keep in the application whose it is: CCaaS
  cannot tell one user's task from another's.
- **`callId` numbers the calls of a task** (1 to 100 letters, digits or `. _ : -`). The same
  `trackId` and `callId` sent again does not run twice: `202 { status: "running",
  duplicate: true }` while the first runs, and `200` with its result and `duplicate: true`
  once it completed (`result: null, resultGone: true` when the result was deleted since). A
  call that did not complete runs again. Without a `callId` every call runs.
- **Calls of one task are independent and run side by side.** With `"continue": true` a call
  goes on with the task's conversation instead; those run one after the other.
- **CCaaS charges nothing.** Answers and records have no `credit`, `charged` or
  `creditLeft`; there is no `402`. The request's limits and the application's daily cap hold
  as before. The balances CCaaS has are frozen: `POST /quotas` answers `409 balances_moved`.
- **Each task has files and an operating-system user of its own.**
- The result of a call is kept until the application deletes it, 7 days at most; a
  conversation until it is deleted or unused for `CCAAS_IDLE_DAYS`.

| Call | Result |
| --- | --- |
| `GET /tasks/:trackId[?callId=]` | `{ task: { trackId, application, status, calls: [Task] } }`: the calls whose results are still here, each with `callId` and `last` |
| `GET /tasks/:trackId/usage` | `{ usage: { trackId, application, status, running, totals: { calls, costUsd, tokens, durationMs }, calls: [{ callId, request, model, endedAt, durationMs, outcome, overLimit?, cost, blocked? }] } }`. What the task used, at API prices, without a word of what was said. Also after the task was deleted, and also for other applications. The application's key gets its own tasks only; the owner adds `?application=` |
| `DELETE /tasks/:trackId[?callId=]` | `{ ok, deletedCalls }` |

`status` is `running` while a call runs or waits; otherwise `completed` when the last try of
every call completed, else the outcome of one that did not.

`GET /refusals?application=&since=` (owner only) counts the calls that were refused before
they became a run: `{ refusals: [{ application, code, count, lastAt }] }`, for
`domain_not_allowed`, `request_not_allowed`, `invalid_input`, `daily_cap_reached`,
`application_disabled` and `tasks_only`.

### What the owner sees of an application's tasks

The owner's login runs the service; what the users of an application send and get back is
the application's. Of a task the application sent, the owner's login gets:

- from `GET /tasks`, `GET /tasks/:trackId`, `GET /sessions` and `GET /sessions/:id`: the
  track-id, the request, the user token, when, how many turns, the cost, and in `last` how
  it ended, its `code`, what it was charged and what the sandbox blocked. Not `result`,
  `error` or `files`, and the track-id in place of a `title`;
- `DELETE` of the task or session, and `POST /sessions/:id/interrupt`;
- `403 content_private` for everything else: events, files, messages, approvals, git and
  changing the session's settings.

A request the owner tries itself (`POST /tasks` with `application`) is the owner's to
read. It needs a track-id of its own and runs in a space of its own, not the user's.

This keeps content out of the owner's way; it does not lock out whoever administers the
machine, who can open the data folder or give an application a new key.

**What CCaaS keeps, and for how long.** For people whose data an application sends:

- **The task**: the `input` and `text` of every request, Claude's replies and every step
  of the run, in the task's event log, which only the application's own key can read; the
  working folder with the files the runs wrote; Claude Code's own record of the
  conversation. All of it is deleted by `DELETE /tasks/:trackId` (or
  `DELETE /tasks?userToken=` for all of a user's), or when nobody has used the task for
  `CCAAS_IDLE_DAYS` (30).
- **Backups** hold no task of an application, so a deleted task is in none of them.
  Backups made before 0.5.0 do: remove those you do not need.
- **Records kept for the accounts**: the ledger and the record of runs keep the user
  token, track-id, request, outcome, credit and cost of each run, not what was said.
  They stay when tasks are deleted, until the owner removes an application's records
  (`DELETE /records/:application`, once the application is deleted).
- **The server's log** names sessions, track-ids, outcomes and blocked hosts.

```sh
curl -sS -X POST http://localhost:8787/api/v1/tasks \
  -H "Authorization: Bearer $CHAT_DEMO_KEY" -H "Content-Type: application/json" \
  -d '{"request":"chat","userToken":"u-48213","trackId":"chat-2026-000123","input":{"message":"Hello"}}'
```

`node scripts/quota-test.mjs` checks the charging (with `--turns`, with real requests).
`node scripts/registry-test.mjs` checks the registry's refusals (with `--turns`, also a
registered request running). `node scripts/tasks-test.mjs` checks all of this with real turns. `node scripts/trackid-test.mjs`
checks the track-id rule alone: continuing, starting with nothing, `fresh`, five track-ids
at once that must not see each other, a deleted track-id, and (with
`--restart="./ccaas restart"`) a restart of the server.

## Events

Every session has an append-only log. Each event has `seq` (1, 2, 3, … with no gaps),
`ts` (ISO time) and `type`:

| `type` | Fields | Meaning |
| --- | --- | --- |
| `prompt` | `text`, `attachments?` (`[{ path, size }]`), `by?` (`{ id, name }`) | A prompt that was sent. Starts a turn. `by` is who sent it, see [Client tokens](#client-tokens) |
| `claude` | `message` | One message from Claude Code's `stream-json` output, unchanged. See below |
| `stderr` | `text` | What Claude Code wrote to stderr, a line of output that was not JSON, or a note from the server such as a turn timeout |
| `permission_request` | `requestId`, `toolUseId`, `toolName`, `input`, `alwaysRule?` | Claude Code asks whether it may run this tool call |
| `permission_response` | `requestId`, `behavior` (`allow`, `deny`, `cancelled`), `always?`, `by?` (`{ id, name }`) | The answer that was given, and by whom. `cancelled`: Claude Code withdrew the question |
| `rewind` | `promptSeq` | The prompt with that `seq` and every event after it (up to this one) are no longer part of the conversation |
| `blocked` | `code` (`network_blocked`), `host`, `port`, `reason`, `text` | The sandbox refused a connection of the run; once per host, port and reason. See [The sandbox](#the-sandbox) |
| `turn_end` | `outcome`, `conversation?`, `exitCode`, `signal?`, `error?`, `interrupted?`, `files?` (`[{ path, size }]`), `blocked?` (`[{ host, port, reason, count }]`) | The turn is over. Always the last event of a turn. `conversation`: `new`, `continued` or `lost` (see the task reply) |

Events written before a field existed do not have it (`by`, `outcome`).

`GET /sessions/:id/events?after=<seq>&limit=<n>` returns `{ session, events, hasMore }`:
the events whose `seq` is greater than `after` (default 0, the start of the log),
oldest first, at most `limit` of them (default 1000, at most 5000). When `hasMore` is
`true`, call again with `after` set to the `seq` of the last event you got. Because
`seq` has no gaps this never skips or repeats an event, also while a turn is running.

### Order of events in a turn

```
[rewind]  prompt  claude…  [permission_request  permission_response]…  claude(result)  [stderr]  turn_end
```

`turn_end` is the only reliable end marker, and its `outcome` says how the turn went.
A turn that was stopped, timed out or crashed usually has no `result` message.

| `outcome` | Case | Other fields |
| --- | --- | --- |
| `completed` | Claude finished and reported no error | `exitCode: 0` |
| `failed` | Claude Code reported an error (its `result` message has `is_error: true`), or exited without a result | an `exitCode`, often `1` |
| `failed` | Claude Code could not be started | `exitCode: null`, `error` |
| `server_restarted` | The server restarted during the turn, or before a waiting request of a task could start | `exitCode: null`, `error` (written when the server comes back) |
| `interrupted` | Stopped by `/interrupt` | `interrupted: true`, plus an `exitCode` or `signal` |
| `timed_out` | Stopped by the turn timeout | `interrupted: true`, `signal`; a `stderr` event before it says so |

`files` lists up to 100 files the turn created or changed in the working folder.

### Outcomes

Each way a run can end has one name. The same name is the `outcome` of `turn_end`, of a
task's reply and of the record of runs; the console shows it, and the server's log
writes a line `run <outcome> (<words>): session …` for every run that ends. A waiting
call (`POST /tasks`, `POST …/messages?wait=1`) that did not complete answers with the
status and `code` of its outcome:

| `outcome` | Status | `code` | Charged | What happened |
| --- | --- | --- | --- | --- |
| `completed` | `200` | | yes | The run finished |
| `failed` | `502` | `turn_failed` | no | Claude Code reported an error, could not start, or ended without a result |
| `interrupted` | `409` | `turn_interrupted` | no | Stopped by `/interrupt` |
| `timed_out` | `504` | `turn_timed_out` | yes | Stopped by the turn timeout |
| `over_limit` | `409` | `over_limit` | yes | Stopped at a limit of its request |
| `deleted` | `410` | `session_deleted` | yes | Its session or task was deleted while it ran |
| `not_started` | `503` | `not_started` | no | It could not be started (record of runs only) |
| `server_restarted` | `503` | `server_restarted` | no | The server restarted before it could finish |

"Charged" is for requests of applications (`POST /tasks`): whether the user pays the
request's price.

Stopping a run (interrupt, timeout, a limit, deleting its session) stops everything it
started too: shell commands, background jobs and the headless browser. A background
job that a finished run left behind is stopped when no run of its space is going on.

### `claude` events

`message` is whatever Claude Code printed, so its exact fields follow the installed
Claude Code version and new kinds can appear. Dispatch on `message.type` and ignore
what you do not know. The ones a client needs:

| `message.type` | What to read |
| --- | --- |
| `system` with `subtype: "init"` | First message of a turn: `model`, `tools`, `mcp_servers`, `session_id`, `claude_code_version` |
| `assistant` | `message.message.content` is a list of blocks: `{ type: "text", text }`, `{ type: "tool_use", id, name, input }`, `{ type: "thinking", … }`. One reply can arrive as several `assistant` events with the same `message.message.id`, one block each |
| `user` | Tool results: `message.message.content` holds `{ type: "tool_result", tool_use_id, content, is_error? }`, matching a `tool_use` block's `id` |
| `result` | End of Claude's work: `result` (final text), `is_error`, `subtype`, `total_cost_usd`, `duration_ms`, `num_turns`, `usage`, `modelUsage` |

Other `system` subtypes (`status`, `hook_started`, `task_summary`, …) and
`rate_limit_event` are progress information and can be skipped. On `assistant` and
`user` messages, `parent_tool_use_id` is `null` for the main conversation and set for
messages that belong to a subagent.

### Rebuilding the conversation

Read the events in order and keep a list. On `rewind`, drop every kept event whose
`seq` is `promptSeq` or greater. What remains is the conversation as Claude sees it.

## Event stream (SSE)

`GET /sessions/:id/events` with `Accept: text/event-stream` is a live stream of the
same log. It first replays stored events after `?after=<seq>` (or after the
`Last-Event-ID` header; `after` wins if both are given), then stays open.

| SSE `event:` | `data:` | Notes |
| --- | --- | --- |
| `event` | a log event | `id:` is its `seq`. Stored, replayed on reconnect |
| `delta` | `{ event, parent_tool_use_id }` | A raw streaming chunk from the model, for showing text as it is typed. `event` is an Anthropic streaming event: `message_start`, `content_block_start`, `content_block_delta` (with `delta.type` `text_delta`, `thinking_delta` or `input_json_delta`), `content_block_stop`, `message_delta`, `message_stop`. Live only: not stored, not replayed, no `id:` |
| `meta` | the Session | Sent once after the replay and then whenever the session changes (status, waiting, title, cost, settings) |
| `ready` | `{ lastSeq }` | The replay is finished; everything after this is live |
| `deleted` | `{}` | The session was deleted; the server closes the stream |

A comment line (`: ping`) is sent every 15 seconds to keep the connection open.

Deltas are optional. The complete message always follows as a stored `claude` event,
so a client that ignores `delta` loses nothing but the typing effect. A client that
shows deltas should discard its partial text when the full `assistant` event arrives.

The stream is authenticated like every other call. A browser's `EventSource` cannot
set headers, so the built-in page relies on the cookie; other clients send
`Authorization`, and a front end on another origin reads the stream with `fetch`.

## Tool approvals

In a permission mode that asks (`default`, `acceptEdits`, sometimes `plan`), Claude Code
stops before a tool call that needs permission. The log gets a `permission_request`
event, the session's `waiting` becomes `true`, and the turn does nothing until the
request is answered:

`POST /sessions/:id/permissions/:requestId`

```jsonc
{ "behavior": "allow",        // or "deny"
  "always": true,             // optional, with "allow"
  "message": "use npm, not yarn" }  // optional, with "deny": given to Claude as the reason
```

→ `{ ok: true }`, and a `permission_response` event in the log.

- `always` also stores the rule shown in the request's `alwaysRule` (for example
  `Bash(npm test *)`) in the working folder's `.claude/settings.local.json`, so that
  kind of call is not asked about again in that folder. If the request has no
  `alwaysRule`, `always` has no effect.
- `404 permission_not_found` if the request was already answered, withdrawn, or its
  turn has ended.
- Several requests can be open at once.
- Nothing answers on a client's behalf. An unanswered request holds the turn until
  the turn timeout (30 minutes by default).

### Finding open requests

A client does not have to read the log to learn what is waiting:

| Call | Result |
| --- | --- |
| `GET /sessions/:id/permissions` | `{ permissions: [OpenPermission] }`: the requests of this session that nobody has answered yet, oldest first. Empty when none, or when no turn is running |
| `GET /permissions` | The same over all sessions, for a client that supervises several |

```jsonc
// OpenPermission: the fields of the permission_request event, plus its session
{ "sessionId": "c172b701-…", "requestId": "b1f6…", "toolUseId": "toolu_…", "toolName": "Bash",
  "input": { "command": "npm test" }, "alwaysRule": "Bash(npm test *)",   // alwaysRule is optional
  "seq": 14, "ts": "2026-12-09T08:51:43.038Z" }                           // of the permission_request event
```

The session's `waiting` flag is `true` exactly while its list is not empty. From the
log alone, a request is open if it has no `permission_response` with the same
`requestId` and no later `turn_end`.

A program that calls `…/messages?wait=1` on a session in an asking mode must answer
from a second connection (poll `GET …/permissions` there), or use `bypassPermissions`.

## Files

A session's working folder can be read and written over the API. `<path>` is relative
to the working folder, with `/` between segments and each segment URL-encoded. A path
can never leave the folder; `.` and `..` segments are refused.

| Call | Result |
| --- | --- |
| `GET /sessions/:id/files` | `{ files: [{ path, size, mtime }], truncated }`. Regular files only, sorted by name, at most 2000 (`truncated: true` beyond that). Skips `.git`, `node_modules`, `.venv`, `__pycache__` |
| `GET /sessions/:id/files/<path>` | The file. Images (png, jpg, gif, webp, svg) with their image type, everything else as `text/plain` |
| `GET …/<path>?download=1` | The file as `application/octet-stream` with a download header. Use this for exact bytes |
| `GET …/<path>?render=1` | An `.html` file as a page inside a CSP sandbox: its scripts run, but in an origin of their own with no access to the API or the cookie. Meant for an `<iframe>` |
| `PUT /sessions/:id/files/<path>` | Stores the request body as that file: `201 { file: { path, size, mtime } }`. Missing folders are created; an existing file is overwritten. `?unique=1` picks a free name instead (`data-2.csv`); read the real name from `file.path`. `413` over the upload limit, `409` if a folder has that name |
| `DELETE /sessions/:id/files/<path>` | `{ ok: true }`. Deletes the file, or the folder with its contents. `404` if missing |

The web page uploads attachments to `uploads/<name>?unique=1`, and in sessions with
`clientNote: "web"` Claude is told that attached files arrive in `uploads/`. Any path
in the working folder works as an attachment; the prompt Claude gets lists the paths.

## Git

| Call | Body | Result |
| --- | --- | --- |
| `GET /sessions/:id/git` | | `{ repo: false }`, or `{ repo: true, branch, remote?, changed? }` for the working folder. `changed` is the number of changed files; credentials are removed from `remote` |
| `POST /sessions/:id/git/clone` | `{ url, branch? }` | Clones into a new folder inside the working folder, named after the repository: `201 { path, session }`. Before the first prompt the session's `cwd` moves into the clone. `400` bad url or branch, `409` a turn is running or the folder exists, `502` the clone failed (the message carries git's last lines). Takes up to 5 minutes. Private repositories need git credentials stored in the container |

`url` must start with `https://`, `http://`, `ssh://` or `git@`.

## Usage

`GET /usage?days=30&tz=<minutes>` → `{ days: [Day] }`, newest first, one entry per
calendar day that had turns.

```jsonc
{ "day": "2026-12-07", "turns": 12, "sessions": 3, "costUsd": 0.42,
  "inputTokens": 120, "outputTokens": 9000, "cacheReadTokens": 800000, "cacheWriteTokens": 90000,
  "models": { "claude-fable-5-2": 0.40, "claude-haiku-5-5": 0.02 } }  // cost per model
```

`days` is 1 to 366 (default 30). `tz` is the caller's offset from UTC in minutes as
JavaScript's `getTimezoneOffset()` gives it (UTC+8 is `-480`), so days follow the
caller's clock. Totals survive the deletion of sessions. The owner gets the totals of
all turns; a client token those of the turns in its own space.

## Client flows

### One-shot call (script, CLI, agent)

```bash
TOKEN=$(./ccaas token)          # or a client token from ./ccaas add-token my-script
API=http://localhost:8787/api/v1
AUTH="Authorization: Bearer $TOKEN"
JSON='Content-Type: application/json'

ID=$(curl -s -H "$AUTH" -H "$JSON" -d '{}' $API/sessions | jq -r .session.id)

curl -s -H "$AUTH" -H "$JSON" -d '{"text":"Write fizzbuzz.py and run it"}' \
  "$API/sessions/$ID/messages?wait=1" | jq -r .result
```

Keep `ID` and post again to continue the same conversation. The HTTP status says
whether the turn completed (`curl --fail-with-body` turns a failed turn into a non-zero
exit); on a failure read `code` and `error` from the body.

### Interactive client (streaming)

1. `GET /status`, then `GET /sessions` to list, or `POST /sessions` to create.
2. Open the stream: `GET /sessions/:id/events` with `Accept: text/event-stream`.
   Apply each `event` to your copy of the log until `ready` arrives; the session's
   current state comes in `meta`.
3. `POST /sessions/:id/messages` with the prompt. The `202` only confirms the start.
4. Render what arrives: `delta` for live text, `event` for complete messages, tool
   calls and results, `permission_request` for approvals.
5. The turn is over at `turn_end` (and `meta` shows `status: "idle"`). Show `files`
   from it if you present produced files.

```bash
curl -N -H "$AUTH" -H 'Accept: text/event-stream' "$API/sessions/$ID/events"
```

### Reconnecting and resuming

- **A dropped stream**: reconnect with `Last-Event-ID: <last seq you saw>` (a browser's
  `EventSource` does this by itself) or `?after=<seq>`. You get exactly the events you
  missed, including those of a turn that kept running meanwhile. Deltas from the gap
  are gone; the complete messages are there.
- **Coming back later**: sessions and logs are stored on disk and survive restarts of
  the server and the container. `GET /sessions/:id/events` gives the full history;
  the next `POST …/messages` continues the conversation.
- **Joining mid-turn**: `meta.status` is `"running"`. Open the stream and you receive
  the turn so far, then the rest live. `GET /sessions/:id/permissions` gives the
  approvals that are waiting.
- **Without SSE**: poll `GET /sessions/:id/events?after=<lastSeq>` until a `turn_end`
  appears, following `hasMore`.

### Answering a tool approval

1. Create the session with `permissionMode: "default"`, or `PATCH` it.
2. On a `permission_request` event, or for each entry of `GET /sessions/:id/permissions`
   (when `session.waiting` is `true`), show `toolName` and `input` (and `alwaysRule` as
   the "always allow" choice).
3. `POST /sessions/:id/permissions/<requestId>` with the decision.
4. The turn continues; a `permission_response` event confirms it for every listener.

### Sending files with a prompt

1. `PUT /sessions/:id/files/uploads/report.pdf?unique=1` with the file as the body.
2. Take `file.path` from the answer.
3. `POST /sessions/:id/messages` with `{ "text": "…", "attachments": ["<file.path>"] }`.

### Getting what a turn produced

Read `files` from `turn_end`, then `GET /sessions/:id/files/<path>?download=1` for
each one you want.

## Limits

| Limit | Default | Setting |
| --- | --- | --- |
| Turns per session at a time | 1 | |
| Turns on the server at a time | one per 1.5 GB of the container's memory, 1 to 5 (2 on 4 GB) | `CCAAS_MAX_CONCURRENT_TURNS` |
| Sessions and tasks nobody uses | deleted after 30 days | `CCAAS_IDLE_DAYS` (`0`: kept) |
| Requests to `POST /tasks` waiting for a place | 100 | `CCAAS_MAX_QUEUED_TASKS` |
| Requests of one application at a time, while another application waits | half the turns on the server, at least 1 | `CCAAS_MAX_TURNS_PER_APPLICATION` |
| Length of a turn | 30 minutes, then it is stopped | `CCAAS_TURN_TIMEOUT_SEC` |
| Upload size | 200 MB | `CCAAS_MAX_UPLOAD_MB` |
| JSON body | 1 MB | |
| Attachments per prompt | 50 | |
| Files listed | 2000, 12 folders deep | |
| Path | 32 segments of up to 255 characters | |

## Known rough edges

Things a client author should know about the current version:

- **`claude` events carry Claude Code's own output format**, which changes with Claude
  Code releases. The version in the path covers the routes and the server's own
  fields, not the inside of `message`.
- **`delta` chunks carry no `seq` and no turn id.** They can only be matched to the
  turn by arrival order.
- **`?after=` beats `Last-Event-ID`.** A client that puts `after` in the URL and then
  lets `EventSource` reconnect by itself gets the events since `after` again. Use one
  or the other, or ignore events whose `seq` you already have.
- **The event stream is not paged.** It replays everything after `after` before it
  goes live. A client that wants a long history in pieces reads it with
  `GET …/events?limit=` first and opens the stream from the last `seq`.
- **A client token has no scopes of its own.** It reaches only its own sessions and
  its own space on the machine (see [What a client token reaches](#what-a-client-token-reaches)),
  but within them it may use any model, permission mode and tool, and there are no
  usage limits per client. Requests are not signed or encrypted beyond HTTPS.
- **Sessions made by a client token before clients had spaces** stay in the owner's
  space: the owner sees them, the client no longer does.
- **A cross-origin front end cannot use the cookie**, so it has to keep its token in
  the page and cannot use `EventSource`, `<img src>` or `<iframe src>` against the API
  directly. See [Other origins](#other-origins-cors).
- **A client's name is copied, not linked.** `by.name` and `createdBy.name` are the
  name at the time; `id` is what stays the same. After a token is revoked its id no
  longer appears in `GET /tokens`.

## Changes

**0.7.0** (API `v1`)

- **Admin tokens** and `./ccaas remote`: look after a CCaaS on another machine with a token
  that expires, reaches no user data, and leaves a record. See [Admin tokens](#admin-tokens).
- **`POST /applications/reload`** reads the application files again without a restart.
- `busy` on each application in `GET /applications`: whether a request of it is running or waiting.
- **`deploy/updater`**: a server takes signed releases by itself, and goes back when one fails.

**0.6.2** (API `v1`)

- The console keeps an application's `origins` when it saves it, and shows what an application
  that keeps its balances itself needs. The API is the same. (0.6.1 was not published.)

**0.6.0** (API `v1`)

- **An application can keep its users' balances itself**: its calls then name a task and a
  call, and no user. A call sent twice runs once. See
  [An application that keeps the balances itself](#an-application-that-keeps-the-balances-itself).
  Nothing changes for an application until the owner switches it.
- **`GET /tasks/:trackId/usage`**: what a task used, for the application's own key.
- **`spentTodayUsd`** in `GET /applications`, and `?by=request` on `GET /runs/totals`.
- **`GET /refusals`**: calls that were refused before they became a run, counted.
- **A name in `domain` is met by the caller's address only.** Before, an `Origin` that named
  it was enough, and any program can write one. Browser pages that call the API themselves
  now go in `origins`. An application whose server makes the calls needs no change.

**0.5.0** (API `v1`)

- **What an application's users send and get back stays with the application.** Only the
  application's own key reads the text, the replies, the steps and the files of its
  tasks. The owner's login still lists the tasks, with how they ended and what they cost,
  and may stop or delete them; everything else about them is `403 content_private`, and
  `last` comes without `result`, `error` and `files`. `GET /permissions` leaves them out.
- **The owner's login cannot go on with a user's task** (`409 track_id_taken`). It can still
  try a request under a track-id of its own; that run has a space of its own too.
- **The console has no Sessions tab in an application.** The System page still shows the
  sessions that belong to none.
- **Backups hold no task of an application**, and one made by hand is kept for 30 days at
  most. After a restore, results not read yet are gone and conversations start anew.
- **No `@` in a user token or a track-id**, so that an email address is never one:
  `400 invalid_user_token`, `400 invalid_track_id`.
- **Runs start with bubblewrap 0.12 too**, which an image built since December 2026 has.
  Before, they ended with "Can't mkdir parents for /run/ccaas/gateway.sock".

An application needs no change unless its user tokens or track-ids have an `@`.

**0.4.3** (API `v1`)

- **Requests for one user at the same moment all start.** Several tasks sent side by
  side for one `userToken` could trip over each other while the run's settings were
  written, and one of them ended `not_started`. Fixed.
- **A request can set how hard the model thinks.** `effort` on a request of the
  registry (`low`, `medium`, `high`, `xhigh`, `max`) is passed to Claude Code as
  `--effort`. Left out, nothing changes. An application file that uses it is refused by
  an older CCaaS (`effort is not a setting of a request`), so update CCaaS first.

**0.4.2** (API `v1`)

- **A daily cap for each application.** `PUT /applications/:name/daily-cap` with
  `{ dailyUsd }` (or `./ccaas daily-cap`, or the console's settings) sets the most an
  application's runs may cost in a day at API prices. Past it, `POST /tasks` answers
  `429 daily_cap_reached` until midnight on the server's clock; nothing is charged.

**0.4.1** (API `v1`)

- **A task keeps what its last request was charged.** `last` in `GET /tasks/:trackId`
  and `GET /tasks` adds `request`, `credit`, `charged`, `creditLeft`, `cost`, `files`,
  `blocked`, and for a run that did not complete `code` and `error`: what a waiting
  call answers, for a caller that sent `wait: false`. A task has `queued`.
- **Each application gets its share of the places.** While a request of another
  application waits for a place, an application runs at most
  `CCAAS_MAX_TURNS_PER_APPLICATION` requests at once (default half the places, at least 1).
- `check-apps` and the start log warn about a request whose model no backend serves or
  has no price.
- Documented: the models and sizes of a request, what a left-out limit means, why the
  reply format is not checked, how to send a request again safely, what is kept and for
  how long, and how names in `domain` are looked up. Test mode lets requests run
  without the sandbox only when it cannot start; the sentence said otherwise. The
  deployment template names the application's service `myapp`, not `app`, and the chat
  demo takes the same settings as the template (`CCAAS_URL` with `/api/v1`, `CCAAS_KEY`).

**0.4.0** (API `v1`)

- **The sandbox** (see [The sandbox](#the-sandbox)). Each end user of an application has
  a space of their own; runs see only it, start with CCaaS's settings only, and reach
  nothing on the network but the model unless their request's new `network` setting
  lists it. New: `blocked` events and the `blocked` field of `turn_end` and task
  replies (`network_blocked`), `sandbox` in `GET /status`, error codes
  `sandbox_unavailable` and `no_free_space` (`503`). Tasks of applications made before
  this version stay in the application's shared space.

- **Deleting removes everything.** Deleting a session or task also removes Claude Code's
  own record of its conversation. `fresh: true` deletes the earlier conversation instead
  of keeping it as a session. `DELETE /applications/:name` deletes the application's
  tasks and answers `deletedTasks`. New: `DELETE /tasks?userToken=`.
- **Unused sessions are deleted** after `CCAAS_IDLE_DAYS` (30).
- **Outcomes have one name everywhere** (see [Outcomes](#outcomes)). New outcome
  `server_restarted` (before, a turn cut short by a restart was `failed`), with code
  `server_restarted`; it also closes requests that were waiting when the server stopped.
  A waiting `POST …/messages` answers `outcome` too.
- **`conversation`** in a task's reply and in `turn_end`: `new`, `continued` or `lost`.
- **A track-id belongs to its first end user.** A request for it with another `userToken`
  is refused with `409 track_id_taken`.
- **Stopped runs are charged when the work was done.** `timed_out`, `over_limit` and
  `deleted` spend the price; `failed`, `interrupted`, `not_started` and
  `server_restarted` give it back (the `Charged` column of [Outcomes](#outcomes)).
- **Test mode.** On a Claude subscription login, requests of applications are refused
  with `503 api_key_required` unless `CCAAS_TEST_MODE=1`; `GET /status` has `testMode`
  and `credentialKind`. Restarts drain: new requests get `503 server_stopping` while the
  running ones finish (up to `CCAAS_STOP_GRACE_SEC`, 100 s).
- **Backups**: `GET/POST /backups`, made each night.
- Stopping a run stops what it started. `CCAAS_MAX_CONCURRENT_TURNS` follows the memory
  when it is not set. The server keeps its log in `/data/logs/server.log`.

**0.3.2** (API `v1`)

- **Sessions are read in the console.** The owner's session page (`/apps/workbench/`) is
  gone; the console has a read-only Sessions tab in each application. Nothing in the API
  was removed. `GET /sessions` takes `application`.
- **The top-up key.** `POST /applications/:name/topup-key` and `DELETE` make and remove
  an application's second key, which can only add credit: `POST /quotas` with
  `paymentId`, each payment counted once. New error codes `topup_only`,
  `payment_id_required`, `payment_id_used`. `GET /whoami` and `GET /tokens` show
  `topUpFor`.
- **Each application has its own credit.** `PUT /applications/:name/credit-rate` sets what
  one credit is worth in dollars (`creditUsd`). New: `GET /records`.
- The console is restyled; the chat demo runs in its own container.

**0.3.1** (API `v1`)

- **The format of a request.** A registered request may carry `input` (a format in a
  small part of JSON Schema) and `text: false`. New error code `invalid_input` (`400`).

**0.3.0** (API `v1`)

- **For the console's pages.** `GET /runs` answers `total` and takes `?offset=`,
  `?outcome=`, `?search=`, `?since=` and `?days=`; `GET /runs/summary` takes the two
  times as well. New: `GET /runs/totals`, `GET /quotas/totals`,
  `POST /applications/:name/key`. `GET /quotas` with `?use=1` and one application gives
  each user `use` (`runs`, `charged`, `costUsd`, `lastRun` since `?since=` or `?days=`);
  `GET /quotas/ledger` takes `?kind=`, the two times, and `?runs=1`. New error codes
  `invalid_since`, `invalid_outcome`, `invalid_kind`, `application_required`.
- **Applications from files.** The folder `CCAAS_APPS_DIR` is read at start; keys come
  from `CCAAS_APP_KEY_<NAME>` or `<name>.key`. Applications have `source` and
  `fileMissing`; `GET /applications` has `files`. New error code `defined_by_file`
  (`409`). New command `check-apps`. The image is published as
  `ghcr.io/dreamc0der-ai/ccaas`. See [DEPLOY.md](DEPLOY.md).
- **The dispatch manager.** A registered request's `tools`, `subAgents` and `limits`
  are enforced; a run stopped at a limit has the new outcome `over_limit`
  (`409 over_limit`). `turn_end` events and `POST /tasks` replies carry `cost` (tokens,
  model calls, simulated and real dollars); replies also `backend`. New:
  `GET /backends`, `GET /prices`, `PUT/DELETE /prices/:model`, `GET /runs`,
  `GET /runs/summary`. New error codes `over_limit`, `no_backend` (`501`),
  `invalid_price`, `price_not_found`.
- **The quota manager.** `GET/POST /quotas`, `GET /quotas/ledger`. `POST /tasks` now
  needs `userToken` and charges the request's `credit` to that user of the application;
  its replies carry `userToken`, `charged` and `creditLeft`, and tasks carry
  `userToken`. New error codes `quota_exceeded` (`402`), `invalid_user_token`,
  `invalid_quota`, `not_enough_credit`.
- **The application registry.** `GET/POST /applications`, `GET/PUT/DELETE /applications/:name`
  (owner only). `POST /tasks` now needs a registered application: it takes `request`
  (required) and, with the owner's token, `application`; it no longer takes
  `systemPrompt` or `permissionMode` (`400 set_by_registry`), and `model` must be one
  of the application's. A client token that is not an application's key can no longer
  send tasks. Replies and tasks carry `application`, `request`; replies also `credit`
  and `model`. An application's key reaches tasks and `GET` calls only
  (`403 tasks_only`). `GET /tokens` entries have `application`; `GET /whoami` has
  `application`. New setting `CCAAS_TRUSTED_PROXIES`. New error codes
  `invalid_application`, `application_not_found`, `application_required`,
  `application_not_registered`, `application_disabled`, `domain_not_allowed`,
  `request_not_allowed`, `model_not_allowed`, `set_by_registry`, `tasks_only`,
  `application_key`, `too_many_applications`.
- Tasks by track-id: `POST /tasks`, `GET /tasks`, `GET/DELETE /tasks/:trackId`. Sessions
  have `trackId`; `prompt` and `turn_end` events of a task carry it. New error codes
  `invalid_track_id`, `task_not_found`, `queue_full`.
- `CCAAS_MAX_CONCURRENT_TURNS` defaults to 5 (was 4).

- **A client token reaches only its own sessions.** Other sessions answer
  `404 session_not_found`; `GET /sessions`, `GET /permissions` and `GET /usage` are
  limited to the caller's own for a client token. Before, every token reached every
  session. Sessions have `space`.
- In the Docker image each client token has an operating-system user, home and
  workspace of its own; `cwd` and `workspaceRoot` of a client are under
  `/spaces/<user>/work`. `GET /status` has `isolation.clientSpaces`.
- The Claude credential is kept by the server and added to model calls by a gateway;
  Claude Code no longer holds it. `GET /status` has `isolation.credential` and
  `claude.credential`; `connectors` no longer lists the account's connectors unless
  `CCAAS_OWNER_LOGIN=direct`. New: `POST /gateway/keys` (owner only). New error code
  `no_free_space` (`409`): every client user of the installation has been given out.

- Claude Code runs as a user of its own in the Docker image, and the server's data
  folder is closed to it. `GET /status` has `isolation.separateUser`. No route changed.
  New error code `worker_unavailable` (`503`): the process that works in the workspace
  for the server is not running; it is started again on the next request.

**0.2.0** (API `v1`)

- The version is in the path: `/api/v1/…`. `/api/…` remains as an alias.
- Errors carry `code` next to `error`.
- `POST …/messages?wait=1` answers `200` only for a completed turn; a failed, stopped
  or timed-out turn answers `502`, `409` or `504` with the same body plus `error` and
  `code`. Before, it was always `200` with `ok: false`.
- `turn_end` has `outcome`.
- Client tokens: `GET/POST /tokens`, `DELETE /tokens/:id`, `GET /whoami`; `createdBy`
  on sessions, `by` on `prompt` and `permission_response` events.
- `CCAAS_CORS_ORIGINS` allows web front ends of other origins. The cookie is no longer
  accepted on a request whose `Origin` is another origin.
- `clientNote` on sessions. The note about the web page is no longer added for every
  session: new sessions default to `"none"`, and the web page asks for `"web"`.
- `GET /sessions/:id/permissions` and `GET /permissions` list open tool approvals.
- `GET /sessions` is paged (`limit`, `cursor`, `nextCursor`; default 100 per page) and
  `GET …/events` takes `limit` and returns `hasMore` (default 1000 per call). Before,
  both returned everything.
