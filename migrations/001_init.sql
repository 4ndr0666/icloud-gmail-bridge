-- icloud-gmail-bridge DDL (v1.1.0 — non-destructive & backward-compatible)

CREATE TABLE IF NOT EXISTS folder_cursors (
  account_id TEXT NOT NULL,
  folder_name TEXT NOT NULL,
  uidvalidity BIGINT NOT NULL,
  last_synced_uid BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, folder_name)
);

CREATE TABLE IF NOT EXISTS synced_messages (
  account_id TEXT NOT NULL,
  folder_name TEXT NOT NULL,
  uidvalidity BIGINT NOT NULL,
  imap_uid BIGINT NOT NULL,
  message_id_header TEXT,
  rfc822_message_id TEXT,
  content_sha256 TEXT NOT NULL,
  gmail_message_id TEXT,
  gmail_thread_id TEXT,
  byte_size INTEGER NOT NULL DEFAULT 0,
  subject TEXT,
  status TEXT NOT NULL,
  sync_disposition TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_detail TEXT,
  detected_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, folder_name, uidvalidity, imap_uid)
);

ALTER TABLE synced_messages ADD COLUMN IF NOT EXISTS rfc822_message_id TEXT;
ALTER TABLE synced_messages ADD COLUMN IF NOT EXISTS sync_disposition TEXT;
ALTER TABLE synced_messages ADD COLUMN IF NOT EXISTS detected_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_synced_content_hash
  ON synced_messages (account_id, content_sha256);

CREATE INDEX IF NOT EXISTS idx_synced_rfc822_message_id
  ON synced_messages (account_id, rfc822_message_id);

CREATE INDEX IF NOT EXISTS idx_synced_status
  ON synced_messages (account_id, status);

CREATE TABLE IF NOT EXISTS sync_runs (
  run_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  exit_code INTEGER,
  quota_units_consumed INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT
);
