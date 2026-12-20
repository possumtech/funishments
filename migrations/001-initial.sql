-- MIGRATE: 1 initialSchema
CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  roblox_subject TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  member_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE INDEX IF NOT EXISTS sessions_member_id
  ON sessions(member_id);
CREATE INDEX IF NOT EXISTS sessions_expires_at
  ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  emoji TEXT NOT NULL CHECK (length(emoji) BETWEEN 1 AND 32),
  title TEXT NOT NULL CHECK (
    length(trim(title)) BETWEEN 1 AND 120
    AND title = trim(title)
  ),
  note TEXT CHECK (
    note IS NULL OR (
      length(trim(note)) BETWEEN 1 AND 1000
      AND note = trim(note)
    )
  ),
  assigner_id INTEGER NOT NULL REFERENCES members(id),
  assignee_id INTEGER NOT NULL REFERENCES members(id),
  starts_on TEXT NOT NULL CHECK (
    starts_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  rrule TEXT,
  sticky INTEGER NOT NULL DEFAULT 0 CHECK (sticky IN (0, 1)),
  reward_recipient_id INTEGER REFERENCES members(id),
  reward_amount INTEGER CHECK (
    reward_amount IS NULL OR (reward_amount BETWEEN 1 AND 100000)
  ),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (
    (reward_recipient_id IS NULL AND reward_amount IS NULL)
    OR (reward_recipient_id IS NOT NULL AND reward_amount IS NOT NULL AND rrule IS NULL)
  ),
  UNIQUE (id, assigner_id)
) STRICT;

CREATE INDEX IF NOT EXISTS items_assignee_id
  ON items(assignee_id);
CREATE INDEX IF NOT EXISTS items_assigner_id
  ON items(assigner_id);
CREATE INDEX IF NOT EXISTS items_reward_recipient_starts_on
  ON items(reward_recipient_id, starts_on)
  WHERE reward_recipient_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS item_completions (
  item_id INTEGER NOT NULL,
  occurs_on TEXT NOT NULL CHECK (
    occurs_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  completed_by INTEGER NOT NULL,
  completed_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (item_id, occurs_on),
  FOREIGN KEY (item_id, completed_by)
    REFERENCES items(id, assigner_id)
    ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS item_submissions (
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  occurs_on TEXT NOT NULL CHECK (
    occurs_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  submitted_by INTEGER NOT NULL REFERENCES members(id),
  submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (item_id, occurs_on)
) STRICT;

CREATE TABLE IF NOT EXISTS item_play_artifacts (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  content TEXT NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 32000),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE TABLE IF NOT EXISTS item_play_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  occurs_on TEXT NOT NULL CHECK (
    occurs_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  card_index INTEGER NOT NULL CHECK (card_index >= 0),
  submission TEXT NOT NULL,
  correct INTEGER NOT NULL CHECK (correct IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE INDEX IF NOT EXISTS item_play_attempts_occurrence
  ON item_play_attempts(item_id, occurs_on, card_index, id);

CREATE TABLE IF NOT EXISTS item_play_card_states (
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  occurs_on TEXT NOT NULL CHECK (
    occurs_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  card_index INTEGER NOT NULL CHECK (card_index >= 0),
  first_viewed_at TEXT,
  coach_feedback TEXT CHECK (
    coach_feedback IS NULL OR length(trim(coach_feedback)) BETWEEN 1 AND 1000
  ),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (item_id, occurs_on, card_index)
) STRICT;
