-- Morning Brief v2 schema. Dates are Asia/Qatar calendar days (YYYY-MM-DD); timestamps are UTC ISO-8601.
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE briefing_runs (
  run_date TEXT PRIMARY KEY,
  scheduled_for TEXT NOT NULL,
  delivery_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery_state IN ('pending','sending','sent','partial_sent','unknown','failed','skipped_late','shadow')),
  delivered_at TEXT,
  late INTEGER NOT NULL DEFAULT 0,
  rendered_json TEXT,           -- rendered message parts (no raw source content)
  health_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE stage_runs (
  run_date TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('collect','analyse','sync','deliver','verify')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','retry','done','partial','failed','skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until TEXT,
  next_attempt_at TEXT,
  last_error TEXT,
  started_at TEXT,
  finished_at TEXT,
  PRIMARY KEY (run_date, stage)
);

CREATE TABLE source_state (
  source TEXT PRIMARY KEY,      -- notion | calendar | notices | gmail
  status TEXT NOT NULL,         -- ok | no_change | failed | never
  error_class TEXT,             -- auth | rate_limit | network | timeout | server | config | invalid
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_change_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  detail TEXT
);

-- Latest successful snapshot per source, kept for degraded operation.
CREATE TABLE snapshots (source TEXT PRIMARY KEY, hash TEXT NOT NULL, payload TEXT NOT NULL, fetched_at TEXT NOT NULL);

CREATE TABLE task_cache (
  page_id TEXT PRIMARY KEY, title TEXT NOT NULL, due TEXT, scheduled TEXT,
  priority TEXT NOT NULL DEFAULT 'Medium', url TEXT, updated_at TEXT NOT NULL
);

CREATE TABLE notices (
  signature TEXT PRIMARY KEY,   -- content hash of the notice block
  notice_key TEXT NOT NULL,     -- date|staff|topic identity, to detect edits
  date_text TEXT, staff TEXT, topic TEXT, summary TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','removed')),
  first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, announced_on TEXT
);
CREATE INDEX idx_notices_key ON notices(notice_key, status);

CREATE TABLE emails (
  message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
  subject TEXT, from_domain TEXT, received_at TEXT, link TEXT,
  content_hash TEXT NOT NULL, relevance TEXT NOT NULL DEFAULT 'unknown',
  needs_response INTEGER NOT NULL DEFAULT 0, processed_at TEXT NOT NULL
);
CREATE INDEX idx_emails_thread ON emails(thread_id);

CREATE TABLE obligations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key TEXT NOT NULL UNIQUE,   -- stable identity, e.g. gmail:<thread>:<slug>
  source_type TEXT NOT NULL,
  title TEXT NOT NULL, due_date TEXT, kind TEXT NOT NULL DEFAULT 'task', priority TEXT NOT NULL DEFAULT 'Medium',
  confidence REAL NOT NULL, evidence TEXT, link TEXT, content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (status IN ('pending_review','approved','dismissed','synced','needs_attention','cancelled')),
  notion_page_id TEXT, synced_due TEXT, synced_priority TEXT, note TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_obligations_status ON obligations(status);

CREATE TABLE delivery_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_date TEXT NOT NULL, part_index INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('sending','sent','failed','unknown')),
  message_id INTEGER, error_class TEXT, attempted_at TEXT NOT NULL
);
CREATE INDEX idx_delivery_run ON delivery_attempts(run_date, part_index);

CREATE TABLE pending_actions (token TEXT PRIMARY KEY, action_json TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE processed_updates (update_id INTEGER PRIMARY KEY, at TEXT NOT NULL);
CREATE TABLE ai_usage (day TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, est_neurons INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0);
CREATE TABLE ai_cache (hash TEXT PRIMARY KEY, result TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE error_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, scope TEXT NOT NULL, class TEXT NOT NULL, message TEXT NOT NULL);
CREATE INDEX idx_error_at ON error_log(at);
