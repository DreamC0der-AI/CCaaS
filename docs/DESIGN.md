# CCaaS: the new definition (proposal)

Status: **agreed by the owner on 2026-12-13. Steps 1 to 4 of the build order are
built**: the application registry, the quota manager, the dispatch manager with
Claude Code as its one backend (see [API.md](API.md#applications)), and the console in
the web page. The API backends and payment are not yet. Second version, with the
owner's answers of 2026-12-13 worked in: end users are counted per program, the
application domain is a filter on where calls come from, requests are agent runs,
quota is topped up by hand for now with payment later, and API cost is simulated from
the first day.

## What CCaaS is

CCaaS takes requests from registered applications. For each request it checks that it
comes from where the application is registered, that it is a request the application
is allowed to make, and that the end user has credit left for it. Then it hands the
request to an agent backend, keeps the run inside fixed limits, and returns the reply
with the caller's track-id.

Claude Code is not the centre of the picture. It is one backend, used with the
subscription login for testing on this Mac. The Claude API, the Gemini API and the
ChatGPT API are the backends for real use, added later.

## The parts and their names

```mermaid
flowchart TD
    P["Your programs<br/>(for example the BaZi program)<br/>each with its own end users"]
    W["Owner console<br/>(the web page)"]

    subgraph CCaaS["CCaaS (one Docker container today)"]
        A["API<br/>checks the application key"]
        R["Application registry<br/>application domain, allowed models,<br/>allowed requests, credit and limits per request"]
        Q["Quota manager<br/>credit left per application per user token"]
        D["Dispatch manager<br/>tracks tasks by track-id, queues them, picks a backend,<br/>holds the provider credentials, counts and caps the cost"]
        B1["Claude Code backend<br/>(subscription login: testing)"]
        B2["Claude API backend<br/>(later)"]
        B3["Gemini API backend<br/>(later)"]
        B4["ChatGPT API backend<br/>(later)"]
    end

    P -- "request + user token + track-id" --> A
    W --> A
    A -- "1. from an allowed place? a defined request?" --> R
    A -- "2. credit for this user?" --> Q
    A -- "3. run it" --> D
    D -- "4. spend or give back the credit" --> Q
    D --> B1
    D --> B2
    D --> B3
    D --> B4
```

| Part | What it does |
| --- | --- |
| **API** | The one door, `/api/v1` as today. Checks the application key and passes the request on. |
| **Application registry** | The list of applications that may call CCaaS. For each one: its application domain (where its calls may come from), the models it may use, the requests it may make, and for each request its price in credits and its limits. A call that does not fit is refused before anything runs. |
| **Quota manager** | Keeps the credit left for each end user of each application, and the ledger of top-ups and spending. Counts requests, never tokens. |
| **Dispatch manager** | Keeps every task from acceptance to reply: track-id, state, queue. Chooses the backend for the task's model, holds the credentials of every provider, counts what each run really costs at API prices, and stops a run that passes its limits. |
| **Backend** | One way of running an agent on a model. |
| **Owner console** | The web page that exists today: your tool for looking inside. |

### Old names and new names

| In the old diagram | In this definition |
| --- | --- |
| CCaaS server | **API** plus the three new parts. "CCaaS" names the whole thing, not one box. |
| Claude Code turns | **Claude Code backend**, one of the dispatch manager's backends. |
| Middleware | No longer a part of its own. Holding credentials and watching the model calls is the **dispatch manager's** job. The small gateway inside the container stays as the tool it does that with. |
| Client token | **Application key**: it says which program is calling. |
| (new) | **User token**: it says which end user of that program the request is for. |

## 1. Application registry

An application is one of your programs. You register it once, with the owner token:

```jsonc
{
  "name": "bazi",
  "title": "BaZi fortune telling",
  "domain": ["172.16.0.0/12"],            // local use: IP addresses. Deployed: ["bazi.example.com"]
  "requests": {                           // allowed requests
    "reading": {
      "credit": 12,                       // the price of one call, in the application's credit ($bazi)
      "model": "claude-haiku-5-5",        // the model it always runs on; another model is another request
      "systemPrompt": "Each request is a birth time. Reply with the reading as JSON.",
      "tools": ["Read", "Write", "WebSearch"],   // what the agent may use; nothing else
      "subAgents": false,
      "limits": { "modelCalls": 15, "costUsd": 0.12, "minutes": 5 }
    },
    "followup": { "credit": 2, "model": "claude-haiku-5-5", "tools": [], "limits": { "modelCalls": 3, "costUsd": 0.02, "minutes": 1 } }
  }
}
```

A call names the application's request and the end user:

```jsonc
POST /api/v1/tasks          Authorization: Bearer <application key of bazi>
{ "request": "reading", "userToken": "u-48213", "trackId": "bazi-2026-000123",
  "input": { "birth": "1990-05-17T08:30", "sex": "f" } }
```

Rules:

- **Undefined calls are blocked.** A wrong place of origin, an unknown request or a
  model outside the list is refused with `403` and a code saying which it was. Nothing
  is queued and no credit is taken.
- **The registry decides how a request runs, not the caller.** System prompt, tools and
  limits come from the registered request. The caller may only pick a model from the
  allowed list. Today a caller can send any system prompt, model and permission mode;
  that ends for tasks.
- **Credit is per request.** Each registered request has one price. A request that
  continues an earlier track-id costs its price again.

### Where an application is defined

A deployed application is defined by a file in its own repository, registered when
CCaaS starts (see [DEPLOY.md](DEPLOY.md)). The file is the source of truth: the console
shows such an application, tops up its users and shows its costs, and does not edit it.
Applications made in the console remain, for trying things out.

### The application domain

It is the filter on where an application's calls may come from.

- **Local use: IP addresses.** The address the call arrives from must be in the list.
- **Deployed: a domain name.** For a call from a web page, the browser's `Origin` must
  be that domain. For a call from a server, the address it arrives from must be one the
  domain name points to.

Two honest limits of this filter, and what the design does about them:

- A program that is not a browser can write any `Origin` it likes, and addresses can be
  shared. So the domain is a filter, not a proof of identity. The **application key**
  stays as the proof: a call needs both the right key and the right place.
- On this Mac, the container sits behind Docker, and calls from every program on the
  Mac arrive from one address of Docker's own network (checked: `172.19.0.1` in a test
  container). So locally the filter can only say "from this Mac" (register
  `172.16.0.0/12`), and the application key tells the programs apart.

## 2. Quota manager

**Each program has its own end users, and quota is counted per end user.** The program
knows its users; CCaaS does not need their names. With each request the program sends a
**user token**: any fixed id the program gives that user. The quota manager keeps one
balance for each pair of application and user token.

Balances, the ledger and the record of runs are kept in a SQLite database
(`<data>/ccaas.db`, see `server/src/db.ts`); a balance and its ledger line are written
in one transaction. SQLite is enough for one container serving a few applications;
Postgres can take its place behind the same file later.

The ledger has one line for everything that changes or tries a balance: a top-up (by
hand now, with a `source` field so that a payment can be the source later), credit
spent, credit given back, and a request refused for lack of credit.

How a request is charged:

1. When the request is accepted, its credit is set aside, so several requests of one
   user arriving together cannot spend more than is there.
2. When it finishes well, the credit is spent.
3. When it fails, is stopped, times out or hits a limit, the credit is given back.
4. When the caller deletes the task while the request runs, the credit is spent, so
   that reading the answer as it comes and then deleting the task is not free.

With too little credit the call is refused at once with `402 quota_exceeded`, with what
is left and what the request costs. A user token with no top-up has zero credit.

**Now:** you top up by hand, with the owner token or in the console.
**Later:** a payment provider's confirmation writes the same kind of top-up line.
Nothing else in the design changes when payment arrives.

One thing follows from the program naming its own users: CCaaS trusts the program to
say truthfully which user a request is for. That is right while the programs are yours.

## 3. Dispatch manager

It replaces "Claude Code turns" and "Middleware" as ideas. It has four jobs.

**Tracking tasks.** A task is one track-id of one application. The dispatch manager
records each request made on it, the user token it was for, and its state: accepted,
waiting, running, then completed, failed, stopped, timed out or over its limit. The
track-id rule stays: the same track-id continues, a new one starts with nothing,
`fresh: true` starts over.

**Dispatching.** The model decides the backend. Each model name is mapped to a backend
in the settings, so moving Claude models from the subscription login to an API key is
one setting and no application changes. The limit of 5 at once and the queue stay, and
become a limit per backend.

**Holding credentials.** The subscription login and, later, each provider's API key
stay with the dispatch manager. Neither the caller nor the agent ever gets them.

**Counting and capping cost.** Described in the next two sections.

### Do the APIs support agents?

Yes, but not ready-made. An API gives **tool calling**: the model answers "run this
tool with these inputs", the program runs it and sends the result back, and this
repeats until the model gives its final answer. That loop, plus the tools, is the
agent. Claude Code is such a loop, already written. Every model call in the loop is
billed, which is why an agent's cost varies so much from run to run.

What that means for the backends:

| Backend | How it is an agent |
| --- | --- |
| Claude Code, subscription login | Claude Code as it runs today. For your tests only. |
| Claude API | The same Claude Code, given an API key instead of the login. The agent behaves exactly as in your tests; only the bill changes. The container can already do this. |
| Gemini API, ChatGPT API | Claude Code does not serve these models. Two ways: use each provider's own agent tool, or write one small agent loop of our own in the dispatch manager that works with any API. I lean to our own loop, because then the tools and the limits are the same for every model. To be decided when we reach that step, after trying both. |

### Keeping a run from spending more than expected

A fixed price per call only works if the cost of a call has a ceiling. Four layers,
the last one being the one that cannot be talked around:

1. **Sub-agents off.** Starting a sub-agent is a tool like any other. A registered
   request gets only the tools on its list, and the sub-agent tool is not given unless
   the request says `"subAgents": true`. Claude Code has switches for exactly this
   (`--tools`, `--disallowedTools`).
2. **Only the listed tools.** No web search, no shell, no file writing unless the
   request lists them. Fewer tools means fewer and shorter loops.
3. **Limits per request**, set in the registry: number of model calls, simulated cost,
   minutes. Claude Code is also started with its own budget stop (`--max-budget-usd`).
4. **The hard stop at the gateway.** Every model call of a run, including any made by
   a sub-agent, already passes through the dispatch manager's gateway with a key that
   belongs to that one run. The gateway will count the calls and the tokens of each
   run, and when a limit is reached it refuses the next call and the run is ended. This
   does not depend on the agent behaving well, and it works the same for every backend.

A run that hits a limit ends as "over its limit": the user's credit is given back, and
you carry what it cost. So limits are set with room to spare, and a request that often
hits them is a sign to change the prompt or the price.

### Simulated API cost

Also while you test on the subscription, every run gets a cost in dollars as if it had
gone through the API. The dispatch manager keeps a **price table**: for each model, the
list price per million tokens for input, output, cache reads and cache writes. You can
edit it; I will fill it from the providers' price pages when building. The gateway
reads the token counts from each model answer and multiplies. The same table can also
answer "what would this run have cost on another model".

Each run's record then holds: tokens by kind, model calls, simulated cost, real cost
(zero on the subscription, the same as simulated on an API), and the credits charged.

### How to set a price per call

1. **Pick what one credit is worth to you**, for example 1 credit = $0.01.
2. **Measure.** Run each request type 20 to 30 times with realistic inputs on the test
   backend. The console shows the simulated cost of every run.
3. **Look at the spread, not only the average.** For example: average $0.04, nine runs
   in ten under $0.07, the worst $0.10.
4. **Set the cost limit just above the worst normal run**, here $0.12. Now no call can
   cost you more than $0.12, whatever the agent does.
5. **Set the price between the usual cost and the limit, plus your margin.** At 12
   credits ($0.12) you can never lose on a call. At 8 credits you earn more calls from
   price-sensitive users and lose a little on the rare expensive run. The limit is
   what makes this a choice instead of a risk.
6. **Keep watching.** The console shows, per request type, credits taken against
   simulated cost. When a provider changes prices or you change the prompt or model,
   measure again.

If the price is meant to differ by model, a request can carry a price per model; one
price per request is the start.

## What happens to the things that exist today

| Today | In the new definition |
| --- | --- |
| `POST /api/v1/tasks` with `trackId`, 5 at once, the queue | Stays, as the dispatch manager's door. It gains `request` and `userToken` and loses the caller's free choice of system prompt, tools and permission mode. |
| Client tokens, each with its own Linux user and folder | Become application keys, one per registered application. The separate users and folders stay, so one program's agents cannot read another's files. |
| Running `claude -p` as another Linux user | The Claude Code backend. |
| The credential gateway on port 8788 | The dispatch manager's gateway. It gains the counting, the price table and the hard stop. |
| The usage record (tokens, dollars per day) | Becomes the per-run cost record described above. |
| The web chat page, sessions, files, tool approvals | The owner console. Its chat talks to the Claude Code backend directly and is outside the registry and the quotas, with the owner token only. It gains pages for applications, quotas, tasks and cost against credit. |

Every call to `/tasks` must come from a registered application, also when you make it
yourself. The console chat is the one way around the registry, and only you can use it.

A reminder from Anthropic's terms, which your plan already follows: the subscription
login is for your own use. Requests of real end users have to go through an API key.

## Build order

Each step is its own pull request with its own tests, and the container keeps working
after each one.

1. **Application registry.** Applications with their key, domain filter, models,
   requests, tools and limits; the owner's calls to manage them; the checks at `/tasks`.
2. **Quota manager.** Balances per application and user token, setting aside and
   settling credit, the ledger with top-ups by hand, `402 quota_exceeded`.
3. **Dispatch manager.** Task records of its own, the backend contract, today's Claude
   Code code moved behind it, sub-agents and tools by the registry, the price table,
   simulated cost per run, and the hard stop at the gateway.
4. **Console pages**: applications, quotas, tasks, and cost against credit per request
   type. From here you can measure and set prices.
5. **Claude through an API key**, then Gemini and ChatGPT, one pull request each.
6. **Payment** as a source of top-ups.

## Top-ups after a payment (built)

Agreed with the owner on 2026-12-13: the application takes the payment, and its server
tells CCaaS. For that each application can have a second key, the top-up key, that can
add credit for the application's own users and nothing else; the application key still
cannot. Every such top-up carries the payment's id, which counts once. CCaaS stays a
meter: it knows credits and payment ids, not money. See API.md, Quotas.

## Still open

- Gemini and ChatGPT as agents: each provider's own agent tool, or one loop of our own.
  Decided at step 5.
- Whether a run that is stopped (over its limit, timed out, interrupted) should cost the
  user something. Today only a completed run is charged, and the caller gets no result
  from a stopped one, but the model calls it made were still paid for by the operator.
  With a cost limit, the gateway refuses a model that has no price and lets at most two
  model calls of a run be on their way at once, so a run can pass its cost limit by the
  cost of those calls at most.
- Whether a user token should later be something CCaaS issues and checks itself,
  instead of an id the program sends. Only matters once programs are not all yours.
