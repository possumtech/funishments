-- MIGRATE: 2 plurnkNativeSchema
CREATE TABLE IF NOT EXISTS sessions_v2 (
  sid TEXT PRIMARY KEY,
  actor_subject TEXT,
  expires_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

INSERT INTO sessions_v2 (sid, actor_subject, expires_at, data, created_at, last_seen)
SELECT
  s.sid,
  m.roblox_subject,
  s.expires_at,
  CASE
    WHEN m.roblox_subject IS NOT NULL
    THEN json_set(json_remove(s.data, '$.memberId'), '$.actorSubject', m.roblox_subject)
    ELSE json_remove(s.data, '$.memberId')
  END,
  s.created_at,
  s.last_seen
FROM sessions AS s
LEFT JOIN members AS m ON m.id = s.member_id;

CREATE TABLE IF NOT EXISTS task_alias_counter (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_seq INTEGER NOT NULL CHECK (next_seq >= 1)
) STRICT;

INSERT OR REPLACE INTO task_alias_counter (id, next_seq)
VALUES (1, COALESCE((SELECT MAX(id) FROM items), 0) + 1);

CREATE TABLE IF NOT EXISTS legacy_plurnk_members (
  roblox_subject TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  active INTEGER NOT NULL CHECK (active IN (0, 1))
) STRICT;

INSERT OR REPLACE INTO legacy_plurnk_members (
  roblox_subject,
  username,
  display_name,
  avatar_url,
  active
)
SELECT
  roblox_subject,
  username,
  display_name,
  avatar_url,
  active
FROM members;

CREATE TABLE IF NOT EXISTS legacy_plurnk_items (
  task_alias TEXT PRIMARY KEY,
  emoji TEXT NOT NULL,
  title TEXT NOT NULL,
  note TEXT,
  assigner_subject TEXT NOT NULL,
  assignee_subject TEXT NOT NULL,
  starts_on TEXT NOT NULL,
  rrule TEXT,
  sticky INTEGER NOT NULL CHECK (sticky IN (0, 1)),
  reward_recipient_subject TEXT,
  reward_amount INTEGER,
  latest_submission_on TEXT,
  latest_completion_on TEXT,
  created_at TEXT NOT NULL
) STRICT;

INSERT OR REPLACE INTO legacy_plurnk_items (
  task_alias,
  emoji,
  title,
  note,
  assigner_subject,
  assignee_subject,
  starts_on,
  rrule,
  sticky,
  reward_recipient_subject,
  reward_amount,
  latest_submission_on,
  latest_completion_on,
  created_at
)
SELECT
  'task-' || item.id,
  item.emoji,
  item.title,
  item.note,
  assigner.roblox_subject,
  assignee.roblox_subject,
  item.starts_on,
  item.rrule,
  item.sticky,
  recipient.roblox_subject,
  item.reward_amount,
  (
    SELECT MAX(sub.occurs_on)
    FROM item_submissions AS sub
    WHERE sub.item_id = item.id
  ),
  (
    SELECT MAX(comp.occurs_on)
    FROM item_completions AS comp
    WHERE comp.item_id = item.id
  ),
  item.created_at
FROM items AS item
JOIN members AS assigner ON assigner.id = item.assigner_id
JOIN members AS assignee ON assignee.id = item.assignee_id
LEFT JOIN members AS recipient ON recipient.id = item.reward_recipient_id;

CREATE TABLE IF NOT EXISTS task_completions (
  task_alias TEXT NOT NULL CHECK (length(task_alias) BETWEEN 1 AND 128),
  occurs_on TEXT NOT NULL CHECK (
    occurs_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  completed_by_subject TEXT NOT NULL CHECK (length(completed_by_subject) >= 1),
  completed_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (task_alias, occurs_on)
) STRICT;

INSERT OR IGNORE INTO task_completions (
  task_alias,
  occurs_on,
  completed_by_subject,
  completed_at
)
SELECT
  'task-' || comp.item_id,
  comp.occurs_on,
  member.roblox_subject,
  comp.completed_at
FROM item_completions AS comp
JOIN members AS member ON member.id = comp.completed_by;

CREATE TABLE IF NOT EXISTS reward_payouts (
  task_alias TEXT PRIMARY KEY CHECK (length(task_alias) BETWEEN 1 AND 128),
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
  starts_on TEXT NOT NULL CHECK (
    starts_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  payer_subject TEXT NOT NULL CHECK (length(payer_subject) >= 1),
  recipient_subject TEXT NOT NULL CHECK (length(recipient_subject) >= 1),
  amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND 100000),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE INDEX IF NOT EXISTS reward_payouts_recipient_starts_on
  ON reward_payouts(recipient_subject, starts_on);

INSERT OR REPLACE INTO reward_payouts (
  task_alias,
  emoji,
  title,
  note,
  starts_on,
  payer_subject,
  recipient_subject,
  amount,
  created_at
)
SELECT
  'task-' || item.id,
  item.emoji,
  item.title,
  item.note,
  item.starts_on,
  payer.roblox_subject,
  recipient.roblox_subject,
  item.reward_amount,
  item.created_at
FROM items AS item
JOIN members AS payer ON payer.id = item.assignee_id
JOIN members AS recipient ON recipient.id = item.reward_recipient_id
WHERE item.reward_recipient_id IS NOT NULL
  AND item.reward_amount IS NOT NULL;

CREATE TABLE IF NOT EXISTS task_play_artifacts (
  task_alias TEXT PRIMARY KEY CHECK (length(task_alias) BETWEEN 1 AND 128),
  content TEXT NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 32000),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

INSERT OR REPLACE INTO task_play_artifacts (task_alias, content, updated_at)
SELECT 'task-' || item_id, content, updated_at
FROM item_play_artifacts;

CREATE TABLE IF NOT EXISTS task_play_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_alias TEXT NOT NULL CHECK (length(task_alias) BETWEEN 1 AND 128),
  occurs_on TEXT NOT NULL CHECK (
    occurs_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  card_index INTEGER NOT NULL CHECK (card_index >= 0),
  submission TEXT NOT NULL,
  correct INTEGER NOT NULL CHECK (correct IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE INDEX IF NOT EXISTS task_play_attempts_occurrence
  ON task_play_attempts(task_alias, occurs_on, card_index, id);

INSERT INTO task_play_attempts (
  id,
  task_alias,
  occurs_on,
  card_index,
  submission,
  correct,
  created_at
)
SELECT
  id,
  'task-' || item_id,
  occurs_on,
  card_index,
  submission,
  correct,
  created_at
FROM item_play_attempts;

CREATE TABLE IF NOT EXISTS task_play_card_states (
  task_alias TEXT NOT NULL CHECK (length(task_alias) BETWEEN 1 AND 128),
  occurs_on TEXT NOT NULL CHECK (
    occurs_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  card_index INTEGER NOT NULL CHECK (card_index >= 0),
  first_viewed_at TEXT,
  coach_feedback TEXT CHECK (
    coach_feedback IS NULL OR length(trim(coach_feedback)) BETWEEN 1 AND 1000
  ),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (task_alias, occurs_on, card_index)
) STRICT;

INSERT OR REPLACE INTO task_play_card_states (
  task_alias,
  occurs_on,
  card_index,
  first_viewed_at,
  coach_feedback,
  updated_at
)
SELECT
  'task-' || item_id,
  occurs_on,
  card_index,
  first_viewed_at,
  coach_feedback,
  updated_at
FROM item_play_card_states;

DROP TRIGGER IF EXISTS create_item_requests_after_insert;
DROP TRIGGER IF EXISTS update_item_mutation_insert;
DROP TRIGGER IF EXISTS play_attempt_mutation_insert;
DROP TRIGGER IF EXISTS reopen_play_card_mutation_insert;
DROP TRIGGER IF EXISTS reset_play_mutation_insert;
DROP TRIGGER IF EXISTS complete_item_mutation_insert;
DROP TRIGGER IF EXISTS uncomplete_item_mutation_insert;

DROP VIEW IF EXISTS update_item_mutation;
DROP VIEW IF EXISTS play_attempt_mutation;
DROP VIEW IF EXISTS reopen_play_card_mutation;
DROP VIEW IF EXISTS reset_play_mutation;
DROP VIEW IF EXISTS complete_item_mutation;
DROP VIEW IF EXISTS uncomplete_item_mutation;

DROP TABLE IF EXISTS create_item_requests;
DROP TABLE IF EXISTS item_play_card_states;
DROP TABLE IF EXISTS item_play_attempts;
DROP TABLE IF EXISTS item_play_artifacts;
DROP TABLE IF EXISTS item_submissions;
DROP TABLE IF EXISTS item_completions;
DROP TABLE IF EXISTS items;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS members;

ALTER TABLE sessions_v2 RENAME TO sessions;

CREATE INDEX IF NOT EXISTS sessions_actor_subject
  ON sessions(actor_subject);
CREATE INDEX IF NOT EXISTS sessions_expires_at
  ON sessions(expires_at);
