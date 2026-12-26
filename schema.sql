-- 广州地铁 · 共享校正 D1 表结构
-- 在 Cloudflare D1 控制台执行本文件（或 wrangler d1 execute gzmetro-sync --file=schema.sql）
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  line_id TEXT NOT NULL,
  dir_to TEXT NOT NULL,
  station_idx INTEGER NOT NULL,
  station_name TEXT NOT NULL,
  service_date TEXT NOT NULL,
  base_eta REAL NOT NULL,
  actual_min REAL NOT NULL,
  shift REAL NOT NULL,
  client_id TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reports_lookup
  ON reports (line_id, dir_to, service_date, created_at);

CREATE INDEX IF NOT EXISTS idx_reports_ip
  ON reports (ip_hash, created_at);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  avatar_url TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_login_at INTEGER NOT NULL,
  UNIQUE(provider, provider_user_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user
  ON sessions (user_id, expires_at);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_verifier TEXT NOT NULL DEFAULT '',
  next_path TEXT NOT NULL DEFAULT '/',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_created
  ON oauth_states (created_at);

CREATE TABLE IF NOT EXISTS email_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  ip_hash TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_email_codes_email
  ON email_codes (email, created_at);

CREATE INDEX IF NOT EXISTS idx_email_codes_ip
  ON email_codes (ip_hash, created_at);
