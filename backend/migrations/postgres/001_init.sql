-- Private Live Broadcast Platform - PostgreSQL schema (production driver)
-- Timestamps are BIGINT epoch milliseconds. Booleans are 0/1 integers.
-- JSON payloads are TEXT. Compatible with backend/migrations/sqlite/001_init.sql.

CREATE TABLE IF NOT EXISTS admin_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  recovery_codes TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT,
  last_login_at BIGINT,
  last_login_ip TEXT,
  password_changed_at BIGINT,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  admin_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  ip TEXT,
  user_agent TEXT,
  created_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT,
  csrf_token TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions(admin_id, revoked_at);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scheduled_start_at BIGINT,
  price_amount INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'draft',
  enabled INTEGER NOT NULL DEFAULT 1,
  checkout_token TEXT NOT NULL UNIQUE,
  stream_provider TEXT NOT NULL DEFAULT 'relay',
  stream_ingest_url TEXT,
  stream_key TEXT,
  playback_id TEXT,
  playback_url TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  started_at BIGINT,
  ended_at BIGINT,
  archived_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_events_status ON events(status, enabled);
CREATE INDEX IF NOT EXISTS idx_events_scheduled ON events(scheduled_start_at);

CREATE TABLE IF NOT EXISTS event_settings (
  event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  allow_pip INTEGER NOT NULL DEFAULT 1,
  allow_quality_select INTEGER NOT NULL DEFAULT 1,
  dvr INTEGER NOT NULL DEFAULT 0,
  max_quality TEXT NOT NULL DEFAULT 'auto',
  extra TEXT NOT NULL DEFAULT '{}',
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS viewers (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at BIGINT NOT NULL,
  last_ip TEXT,
  user_agent TEXT
);

CREATE TABLE IF NOT EXISTS payment_transactions (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  viewer_id TEXT,
  gateway TEXT NOT NULL,
  gateway_order_id TEXT,
  gateway_payment_id TEXT,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'created',
  method TEXT,
  receipt TEXT,
  test_mode INTEGER NOT NULL DEFAULT 0,
  signature_verified INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT,
  refunded_amount INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  paid_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_payments_event_status ON payment_transactions(event_id, status);
CREATE INDEX IF NOT EXISTS idx_payments_order ON payment_transactions(gateway, gateway_order_id);
CREATE INDEX IF NOT EXISTS idx_payments_viewer ON payment_transactions(viewer_id);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  gateway TEXT NOT NULL,
  gateway_event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  processed_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS viewer_access (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  viewer_id TEXT NOT NULL REFERENCES viewers(id) ON DELETE CASCADE,
  payment_id TEXT,
  source TEXT NOT NULL DEFAULT 'payment',
  granted_at BIGINT NOT NULL,
  revoked_at BIGINT,
  revoked_by TEXT,
  revoke_reason TEXT,
  CONSTRAINT uq_viewer_access UNIQUE (event_id, viewer_id)
);
CREATE INDEX IF NOT EXISTS idx_access_event ON viewer_access(event_id, revoked_at);

CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  event_id TEXT,
  kind TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  duration_ms BIGINT,
  width INTEGER,
  height INTEGER,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_created ON media_assets(created_at);

CREATE TABLE IF NOT EXISTS broadcast_sessions (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'screen',
  status TEXT NOT NULL DEFAULT 'created',
  epoch TEXT,
  started_at BIGINT,
  ended_at BIGINT,
  meta TEXT NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_broadcast_event ON broadcast_sessions(event_id, status);

CREATE TABLE IF NOT EXISTS program_state (
  event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'idle',
  media_id TEXT,
  media_started_at BIGINT,
  media_position_ms BIGINT NOT NULL DEFAULT 0,
  media_paused INTEGER NOT NULL DEFAULT 0,
  media_loop INTEGER NOT NULL DEFAULT 0,
  epoch TEXT,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS viewer_analytics (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  viewer_id TEXT NOT NULL,
  joined_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  watch_seconds BIGINT NOT NULL DEFAULT 0,
  ip TEXT,
  user_agent TEXT,
  CONSTRAINT uq_analytics_viewer UNIQUE (event_id, viewer_id)
);
CREATE INDEX IF NOT EXISTS idx_analytics_event_seen ON viewer_analytics(event_id, last_seen_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  ip TEXT,
  user_agent TEXT,
  meta TEXT NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);
