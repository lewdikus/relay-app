-- Relay Cloud Gateway D1 Schema
-- Holds scoped agency API keys, inbound OS requests, and signed webhook delivery logs.

CREATE TABLE IF NOT EXISTS agencies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  api_key_hash TEXT UNIQUE NOT NULL,
  api_key_prefix TEXT NOT NULL,
  webhook_url TEXT,
  webhook_secret TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  agency_id TEXT NOT NULL REFERENCES agencies(id),
  external_ref TEXT,
  idempotency_key TEXT,
  kind TEXT NOT NULL DEFAULT 'task',
  task_type TEXT NOT NULL DEFAULT 'general',
  title TEXT NOT NULL,
  client TEXT NOT NULL DEFAULT '',
  direction TEXT NOT NULL DEFAULT '',
  inputs_json TEXT NOT NULL DEFAULT '{}',
  callback_url TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  relay_project_id TEXT,
  relay_stage_id TEXT,
  progress_text TEXT,
  hace_links_json TEXT NOT NULL DEFAULT '[]',
  deliverables_json TEXT NOT NULL DEFAULT '[]',
  stages_json TEXT NOT NULL DEFAULT '[]',
  error_message TEXT,
  claimed_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_requests_agency_idem
  ON requests(agency_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_requests_status_created
  ON requests(status, created_at);

CREATE INDEX IF NOT EXISTS idx_requests_agency_created
  ON requests(agency_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_requests_external_ref
  ON requests(agency_id, external_ref);

CREATE TABLE IF NOT EXISTS request_events (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  agency_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  relay_acked_at TEXT,
  webhook_status TEXT NOT NULL DEFAULT 'none',
  webhook_attempts INTEGER NOT NULL DEFAULT 0,
  webhook_next_retry_at TEXT,
  webhook_last_status INTEGER,
  webhook_last_error TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_request_created
  ON request_events(request_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_events_os_unacked
  ON request_events(direction, relay_acked_at, created_at ASC)
  WHERE direction = 'os_to_relay' AND relay_acked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_events_webhook_retry
  ON request_events(webhook_status, webhook_next_retry_at)
  WHERE webhook_status = 'pending';
