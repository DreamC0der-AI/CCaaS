-- CCaaS schema. Runs once, when the Postgres volume is first created.
-- Every secret (login token, access token, refresh token, API key) is stored
-- only as a SHA-256 hash.

CREATE TABLE users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email       text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);

-- One row per "send me a login link" request.
CREATE TABLE login_requests (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email       text NOT NULL,
  token_hash  text NOT NULL UNIQUE,   -- the secret in the emailed link
  poll_hash   text NOT NULL UNIQUE,   -- held by the client that asked, to pick up tokens
  status      text NOT NULL DEFAULT 'pending', -- pending | approved | consumed | expired
  client_ip   text,
  client_name text,
  user_id     uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  approved_at timestamptz
);
CREATE INDEX login_requests_email_created ON login_requests (email, created_at);
CREATE INDEX login_requests_ip_created ON login_requests (client_ip, created_at);

-- Refresh tokens rotate on every use. Reusing an old one revokes the whole family.
CREATE TABLE refresh_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id),
  family_id   uuid NOT NULL,
  token_hash  text NOT NULL UNIQUE,
  client_name text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  revoked_at  timestamptz
);
CREATE INDEX refresh_tokens_family ON refresh_tokens (family_id);

CREATE TABLE access_tokens (
  token_hash  text PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id),
  family_id   uuid NOT NULL,
  expires_at  timestamptz NOT NULL
);
CREATE INDEX access_tokens_expires ON access_tokens (expires_at);

CREATE TABLE api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id),
  name         text NOT NULL,
  prefix       text NOT NULL,          -- first characters, to tell keys apart
  key_hash     text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at   timestamptz,
  revoked_at   timestamptz
);

-- A Claude Code conversation. Its id is also the Claude Code session id,
-- and names the Docker volume that holds its home directory.
CREATE TABLE sessions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id),
  title           text,
  model           text,
  permission_mode text NOT NULL,
  allowed_tools   text,
  system_prompt   text,
  started         boolean NOT NULL DEFAULT false, -- has Claude Code created the session yet
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz
);
CREATE INDEX sessions_user ON sessions (user_id, updated_at DESC);

-- One prompt sent to a session, and Claude Code's work on it.
CREATE TABLE runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id    uuid NOT NULL REFERENCES sessions(id),
  status        text NOT NULL DEFAULT 'queued', -- queued | running | succeeded | failed | cancelled | timeout
  prompt        text NOT NULL,
  container_id  text,
  exit_code     integer,
  cost_usd      numeric,
  result_text   text,
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  finished_at   timestamptz
);
CREATE INDEX runs_session ON runs (session_id, created_at);

-- Every stream-json line Claude Code printed, so a client can reconnect and replay.
CREATE TABLE run_events (
  run_id  uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq     integer NOT NULL,
  data    jsonb NOT NULL,
  at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq)
);
