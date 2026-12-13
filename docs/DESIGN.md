# CCaaS: the new definition (proposal)

Status: **proposal, nothing in this document is built yet.** It renames the parts of
CCaaS and adds three of them: an application registry, a quota manager and a dispatch
manager. The places where I had to guess what was meant are marked **Proposed reading**
and collected as questions at the end.

## What CCaaS is

CCaaS takes requests from registered applications, checks that each request is one the
application is allowed to make and that the caller has credit left for it, and hands it
to a model backend. Every request carries the caller's track-id, and the reply carries
the same one.

Claude Code is no longer the centre of the picture. It is one backend among several,
used for testing on this Mac because it runs on the subscription login and costs
nothing extra. The Claude API, the Gemini API and the ChatGPT API are the other
backends, added later.

## The parts and their names

```mermaid
flowchart TD
    P["Your programs on the Mac<br/>(for example the BaZi program)"]
    W["Owner console<br/>(the web page)"]

    subgraph CCaaS["CCaaS (one Docker container today)"]
        A["API<br/>checks the user token"]
        R["Application registry<br/>application domain, allowed models,<br/>allowed requests, credit per request"]
        Q["Quota manager<br/>credit left per application per user token"]
        D["Dispatch manager<br/>tracks tasks by track-id, queues them,<br/>picks a backend, holds the provider credentials"]
        B1["Claude Code backend<br/>(local testing, subscription login)"]
        B2["Claude API backend<br/>(later)"]
        B3["Gemini API backend<br/>(later)"]
        B4["ChatGPT API backend<br/>(later)"]
    end

    P -- "request + user token + track-id" --> A
    W --> A
    A -- "1. is this request defined?" --> R
    A -- "2. is there credit for it?" --> Q
    A -- "3. run it" --> D
    D -- "4. charge or give back the credit" --> Q
    D --> B1
    D --> B2
    D --> B3
    D --> B4
```

| Part | What it does |
| --- | --- |
| **API** | The one door. Checks the user token and passes the request on. `/api/v1` as today. |
| **Application registry** | The list of applications that may call CCaaS. For each one: its application domain, the models it may use, the requests it may make and the credit each request costs. A call that is not in the registry is refused before anything runs. |
| **Quota manager** | Keeps how much credit is left for each application and user token, and the record of what was spent. Counts requests, never tokens. |
| **Dispatch manager** | Keeps every task from the moment it is accepted to its reply: track-id, state, queue, how many run at once. Chooses the backend for the task's model and calls it. Holds the credentials of every provider. |
| **Backend** | One way of reaching a model. Each backend does the same job for the dispatch manager: take a task, return a result and what it really cost. |
| **Owner console** | The web page that exists today. It is your tool for looking inside: tasks, the registry, quotas, and the chat with Claude Code for debugging. |

### Old names and new names

| In the old diagram | In this definition |
| --- | --- |
| CCaaS server | **API** plus the three new parts. "CCaaS" is the name of the whole thing, not of one box. |
| Claude Code turns | **Claude Code backend**, one of the dispatch manager's backends. |
| Middleware | Disappears as a part of its own. Holding credentials is the **dispatch manager's** job. For the Claude Code backend it still works the way it does now (a small gateway inside the container keeps the login out of Claude Code's reach), but that is a detail of that backend. |
| Client token | **User token**. |
| Task (a session found by its track-id) | **Task**, a record of the dispatch manager. A Claude Code session is how one backend keeps the conversation. |

## 1. Application registry

An application is one of your programs. It is registered once, by you, with the owner
token. Example:

```jsonc
{
  "domain": "bazi",                       // the application domain
  "title": "BaZi fortune telling",
  "models": ["claude-haiku-5-5", "claude-fable-5-2"],   // allowed models; the first is the default
  "requests": {                           // allowed requests
    "reading":  { "credit": 5, "systemPrompt": "Each request is a birth time. Reply with the reading as JSON." },
    "followup": { "credit": 1 }
  }
}
```

A call then names the application and the request:

```jsonc
POST /api/v1/tasks
{ "application": "bazi", "request": "reading", "trackId": "bazi-2026-000123",
  "input": { "birth": "1990-05-17T08:30", "sex": "f" } }
```

Rules:

- **Undefined calls are blocked.** An unknown application, a request that is not in its
  list, or a model that is not in its list is refused with `403` and a code that says
  which of the three it was. Nothing is queued and no credit is taken.
- **The registry decides how a request runs, not the caller.** The system prompt and the
  permission settings come from the registered request. The caller may choose a model,
  but only from the allowed list. Today a caller can send any `systemPrompt`, `model`
  and `permissionMode`; that ends for tasks.
- **Credit is per request.** Each registered request has one price in credits. A
  request that continues an earlier track-id costs its price again. Tokens do not
  enter into it.
- Applications are added, changed and switched off through `/api/v1/applications`
  (owner token only) and a page in the owner console.

**Proposed reading of "application domain":** the short unique name of the application
(`bazi`), which is also the name space its requests and track-ids live in. I did not
read it as an internet address the calls must come from.

## 2. Quota manager

The quota manager keeps one number for each pair of application and user token: the
credit that is left. It also keeps a ledger, one line per request: when, application,
user token, request, track-id, credits, and whether they were kept or given back.

How a request is charged:

