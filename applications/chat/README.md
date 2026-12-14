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
| A message | `server.mjs` | `POST /tasks` to CCaaS with the request `chat`, the user's token, and one track-id per conversation, so that each message continues the same conversation |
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

Settings (environment, or `applications/chat/.env`): `CHAT_PORT` (8790), `CHAT_HOST`
(127.0.0.1), `CHAT_DATA_DIR` (`applications/chat/data`: its own SQLite file with users,
conversations and orders), `CCAAS_URL`, `CCAAS_APP_KEY`, `CCAAS_TOPUP_KEY`,
`CHAT_REQUEST` (`chat`), `CHAT_FREE_CREDITS` (0: credits a new user is given).

The application's domain in `application.json` allows calls from this machine and from
Docker's networks. For a deployed application, put its server's address there.

## What it is not

It is a demo: one process, no email check, no password reset, replies arrive whole
instead of streaming, and the assistant has no tools (the registered request `chat`
allows none). What Claude did in each conversation can be read in the CCaaS console, under
the application's Sessions.
