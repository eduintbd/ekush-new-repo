-- Partner API (api.ekushwml.com). 2026-11.
-- Apply via:
--   npx prisma db execute --file prisma/migrations-manual/10_partner_api.sql \
--     --schema prisma/schema.prisma
--   npx prisma generate
--
-- APPLY THIS BEFORE SWITCHING THE API ON (PARTNER_API_ENABLED=true). Until
-- these tables exist every partner call fails, and the "API access" block on
-- the admin agent page says the tables are missing instead of listing keys.
--
-- Three additive tables in xsystem, nothing in public.* and nothing altered.
-- Written as raw SQL rather than `prisma db push` so it applies as plain
-- CREATE TABLE statements, with no whole-schema diff against production.
-- Column types mirror what Prisma generates for the models.

CREATE TABLE IF NOT EXISTS xsystem.partner_api_keys (
  id           uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id     uuid         NOT NULL REFERENCES xsystem.selling_agents(id) ON DELETE CASCADE ON UPDATE CASCADE,
  label        text         NOT NULL,
  key_prefix   text         NOT NULL,
  -- SHA-256 hex of the key, never the key. A dump of this table must not let
  -- anyone call the API.
  key_hash     text         NOT NULL,
  created_by   uuid,
  created_at   timestamp(3) NOT NULL DEFAULT now(),
  last_used_at timestamp(3),
  revoked_at   timestamp(3)
);
CREATE UNIQUE INDEX IF NOT EXISTS partner_api_keys_key_hash_key ON xsystem.partner_api_keys (key_hash);
CREATE INDEX IF NOT EXISTS partner_api_keys_agent_id_idx ON xsystem.partner_api_keys (agent_id);

CREATE TABLE IF NOT EXISTS xsystem.partner_requests (
  id                uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id            uuid         REFERENCES xsystem.partner_api_keys(id) ON DELETE SET NULL ON UPDATE CASCADE,
  agent_id          uuid         NOT NULL REFERENCES xsystem.selling_agents(id) ON DELETE CASCADE ON UPDATE CASCADE,
  kind              text         NOT NULL,
  idempotency_key   text         NOT NULL,
  request_hash      text         NOT NULL,
  state             text         NOT NULL DEFAULT 'in_progress',
  resource_id       text,
  investor_code     text,
  partner_reference text,
  status_code       integer,
  response          jsonb,
  created_at        timestamp(3) NOT NULL DEFAULT now(),
  updated_at        timestamp(3) NOT NULL DEFAULT now()
);
-- The idempotency guard: one row per (agent, key), whichever request wins.
CREATE UNIQUE INDEX IF NOT EXISTS partner_requests_agent_id_idempotency_key_key
  ON xsystem.partner_requests (agent_id, idempotency_key);
CREATE INDEX IF NOT EXISTS partner_requests_agent_id_kind_created_at_idx
  ON xsystem.partner_requests (agent_id, kind, created_at);
CREATE INDEX IF NOT EXISTS partner_requests_resource_id_idx ON xsystem.partner_requests (resource_id);

CREATE TABLE IF NOT EXISTS xsystem.partner_api_log (
  id       bigserial    PRIMARY KEY,
  at       timestamp(3) NOT NULL DEFAULT now(),
  key_id   uuid,
  agent_id uuid,
  method   text         NOT NULL,
  path     text         NOT NULL,
  status   integer      NOT NULL,
  ip       text
);
CREATE INDEX IF NOT EXISTS partner_api_log_key_id_at_idx ON xsystem.partner_api_log (key_id, at);
CREATE INDEX IF NOT EXISTS partner_api_log_at_idx ON xsystem.partner_api_log (at);