1. When the request is accepted, its credit is set aside. Five requests arriving at
   the same moment therefore cannot spend more than is there.
2. When the request finishes well, the credit is spent.
3. When it fails, is stopped or times out, the credit is given back.

When there is not enough credit, the call is refused at once with `402 quota_exceeded`,
and the answer says how much is left and how much the request costs. It is not queued.

You set and top up quotas with the owner token (`/api/v1/quotas` and a console page).
A pair with no quota set has zero credit, so a new user token can do nothing in an
application until you give it some.

The record of tokens and dollars that exists today stays, as the dispatch manager's
record of what each backend really cost. It is for you to compare cost with credit; it
plays no part in the quota.

**Proposed reading of "user token":** the token CCaaS gives to whoever calls it, which
is today's client token under a new name. One user token may be used with several
applications and has a separate quota in each. For now all tokens are yours.

**Proposed for the start:** a quota is a plain balance that goes down until you top it
up. A balance that refills each day or month can be added later without changing the
rest.

## 3. Dispatch manager

It replaces "Claude Code turns" and "Middleware" as ideas. It has three jobs.

**Tracking tasks.** A task is one track-id of one application and one user token. The
dispatch manager records every request made on it and its state: accepted, waiting,
running, then completed, failed, stopped or timed out. The track-id rule stays as it
is now: the same track-id continues the conversation, a new one starts with nothing,
`fresh: true` starts over. One change: a track-id now belongs to an application and a
user token together, so two applications may use the same track-id without meeting.

**Dispatching.** The model decides the backend. Each model name is mapped to one
backend in the settings, so moving Claude models from the Claude Code backend (testing)
to the Claude API backend (real use) is one setting and no application has to change.
The limit of 5 at once and the queue stay, and become a limit per backend, because an
API backend can carry far more at once than Claude Code in one container.

**Holding credentials.** The subscription login and, later, the API keys of each
provider are kept by the dispatch manager and are never given to a caller or to the
code a backend runs.

What every backend must do:

| | |
| --- | --- |
| Takes | the task's system prompt, the conversation so far, the new request, the model |
| Returns | the result text, any files, and the real cost (tokens, dollars where known) |
| Says about itself | which models it serves, whether it can use tools and files, how many it can run at once |

The backends differ in one important way. **Claude Code is an agent**: it has a working
folder, can run tools and write files, and remembers the conversation itself. **The
three APIs are plain model calls**: text or JSON in, text or JSON out. So that a
request behaves the same on every backend:

- A registered request is a plain model call unless it is marked `"agent": true`.
- For plain requests the dispatch manager keeps the conversation itself and sends it
  along each time, on every backend. On the Claude Code backend such a request runs
  with tools switched off.
- A request marked `"agent": true` can only run on a backend that is an agent, which
  for now is Claude Code alone.

A reminder that follows from Anthropic's terms: the subscription login is for your own
use. Requests made for other people have to go through an API backend with an API key.
The design above fits that: Claude Code backend for your tests, API backends for real
users.

## What happens to the things that exist today

| Today | In the new definition |
| --- | --- |
| `POST /api/v1/tasks` with `trackId`, 5 at once, the queue | Stays, as the dispatch manager's door. It gains `application` and `request` and loses the caller's free choice of system prompt and permission mode. |
| Client tokens, and a separate Linux user and folder for each | Become user tokens. The separate folders stay, as part of the Claude Code backend. |
| Running `claude -p` as another Linux user | The Claude Code backend. |
| The credential gateway on port 8788 | The credential part of the Claude Code backend, under the dispatch manager. |
| The usage record (tokens, dollars per day) | Stays as the real-cost record. The credit ledger is new and separate. |
| The web chat page, sessions, files, tool approvals | The owner console. It talks to the Claude Code backend directly and is outside the registry and the quotas, because it is your own debugging tool and works with the owner token only. |

**Proposed:** every call to `/tasks` must name a registered application, also when it
is made with the owner token. The chat in the console is the one way around the
registry, and only you can use it.

## Build order

Each step is its own pull request with its own tests, and the container keeps working
after each one.

1. **Application registry.** Storing applications, the owner's calls to manage them,
   and the check at `/tasks`. From here on undefined calls are blocked.
2. **Quota manager.** Balances, setting aside and settling credit, the ledger,
   `402 quota_exceeded`, the owner's calls to set quotas.
3. **Dispatch manager.** Task records of its own, the backend contract, and today's
   Claude Code code moved behind that contract. Nothing changes for callers.
4. **The first API backend**, the Claude API, with plain requests and conversations
   kept by the dispatch manager. Then Gemini and ChatGPT, one pull request each.
5. **Console pages** for applications, quotas and tasks.

## Questions that would change the design

1. **User token.** Is it the token CCaaS gives each caller (today's client token), with
   one quota per application and token? Or does each program have end users of its own
   whom CCaaS should count separately?
2. **Application domain.** Is it the application's name and name space, as read above,
   or an internet address that calls must come from?
3. **Plain calls or agent.** Do your programs' requests need Claude Code's agent
   abilities (tools, files, a working folder), or only a model's answer? The proposal
   makes plain calls the rule and agent requests the exception that only Claude Code
   can serve.
4. **Quota.** A balance you top up by hand, or one that refills each day or month?
