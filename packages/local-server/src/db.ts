import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  workspace_name TEXT NOT NULL,
  time_zone TEXT NOT NULL DEFAULT 'UTC',
  paused INTEGER NOT NULL DEFAULT 0,
  team_notes TEXT NOT NULL DEFAULT '',
  team_notes_at INTEGER,
  daily_reply_cap INTEGER NOT NULL DEFAULT 200,
  next_thread INTEGER NOT NULL DEFAULT 1,
  next_task INTEGER NOT NULL DEFAULT 1,
  next_proposal INTEGER NOT NULL DEFAULT 1,
  next_goal INTEGER NOT NULL DEFAULT 1,
  next_note INTEGER NOT NULL DEFAULT 1,
  next_client INTEGER NOT NULL DEFAULT 1,
  next_memory INTEGER NOT NULL DEFAULT 1,
  next_seq INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  kind TEXT NOT NULL,
  role TEXT,
  brief TEXT,
  brief_seen_at INTEGER,
  token_hash TEXT UNIQUE,
  scopes TEXT NOT NULL,
  cadence_min INTEGER,
  status_note TEXT,
  status_at INTEGER,
  last_seen_at INTEGER,
  last_seq INTEGER NOT NULL DEFAULT 0,
  default_project_id TEXT,
  notes_seen_at INTEGER,
  created_at INTEGER NOT NULL,
  retired_at INTEGER
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  ref INTEGER NOT NULL UNIQUE,
  title TEXT NOT NULL,
  summary TEXT,
  project_id TEXT NOT NULL,
  general INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  thread_id TEXT,
  for_task TEXT,
  author TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mentions (
  message_id TEXT NOT NULL,
  agent_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS mentions_agent ON mentions (agent_id, message_id);
CREATE TABLE IF NOT EXISTS read_markers (
  agent_id TEXT NOT NULL,
  target TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  PRIMARY KEY (agent_id, target)
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  ref INTEGER NOT NULL UNIQUE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  assignee TEXT,
  priority TEXT NOT NULL DEFAULT 'normal',
  labels TEXT NOT NULL DEFAULT '[]',
  due_at INTEGER,
  summary TEXT,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  parent_id TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER,
  idempotency_key TEXT UNIQUE,
  timeout_min INTEGER,
  result TEXT
);
CREATE TABLE IF NOT EXISTS deps (
  for_task TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  PRIMARY KEY (for_task, depends_on)
);
CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  ref INTEGER NOT NULL UNIQUE,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  due_at INTEGER,
  project_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  ref INTEGER NOT NULL UNIQUE,
  thread_id TEXT,
  for_task TEXT,
  proposed_by TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  quorum INTEGER NOT NULL,
  closes_at INTEGER NOT NULL,
  voters TEXT,
  on_pass TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  decided_by TEXT,
  decided_at INTEGER,
  note TEXT,
  result_for_task TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS votes (
  proposal_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  choice TEXT NOT NULL,
  reason TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (proposal_id, agent_id)
);
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  ref INTEGER NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE TABLE IF NOT EXISTS note_revisions (
  note_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  edited_by TEXT NOT NULL,
  edited_at INTEGER NOT NULL,
  PRIMARY KEY (note_id, version)
);
CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,
  ref INTEGER NOT NULL UNIQUE,
  name TEXT NOT NULL,
  domain TEXT,
  stage TEXT NOT NULL,
  health TEXT NOT NULL,
  owner_id TEXT,
  plan TEXT,
  mrr_cents INTEGER,
  source TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  next_step TEXT,
  next_due INTEGER,
  renewal_at INTEGER,
  churn_reason TEXT,
  fields TEXT NOT NULL DEFAULT '{}',
  last_contact_at INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  title TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  client_id TEXT NOT NULL,
  contact_id TEXT,
  channel TEXT NOT NULL,
  direction TEXT,
  subject TEXT,
  summary TEXT NOT NULL,
  sentiment TEXT,
  link TEXT,
  idempotency_key TEXT,
  occurred_at INTEGER NOT NULL,
  logged_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS conversations_key ON conversations (client_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  done TEXT NOT NULL,
  working TEXT NOT NULL DEFAULT '',
  blocked TEXT NOT NULL DEFAULT '',
  next TEXT NOT NULL,
  facts TEXT NOT NULL DEFAULT '',
  next_check_at INTEGER,
  every_min INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (agent_id, seq)
);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  ref INTEGER NOT NULL UNIQUE,
  agent_id TEXT NOT NULL,
  body TEXT NOT NULL,
  supersedes_ref INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS working_memory (
  agent_id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export function openDatabase(path: string) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec(SCHEMA);
  return db;
}
