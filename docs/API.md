# CCaaS HTTP API (v1)

Base URL: `http://localhost:8787/api`. Bodies are JSON (`Content-Type: application/json`).

## Authentication

Every call except `/health` and `/login` needs the login token, either way:

- `Authorization: Bearer <token>` (agents, scripts)
- the `ccaas_token` cookie that `POST /login` sets (browsers)

| Call | Body | Result |
| --- | --- | --- |
| `GET /health` | | `{ ok, version }` |
| `POST /login` | `{ token }` | sets the cookie; `401` if wrong; after 10 wrong tokens in a minute, further wrong ones get a slow `429`; a correct token always works |
| `POST /logout` | `{}` | clears the cookie |
| `GET /status` | | Claude Code version and login state, defaults |

## Sessions

A session is one Claude Code conversation with its own working folder
(`/workspace/<id>`). Its id is also the Claude Code session id.

| Call | Body | Result |
| --- | --- | --- |
| `GET /sessions` | | `{ sessions: [Session] }`, newest first |
| `POST /sessions` | `{ title?, model?, permissionMode? }` | `201 { session }` |
| `GET /sessions/:id` | | `{ session }` |
| `PATCH /sessions/:id` | `{ title }` | `{ session }` |
| `DELETE /sessions/:id` | | deletes the log and the working folder (`?keepWorkspace=1` keeps the folder) |

```jsonc
// Session
{ "id": "uuid", "title": "…", "cwd": "/workspace/uuid", "model": null,
  "permissionMode": "bypassPermissions", "status": "idle" | "running",
  "createdAt": "…", "updatedAt": "…", "lastSeq": 17, "turns": 1, "totalCostUsd": 0.01 }
```

## Sending a prompt

`POST /sessions/:id/messages` with `{ "text": "…" }` starts a turn.

- Default: returns `202 { ok, seq }` at once. Follow progress on the event stream.
- With `?wait=1`: holds the request until the turn ends and returns
  `{ ok, result, seq, events }`, where `result` is Claude's final text.
- `409` if the session is already running a turn; `429` if too many turns are running.

The first prompt creates the Claude Code session; later prompts resume it.

`POST /sessions/:id/interrupt` stops the running turn.

## Events

Every session has an append-only event log. Each event has `seq` (1, 2, 3, …), `ts` and `type`:

| `type` | Fields | Meaning |
| --- | --- | --- |
| `prompt` | `text` | A prompt that was sent |
| `claude` | `message` | One message from Claude Code's `stream-json` output, unchanged: `system` (init), `assistant` (text, thinking, tool_use), `user` (tool_result), `result` |
| `stderr` | `text` | Anything Claude Code wrote to stderr, or a non-JSON line |
| `turn_end` | `exitCode`, `signal?`, `error?`, `interrupted?` | The turn's process ended |

`GET /sessions/:id/events?after=<seq>` returns `{ session, events }` as JSON.

With `Accept: text/event-stream` the same URL is a live stream (SSE). It replays
stored events after `after` (or after `Last-Event-ID`), then stays open:

| SSE event | Data | Stored? |
| --- | --- | --- |
| `event` | a log event (`id:` is its `seq`) | yes |
| `delta` | `{ event, parent_tool_use_id }`: a raw streaming chunk, e.g. `content_block_delta` with a `text_delta` | no, live only |
| `meta` | the Session, whenever it changes | |
| `ready` | `{ lastSeq }`: replay finished, live from here | |
| `deleted` | `{}`: the session was deleted | |

## Example

```bash
TOKEN=$(./ccaas token)
API=http://localhost:8787/api
AUTH="Authorization: Bearer $TOKEN"

ID=$(curl -s -H "$AUTH" -H 'Content-Type: application/json' -d '{}' $API/sessions | jq -r .session.id)

# Ask and wait for the answer
curl -s -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"text":"Write fizzbuzz.py and run it"}' "$API/sessions/$ID/messages?wait=1" | jq -r .result

# Or stream everything live
curl -N -H "$AUTH" -H 'Accept: text/event-stream' "$API/sessions/$ID/events"
```
