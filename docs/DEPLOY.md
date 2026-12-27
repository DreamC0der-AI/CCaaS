# Deploying CCaaS beside an application

This guide is written for the agent (or person) that works in an application's
repository and has to give that application a CCaaS. Follow it from top to bottom. Every
step ends with a check; do not go on while a check fails.

There are two ways, and the steps are the same apart from who starts CCaaS:

- **CCaaS comes with the application** (steps 1 to 6): the application's compose file
  holds both containers. Use this for a machine of the application's own.
- **CCaaS already runs on the machine** for other applications: the application brings
  only its own container and its application file, and the machine's owner adds it to
  the CCaaS that runs there. Read steps 2 and 5, then
  [Joining a CCaaS that already runs](#joining-a-ccaas-that-already-runs).

Read with it: [API.md, Tasks by track-id](API.md#tasks-by-track-id) (the call and its
answers), [Applications](API.md#applications) (every setting of the file),
[The sandbox](API.md#the-sandbox) (what a run may reach) and
[Outcomes](API.md#outcomes) (how a run can end and what it costs). The chat demo in
[applications/chat](../applications/chat/README.md) is a working application to copy
from: its `server.mjs` makes user tokens, sends tasks, shows refusals and adds credit
after a payment.

## What you are building

Two containers in one compose project, "side by side":

```
  the application's container  ── HTTP, with the application's key ──▶  the CCaaS container
  (its own image, its own code)                                         (the published image, unchanged)
```

- The application keeps its own image. Nothing of CCaaS is copied or built into it.
- CCaaS runs from the published image `ghcr.io/dreamc0der-ai/ccaas:<version>`. You do
  not rebuild it and you do not change its files.
- The application calls `http://ccaas:8787/api/v1` inside the compose network and sends
  its key as `Authorization: Bearer <key>`.
- What the application may ask for is written in one file in the application's
  repository, `ccaas/apps/<name>.json`. CCaaS reads it when it starts. That file is
  where the application is changed; the console shows it and cannot edit it.

Do not extend the CCaaS image (`FROM ghcr.io/…/ccaas`) to put the application inside
it. The application would then run inside the sandbox that is meant for the agents, and
every new CCaaS version would mean rebuilding the application.

## Rules for you

- Never write a secret into a file that is committed. Secrets go into `.env`, and
  `.env` must be in `.gitignore`.
- You make the application's key and the owner's token yourself (random values). You do
  not make the Claude credential: the owner of the deployment puts `ANTHROPIC_API_KEY`
  into `.env`, or logs Claude Code in (step 6). Ask them; do not look for a key elsewhere.
- Do not print secrets into logs or chat.
- Do not change the sandbox lines of the `ccaas` service (`user`, `cap_drop`, `cap_add`,
  `read_only`, `tmpfs`, `security_opt`). CCaaS does not start correctly without them.

## Step 1. Copy the template

From the CCaaS repository (<https://github.com/DreamC0der-AI/CCaaS>), folder `deploy/`,
copy into the root of the application's repository:

| From | To | What it is |
| --- | --- | --- |
| `deploy/compose.yaml` | `compose.yaml` (or merge the `ccaas` service and the volumes into the one that exists) | both containers |
| `deploy/ccaas/apps/myapp.json` | `ccaas/apps/<name>.json` | what the application may ask for |
| `deploy/env.example` | `env.example` | the list of secrets, without values |
| `deploy/ccaas/seccomp-ccaas.json`, `deploy/ccaas/apparmor-ccaas` | `ccaas/` | the sandbox around each run (see "The sandbox on the server") |

Check: `.gitignore` contains a line `.env`.

## Step 2. Describe the application

Edit `ccaas/apps/<name>.json`. Use the application's own name for `<name>` and for
`"name"` (small letters, digits, `. _ -`).

```jsonc
{
  "name": "myapp",
  "title": "My application",
  "domain": ["myapp"],                  // who may call: the compose service name of the application
  "requests": {                         // every kind of call the application makes, by name
    "answer": {
      "credit": 1,                      // the price of one call, in the application's credit ($myapp), charged to the end user
      "model": "claude-haiku-5-5",      // the model it always runs on; another model is another request
      "systemPrompt": "…",              // what the request is and how the reply must be shaped
      "tools": [],                      // the tools the agent may use; [] means none
      "subAgents": false,
      "effort": "low",                  // optional: how hard the model thinks (low, medium, high, xhigh, max); less is faster
      "limits": { "modelCalls": 3, "costUsd": 0.02, "minutes": 2 },  // a run past a limit is stopped
      "network": { "allow": [] },       // what a run may reach besides the model; nothing here
      "input": {                        // the format of the call's input, checked by CCaaS before anything runs
        "type": "object",
        "required": ["question"],
        "additionalProperties": false,
        "properties": { "question": { "type": "string", "minLength": 1, "maxLength": 2000 } }
      },
      "text": false                     // the call carries its input only, no free text
    }
  }
}
```

- `domain`: the compose service name of the application (`myapp` in the template).
  CCaaS then accepts the key only from that container. A call with the right key from
  anywhere else is refused. CCaaS looks the name up in Docker's network the way any
  container does, so a service name, a container name or a network alias all work, and
  a name that several containers carry in the network lets in each of them. Give the
  service the application's own name, never a general one such as `app` or `web`:
  where several applications share one CCaaS network, two of them with the same service
  name would let each other's calls in (the key is still checked).
- `requests`: one entry for each kind of work the application hands over. A call that
  names a request that is not here is refused. Give every request a `systemPrompt` that
  says what comes in and what must go out, the smallest set of `tools` that does the
  work, and `limits`.
- `input`: describe the fields of every request. A call that does not fit is then
  refused (`400 invalid_input`, naming the field) before it runs or costs anything, so
  a bug in the application cannot spend its users' credit on malformed requests. The
  words that may be used are in [API.md, The format of a request](API.md#the-format-of-a-request).
  `systemPrompt` is for the agent; `input` is what CCaaS checks.
- `network`: a run reaches nothing but the model unless its request lists it. List only
  what the work needs (`"allow": ["api.github.com"]`). A container of the application's
  own (a database, an API) is a private address: list it by its exact service name and
  port (`"db:5432"`). `"publicInternet": true` opens every public site on ports 80 and
  443; use it only when the work is browsing. See [API.md, The sandbox](API.md#the-sandbox).
- The full list of settings is in [API.md, Applications](API.md#applications).

Check, before anything is started:

```bash
docker run --rm -v "$PWD/ccaas/apps:/apps:ro" ghcr.io/dreamc0der-ai/ccaas:0.6 node /opt/ccaas/server.js check-apps
```

It prints `ok` for each file and ends with status 0, or says what is wrong with which
setting. A line "no key yet" is expected here.

## Step 3. Fit the compose file

In `compose.yaml`:

1. Replace the `myapp` service with the application's own service, named after the
   application (the name in `domain`). Keep its two environment lines (`CCAAS_URL`,
   `CCAAS_KEY`) and its `depends_on`. These two names are what the template uses: the
   application may read other names, but then change them here and in its code together.
   `CCAAS_URL` ends with `/api/v1`, so a call is `POST {CCAAS_URL}/tasks`.
2. In the `ccaas` service, the key variable must carry the application's name:
   `CCAAS_APP_KEY_<NAME>`, the name in capitals with `_` for every other sign
   (`myapp` gives `CCAAS_APP_KEY_MYAPP`, `my-app` gives `CCAAS_APP_KEY_MY_APP`).
3. Pin the image to the version you test with (`:0.6`, or `:0.6.0` for one exact build).
   Do not deploy `:latest`.

## Step 4. Make the secrets

```bash
cp env.example .env
```

Fill `.env`: `CCAAS_APP_KEY` and `CCAAS_TOKEN` each with the output of
`openssl rand -hex 32`. Leave `ANTHROPIC_API_KEY` for the owner.

The key is the same value in both containers: the application sends it, CCaaS accepts
it. CCaaS keeps only its hash. To change the key later, change `.env` and start both
containers again.

## Step 5. Call CCaaS from the application

One call does a piece of work:

```
POST {CCAAS_URL}/tasks
Authorization: Bearer {CCAAS_KEY}
Content-Type: application/json

{
  "request": "answer",            // one of the requests in the application's file
  "userToken": "u-48213",         // the application's own id for the end user; their credit is charged
  "trackId": "order-2026-000123", // the application's name for this piece of work; the reply carries it
  "input": { "question": "…" }    // the request itself, any JSON; or "text": "…"
}
```

The reply, when the work is done (`200`):

```jsonc
{ "ok": true, "trackId": "order-2026-000123", "request": "answer",
  "result": "…",                  // the agent's answer
  "charged": 1, "creditLeft": 9 }
```

What the application must handle:

| Answer | Meaning | What to do |
| --- | --- | --- |
| `200` with `ok: true` | done | use `result`; `blocked`, when present, lists sites the sandbox refused |
| `400 invalid_input` | the input does not fit the request's format; the message names the field | fix the call; nothing was charged |
| `400 model_fixed`, `invalid_track_id`, `invalid_user_token` | the call is malformed | fix the call; nothing was charged |
| `429 daily_cap_reached` | the application's runs have cost its daily cap today (set by the owner) | tell the user to come back tomorrow; `resetsAt` says when |
| `402 quota_exceeded` | this end user has too little credit | tell the user; see [Credit for the end users](#credit-for-the-end-users) |
| `403 request_not_allowed` | the request is not in the application's file | fix the call or the file |
| `403 domain_not_allowed` | the call did not come from a place in `domain`; the message names the address | fix `domain` in the file |
| `403 application_disabled` | the application is switched off (or its file or key is missing) | see the CCaaS start log |
| `401` | wrong key | the two containers do not have the same key |
| `409 track_id_taken` | this track-id was started by another end user | use track-ids per user, such as `<userToken>.<conversation>` |
| `409 over_limit` | the run reached a limit of its request and was stopped; **charged** | raise the limit, or shape the request so it needs less |
| `504 turn_timed_out` | the run took longer than the server's time limit; **charged** | the same |
| `502 turn_failed` | the run failed; nothing was charged | try again or report |
| `429 queue_full` | too many requests are waiting | try again later |
| `503 server_stopping` | CCaaS is restarting; nothing was charged | try again in a minute |
| `503 api_key_required` | CCaaS runs on a subscription login and test mode is off | the owner sets `ANTHROPIC_API_KEY` (or test mode, for a trial) |
| `503 sandbox_unavailable` | the sandbox cannot start on this machine | the owner fixes the machine (step 6) |

The `Charged` column of [API.md, Outcomes](API.md#outcomes) is the full list.

The same `trackId` sent again continues that conversation; a new `trackId` starts a new
one, and `"fresh": true` starts an existing one over. A track-id belongs to the end user
who first used it (`409 track_id_taken` for anyone else), so make them per user.
`"wait": false` answers at once with `202`, and `GET {CCAAS_URL}/tasks/{trackId}`
reads the result later; `GET {CCAAS_URL}/sessions/{sessionId}/events` with
`Accept: text/event-stream` shows the run as it goes. Everything else is in [API.md, Tasks by track-id](API.md#tasks-by-track-id).

## Step 6. Start and check

### The sandbox on the server

Each run of the application runs in a sandbox of its own. On a Linux server with
AppArmor (Ubuntu, Debian) the server needs the AppArmor profile `ccaas-sandbox` once,
before the first start; it stays across reboots:

```bash
sudo cp ccaas/apparmor-ccaas /etc/apparmor.d/ccaas-sandbox
sudo apparmor_parser -r -W /etc/apparmor.d/ccaas-sandbox
```

Check: `sudo aa-status | grep ccaas-sandbox` shows it. Where Docker has no AppArmor
(`docker info` lists no `apparmor` under Security Options), skip this and remove the
line `apparmor=ccaas-sandbox` from `compose.yaml`.

```bash
docker compose up -d --wait
```

Checks, in this order:

```bash
docker compose logs ccaas | grep "Application file"
```

must show `Application file <name>.json (<name>): registered`. A line with `NOT USED`
says what is wrong with the file or the key.

```bash
docker compose logs ccaas | grep "Sandbox:"
```

must show `Sandbox: on`. `Sandbox: OFF` says what is missing; until it is fixed, the
application's requests are refused with `503 sandbox_unavailable`.

```bash
docker compose exec myapp sh -c 'curl -sS -H "Authorization: Bearer $CCAAS_KEY" "$CCAAS_URL/whoami"'
```

must answer with `"application":"<name>"`. (Use the application's own HTTP client if its
image has no `curl`.)

**The Claude credential.** With `ANTHROPIC_API_KEY` in `.env` there is nothing more to
do. Without it, the owner logs Claude Code in once, by hand, and the login stays in a
volume:

```bash
docker compose exec -u 0 ccaas /opt/ccaas/claude-login.sh auth login
```

A Claude subscription login is for the owner's own use only. An application that serves
other people needs an API key. That is why the template sets `CCAAS_TEST_MODE=0`:
without `ANTHROPIC_API_KEY`, application requests are refused with `503
api_key_required`. To try the deployment on a subscription login first, set
`CCAAS_TEST_MODE=1` in `.env`; the console then shows "Test mode" until it is set back.

**Credit.** Every end user starts with zero credit, so the first real call answers
`402 quota_exceeded` until that user has credit (see
[Credit for the end users](#credit-for-the-end-users)). For the check, the owner tops a
test user up in the console (<http://localhost:8787>, login with `CCAAS_TOKEN`) or with
the owner's token:

```bash
docker compose exec ccaas sh -c 'curl -sS -X POST -H "Authorization: Bearer $CCAAS_TOKEN" -H "Content-Type: application/json" -d "{\"application\":\"myapp\",\"userToken\":\"test-user\",\"credits\":10}" http://127.0.0.1:8787/api/v1/quotas'
```

The application's key cannot top up credit; only the owner's token can.

Last check, one real call from the application's container (it costs one request):

```bash
docker compose exec myapp sh -c 'curl -sS -X POST -H "Authorization: Bearer $CCAAS_KEY" -H "Content-Type: application/json" -d "{\"request\":\"answer\",\"userToken\":\"test-user\",\"trackId\":\"deploy-check-1\",\"input\":{\"question\":\"Say hello.\"}}" "$CCAAS_URL/tasks"'
```

must answer `"ok":true` with a `result`.

## Credit for the end users

**A new application keeps its users' balances itself**, as the chat demo does: it has its own
ledger and prices, its calls name a task and no user, and CCaaS knows the application only.
The owner says so once: `./ccaas balances <application> application`. See
[API.md](API.md#an-application-that-keeps-the-balances-itself). The rest of this section is
for an application whose balances are still in CCaaS.

There CCaaS counts credit for each end user (`userToken`) of the application and never adds
any by itself. There are three ways to give it, and an application may use several:

- **The owner tops up by hand**, in the console (the application, then 设置) or with
  `POST /quotas` and the owner's token. Enough for a trial with a few known users.
- **The application sells credit.** The owner makes the application's top-up key once
  (`POST /applications/<name>/topup-key` with the owner's token, or in the console under
  the application's settings); it is shown once and goes into the application's `.env`
  (for example `CCAAS_TOPUP_KEY`), never into the browser. After the payment provider
  confirms a payment to the application's server, that server calls
  `POST {CCAAS_URL}/quotas` with the top-up key and
  `{ "userToken", "credits", "paymentId" }`. A payment id counts once, so the call can be
  sent again safely. The top-up key can do nothing else.
- **A welcome gift**: the same call at sign-up, with a payment id of the application's
  own making such as `welcome:<userToken>`, so it counts once per user.

The application's key may read a user's balance to show it:
`GET {CCAAS_URL}/quotas?userToken=<userToken>` answers `available`.

## Changing things later

| To change | Do |
| --- | --- |
| a request, a price, a limit, a model | edit `ccaas/apps/<name>.json`, run the check of step 2, then have it read again (`POST /applications/reload`, API.md) or `docker compose restart ccaas` |
| the key | new value in `.env`, then `docker compose up -d` |
| the CCaaS version | new tag in `compose.yaml`, then `docker compose up -d`; credit and records stay in the volumes |
| switch the application off | `"enabled": false` in the file, restart |

If the file is taken away, CCaaS switches the application off at the next start and
keeps its users' credit. A file that is wrong is not used, and what was registered from
it before stays in force. If the key is taken away, the application is switched off
until it has a key again.

To have the server take new versions by itself, from signed releases, with a backup and a
way back, use [the updater](../deploy/updater/README.md).

## Backups and restarts

CCaaS backs up its data every night to the `ccaas-backups` volume and keeps the last 7.
They hold no
tasks: what your users sent and got back is the application's to keep. A backup made by
hand is kept for 30 days at most. Copy that volume off the machine now and then. To make one or put one back:

```bash
docker compose exec ccaas sh -c 'curl -sS -X POST -H "Authorization: Bearer $CCAAS_TOKEN" http://127.0.0.1:8787/api/v1/backups'
```

```bash
docker compose exec ccaas ls -l /backups
```

```bash
docker compose stop ccaas
```

```bash
docker compose run --rm --no-deps -u ccaas --entrypoint /opt/ccaas/restore.sh ccaas ccaas-auto-2026-12-14T03-00-00Z.tar.gz
```

```bash
docker compose start ccaas
```

The restore first saves the data it replaces as a new backup, so it can be undone. Tasks are
in neither: after a restore, results your application had not read yet are gone, and a
track-id used again starts a new conversation.

On `docker compose restart` or a new version, CCaaS stops taking new runs (`503
server_stopping`; the application may retry), lets the running ones finish for up to 100
seconds, then stops.

## What lives where

| Thing | Where | Committed? |
| --- | --- | --- |
| what the application may ask for | `ccaas/apps/<name>.json` | yes |
| the application's key, the owner's token, the Claude credential | `.env` | never |
| credit, the record of runs, tasks, the Claude Code login | Docker volumes `ccaas-data`, `ccaas-spaces`, … | no |
| nightly backups of `ccaas-data` | Docker volume `ccaas-backups` | no; copy them off the machine |

The published image contains the CCaaS server and Claude Code and nothing else: no
login, no key, no data.

## Joining a CCaaS that already runs

On a machine where the owner already runs CCaaS (with its own compose project, for
example in `/opt/ccaas`, and an HTTPS proxy in front), an application does not start a
second CCaaS. It runs in a compose project of its own and joins the CCaaS network.

What the application's repository holds:

1. `compose.yaml` with the application's service only, joined to the CCaaS network:

   ```yaml
   services:
     myapp:                            # the application's own name: unique in the CCaaS network
       build: .                        # or image: <the application's published image>
       restart: unless-stopped
       environment:
         CCAAS_URL: http://ccaas:8787/api/v1
         CCAAS_KEY: ${CCAAS_APP_KEY:?put CCAAS_APP_KEY in .env}
       networks: [ccaas]
       # no ports: the proxy on the CCaaS network reaches the application by its name

   networks:
     ccaas:
       name: ${CCAAS_NETWORK:-ccaas_default}   # the network of the CCaaS compose project
       external: true
   ```

2. `ccaas/apps/<name>.json`, written as in step 2. In `domain` put the application's
   service name (`myapp` above): CCaaS then takes the key only from that container.
   Other applications are in the same network, so the name must be the application's
   own: two services of the same name would let each other's calls in.
3. `env.example` with `CCAAS_APP_KEY=` (and `CCAAS_TOPUP_KEY=` if it sells credit).
4. A short note for the owner: the application's name, its service name and the port it
   listens on, the public address it should have, and what one credit should be worth
   in dollars (the owner sets it with `PUT /applications/<name>/credit-rate`; it is not part of
   the application file).

Check `ccaas/apps/<name>.json` with the `check-apps` command of step 2.

What the owner does on the machine (the application's agent hands this over and does
not do it itself):

1. Copies `ccaas/apps/<name>.json` into the folder the running CCaaS mounts as `/apps`.
2. Makes the key (`openssl rand -hex 32`) and gives it to CCaaS: a line
   `CCAAS_APP_KEY_<NAME>: ${CCAAS_APP_KEY_<NAME>}` in the `environment` of the `ccaas`
   service and the value in its `.env`, then `docker compose up -d ccaas`. (Running
   requests of other applications get up to 100 s to finish first.) The start log must
   show `Application file <name>.json (<name>): registered`.
3. Puts the same key into the application's `.env` as `CCAAS_APP_KEY`, and starts it:
   `docker compose up -d` in the application's folder.
4. Adds the public address to the proxy, pointing at the application's service name on
   the CCaaS network (for Caddy: a block `<address> { reverse_proxy <service name>:<port> }`),
   and reloads the proxy.
5. Runs the checks of step 6 (`whoami` from the application's container, one real call
   for a topped-up test user), and makes the top-up key if the application sells credit.

Later changes to the application file are the owner's too: copy the new file, then
`docker compose restart ccaas`.

### Trying it on your own machine first

The application's compose file has no CCaaS in it, so start one the same way the server
does, under the same network name:

1. Clone the CCaaS repository and start it there (`./ccaas up`, see its README). Its
   compose project is `ccaas`, so its network is `ccaas_default`, as on the server.
2. Register the application file there: `./ccaas add-app <path to ccaas/apps/<name>.json>`.
   It prints the application's key once; put it in the application's `.env` as
   `CCAAS_APP_KEY`. After a change to the file, `./ccaas set-app <name> <file>`.
3. Start the application with its own `compose.yaml`. It joins `ccaas_default`
   (`CCAAS_NETWORK` names another network). To open its page on this machine, add a
   `ports` line in a `compose.override.yaml` that is not committed.
4. Claude: an `ANTHROPIC_API_KEY`, or the owner's subscription login with
   `CCAAS_TEST_MODE=1` (see [The Claude credential](API.md#tasks-by-track-id)).

On a Mac the sandbox works under Colima, the way the CCaaS README sets Docker up:
`./ccaas up` loads its AppArmor profile into Colima's machine. Docker Desktop has not
been tried. Where the sandbox cannot start, test mode lets the requests run without
it, which is for trying only; `GET /status` says which is the case (`sandbox`).

## A server on the internet

The template publishes only the console, and only on the machine itself (`127.0.0.1`).
Keep it that way and reach the console through an SSH tunnel, or put HTTPS in front
before opening it. End users talk to the application, never to CCaaS.

If a proxy such as Caddy sits in front of CCaaS, list its address in
`CCAAS_TRUSTED_PROXIES`. Only from those addresses is `X-Forwarded-For` believed when an
application's domain is checked; from anyone else it is ignored and the log says so.
When the console's address is public and an application's `domain` allows any address
(`*`) or a wide range, the log and the console's System page show a warning.
