# Chat demo

An example of an application that runs beside CCaaS: a small chat with its own users,
its own server, and a simulated payment. Use it as a pattern for a real application.

![The chat demo](page.png)

## What it shows

| Part | Where | What it does |
| --- | --- | --- |
| Its own users | `server.mjs` | Sign up and log in with a name and a password. This is the application's business; CCaaS knows nothing of it |
| User tokens | `server.mjs` | At sign-up the server makes up a user token (`u_…`) and keeps it. It is the only thing about a user that CCaaS is told, and the browser never sees it |
| The two keys | `.env` | The application key sends tasks; the top-up key adds credit. Both stay on this server |
| A message | `server.mjs` | `POST /tasks` to CCaaS with the conversation's request, the user's token, and one track-id per conversation, so that each message continues the same conversation |
| Two kinds of conversation | `application.json` | `chat` has no tools. `web` (Chat with web access) has one tool, WebFetch, and may reach only the sites its `network` lists (example.com and en.wikipedia.org). A new conversation picks one; it keeps it |
| The sandbox at work | `server.mjs`, `app.js` | When the sandbox of CCaaS refuses a site (`network_blocked`), the task's reply says so in `blocked`; the demo keeps it and shows it under the reply |
| Credit | CCaaS | CCaaS counts it per user token. The demo only reads the balance and shows it |
| Payment | `server.mjs` | Simulated: no money moves. An order is made, the user "pays", and the server tells CCaaS to add the credit, naming the order as the payment id so that it counts once |

In a real application the payment step is the payment provider's signed message to
your server (a webhook), not a click in the browser. Everything after it is the same.

## Run it

It needs Node 22.13 or later and a running CCaaS. Nothing to install.

```bash
# once: registers the application "chat-demo" (application.json), makes its top-up key,
# and writes both keys to applications/chat/.env
node applications/chat/setup.mjs http://localhost:8787 "$(./ccaas token)"

node applications/chat/server.mjs
```

To keep it running, start it in a container of its own beside CCaaS instead of the last
line (it joins the CCaaS container's network and restarts by itself):

```bash
docker compose -f applications/chat/compose.yaml up -d
```

Then open <http://localhost:8790>, create an account, buy credits, and write a message.
In the CCaaS console the application `chat-demo` shows its users, their credit, each
payment in the ledger, and what every message cost.

After changing `application.json` (a new request, other sites), run `setup.mjs` again: it
updates the registered application and keeps its application key.

## See the sandbox work

1. Click **New conversation**, then the card **Chat with web access** (a new conversation
   is a plain chat unless you pick it; the choice is kept for the next one). The bar above the
   messages lists the sites it may reach.
2. Ask for an allowed site: *Fetch https://example.com and tell me its heading.* Claude
   reads it and answers "Example Domain".
3. Ask for another site: *Now fetch https://example.org.* The sandbox refuses it, Claude
   says so, and a note under the reply names the blocked site.
4. In the console, open `chat-demo`, then **Runs**: that run has a red *network blocked*
   chip, the filter *Network blocked* lists only such runs, and the run's details name
   the address. **Sessions** shows the same refusal inside the conversation.

`scripts/chat-web-real-test.sh <image>` does all of this with real runs, in throwaway
containers beside the running CCaaS, and checks each step.

Settings (environment, or `applications/chat/.env`): `CHAT_PORT` (8790), `CHAT_HOST`
(127.0.0.1), `CHAT_DATA_DIR` (`applications/chat/data`: its own SQLite file with users,
conversations and orders), `CCAAS_URL` (the API's address, `http://localhost:8787/api/v1`),
`CCAAS_KEY` (the application's key; `CCAAS_APP_KEY` in `.env`), `CCAAS_TOPUP_KEY`,
`CHAT_REQUEST` (`chat`), `CHAT_WEB_REQUEST` (`web`; empty offers plain chat only), `CHAT_FREE_CREDITS` (0: credits a new user is given), `CHAT_SHOP` (`on`; `off` removes buying credits, and the owner tops users up in the CCaaS console instead).

**This is the setup for one machine.** The application's domain in `application.json`
allows calls from this machine and from Docker's networks, and `compose.yaml` publishes
the page on port 8790 and mounts the code from this folder. A deployed application
follows [Joining a CCaaS that already runs](../../docs/DEPLOY.md#joining-a-ccaas-that-already-runs)
instead: its service name (a name of its own) in `domain`, no `ports`, and its own
image. The setting names are the same: `CCAAS_URL` with `/api/v1`, and the key as `CCAAS_KEY`.

## What it is not

It is a demo: one process, no email check, no password reset, and replies arrive whole
instead of streaming. In a plain chat the assistant has no tools (the request `chat`
allows none); with web access it has only WebFetch, and the sandbox decides which sites
it reaches. What Claude did in each conversation can be read in the CCaaS console, under
the application's Sessions.
