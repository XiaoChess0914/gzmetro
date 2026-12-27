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

-- 用户资料：邮箱、默认资料快照和自定义昵称/头像标记。
-- 不修改已有 users 表，避免部署时 ALTER TABLE 失败。
CREATE TABLE IF NOT EXISTS user_profiles (
  user_id INTEGER PRIMARY KEY,
  email TEXT NOT NULL DEFAULT '',
  provider_name TEXT NOT NULL DEFAULT '',
  provider_avatar TEXT NOT NULL DEFAULT '',
  custom_name INTEGER NOT NULL DEFAULT 0,
  custom_avatar INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

-- 本机注册账号：注册后立即可登录；approved=1 表示管理员已同意邮箱，解锁写入功能。
CREATE TABLE IF NOT EXISTS local_accounts (
  user_id INTEGER PRIMARY KEY,
  username TEXT NOT NULL,
  username_lc TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL DEFAULT '',
  email_lc TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  ip_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  approved_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_local_accounts_approved
  ON local_accounts (approved, created_at);

CREATE INDEX IF NOT EXISTS idx_local_accounts_ip
  ON local_accounts (ip_hash, created_at);

-- 旧版注册通知邮件配额表（新流程不再使用，保留以兼容旧数据库）。
CREATE TABLE IF NOT EXISTS registration_mail_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip_hash TEXT NOT NULL,
  email_lc TEXT NOT NULL DEFAULT '',
  username_lc TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_registration_mail_log_ip
  ON registration_mail_log (ip_hash, created_at);

CREATE INDEX IF NOT EXISTS idx_registration_mail_log_email
  ON registration_mail_log (email_lc, created_at);

-- 公开操作日志：只追加；不存完整邮箱快照，读取时从用户资料关联并打码。
CREATE TABLE IF NOT EXISTS trip_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  line_id TEXT NOT NULL,
  line_name TEXT NOT NULL DEFAULT '',
  dir_to TEXT NOT NULL,
  dir_name TEXT NOT NULL DEFAULT '',
  service_date TEXT NOT NULL,
  station_idx INTEGER NOT NULL DEFAULT 0,
  station_name TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  trip_no TEXT NOT NULL DEFAULT '',
  dep REAL NOT NULL DEFAULT 0,
  express INTEGER NOT NULL DEFAULT 0,
  user_id INTEGER,
  actual_min REAL,
  base_eta REAL,
  shift REAL,
  result_shift REAL,
  result_count INTEGER NOT NULL DEFAULT 0,
  ref_event_id INTEGER,
  ip_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trip_events_lookup
  ON trip_events (line_id, dir_to, service_date, created_at);

CREATE INDEX IF NOT EXISTS idx_trip_events_created
  ON trip_events (created_at);

CREATE INDEX IF NOT EXISTS idx_trip_events_ref
  ON trip_events (ref_event_id);

CREATE INDEX IF NOT EXISTS idx_trip_events_ip
  ON trip_events (ip_hash, created_at);

-- 把旧版本 reports 里的删班记录补进事件日志（幂等）。
INSERT INTO trip_events (
  line_id, line_name, dir_to, dir_name, service_date, station_idx, station_name,
  action, trip_no, dep, express, user_id, created_at
)
SELECT
  r.line_id, '', r.dir_to, '', r.service_date, r.station_idx, '',
  'drop', substr(r.station_name, 6), r.base_eta, 0, NULL, r.created_at
FROM reports r
WHERE r.shift = -999 AND r.station_name LIKE 'DROP:%'
  AND NOT EXISTS (
    SELECT 1 FROM trip_events e
    WHERE e.action = 'drop'
      AND e.line_id = r.line_id
      AND e.dir_to = r.dir_to
      AND e.service_date = r.service_date
      AND e.trip_no = substr(r.station_name, 6)
      AND e.dep = r.base_eta
  );
