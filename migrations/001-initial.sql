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

-- SQL-first atomic multi-table mutation views and INSTEAD OF INSERT triggers (SqlRite v7).

CREATE TABLE IF NOT EXISTS create_item_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  emoji TEXT NOT NULL,
  title TEXT NOT NULL,
  note TEXT,
  assigner_id INTEGER NOT NULL,
  assignee_id INTEGER NOT NULL,
  starts_on TEXT NOT NULL,
  rrule TEXT,
  sticky INTEGER NOT NULL,
  reward_recipient_id INTEGER,
  reward_amount INTEGER,
  reward_cap INTEGER,
  play_content TEXT
) STRICT;

CREATE TRIGGER IF NOT EXISTS create_item_requests_after_insert
AFTER INSERT ON create_item_requests
BEGIN
  SELECT CASE
    WHEN NEW.reward_recipient_id IS NOT NULL
      AND NEW.reward_cap IS NOT NULL
      AND (
        COALESCE(
          (
            SELECT SUM(existing.reward_amount)
            FROM items AS existing
            WHERE existing.reward_recipient_id = NEW.reward_recipient_id
              AND existing.starts_on = NEW.starts_on
          ),
          0
        ) + NEW.reward_amount
      ) > NEW.reward_cap
    THEN RAISE(ABORT, 'REWARD_CAP_EXCEEDED')
  END;

  INSERT INTO items (
    id,
    emoji,
    title,
    note,
    assigner_id,
    assignee_id,
    starts_on,
    rrule,
    sticky,
    reward_recipient_id,
    reward_amount
  )
  VALUES (
    NEW.id,
    NEW.emoji,
    NEW.title,
    NEW.note,
    NEW.assigner_id,
    NEW.assignee_id,
    NEW.starts_on,
    NEW.rrule,
    NEW.sticky,
    NEW.reward_recipient_id,
    NEW.reward_amount
  );

  INSERT INTO item_play_artifacts (item_id, content)
  SELECT NEW.id, NEW.play_content
  WHERE NEW.play_content IS NOT NULL;

  DELETE FROM create_item_requests
  WHERE id = NEW.id;
END;

CREATE VIEW IF NOT EXISTS update_item_mutation AS
SELECT
  NULL AS item_id,
  NULL AS assigner_id,
  NULL AS is_admin,
  NULL AS emoji,
  NULL AS title,
  NULL AS note,
  NULL AS assignee_id,
  NULL AS starts_on,
  NULL AS rrule,
  NULL AS sticky,
  NULL AS reward_recipient_id,
  NULL AS reward_amount,
  NULL AS reward_cap,
  NULL AS update_play_content,
  NULL AS play_content,
  NULL AS clear_schedule_history;

CREATE TRIGGER IF NOT EXISTS update_item_mutation_insert
INSTEAD OF INSERT ON update_item_mutation
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1
      FROM items
      WHERE id = NEW.item_id
        AND (NEW.is_admin = 1 OR assigner_id = NEW.assigner_id)
    )
    THEN RAISE(ABORT, 'ITEM_NOT_MUTABLE')
  END;

  SELECT CASE
    WHEN NEW.reward_recipient_id IS NOT NULL
      AND NEW.reward_cap IS NOT NULL
      AND (
        COALESCE(
          (
            SELECT SUM(existing.reward_amount)
            FROM items AS existing
            WHERE existing.reward_recipient_id = NEW.reward_recipient_id
              AND existing.starts_on = NEW.starts_on
              AND existing.id <> NEW.item_id
          ),
          0
        ) + NEW.reward_amount
      ) > NEW.reward_cap
    THEN RAISE(ABORT, 'REWARD_CAP_EXCEEDED')
  END;

  UPDATE items
  SET
    emoji = NEW.emoji,
    title = NEW.title,
    note = NEW.note,
    assignee_id = NEW.assignee_id,
    starts_on = NEW.starts_on,
    rrule = NEW.rrule,
    sticky = NEW.sticky,
    reward_recipient_id = NEW.reward_recipient_id,
    reward_amount = NEW.reward_amount,
    updated_at = datetime('now')
  WHERE id = NEW.item_id
    AND (NEW.is_admin = 1 OR assigner_id = NEW.assigner_id);

  DELETE FROM item_play_artifacts
  WHERE NEW.update_play_content = 1
    AND NEW.play_content IS NULL
    AND item_id = NEW.item_id;

  INSERT INTO item_play_artifacts (item_id, content)
  SELECT NEW.item_id, NEW.play_content
  WHERE NEW.update_play_content = 1
    AND NEW.play_content IS NOT NULL
  ON CONFLICT(item_id) DO UPDATE SET
    content = excluded.content,
    updated_at = datetime('now');

  DELETE FROM item_submissions
  WHERE NEW.clear_schedule_history = 1
    AND item_id = NEW.item_id;

  DELETE FROM item_play_attempts
  WHERE NEW.clear_schedule_history = 1
    AND item_id = NEW.item_id;

  DELETE FROM item_play_card_states
  WHERE NEW.clear_schedule_history = 1
    AND item_id = NEW.item_id;
END;

CREATE VIEW IF NOT EXISTS play_attempt_mutation AS
SELECT
  NULL AS item_id,
  NULL AS attempt_occurs_on,
  NULL AS completion_occurs_on,
  NULL AS card_index,
  NULL AS submission,
  NULL AS correct,
  NULL AS sticky,
  NULL AS auto_complete;

CREATE TRIGGER IF NOT EXISTS play_attempt_mutation_insert
INSTEAD OF INSERT ON play_attempt_mutation
BEGIN
  INSERT INTO item_play_attempts (
    item_id,
    occurs_on,
    card_index,
    submission,
    correct
  )
  VALUES (
    NEW.item_id,
    NEW.attempt_occurs_on,
    NEW.card_index,
    NEW.submission,
    NEW.correct
  );

  UPDATE item_play_card_states
  SET
    coach_feedback = NULL,
    updated_at = datetime('now')
  WHERE NEW.correct = 1
    AND item_id = NEW.item_id
    AND card_index = NEW.card_index
    AND occurs_on <= NEW.completion_occurs_on;

  DELETE FROM item_submissions
  WHERE NEW.auto_complete = 1
    AND item_id = NEW.item_id
    AND (NEW.sticky = 1 OR occurs_on = NEW.completion_occurs_on);

  INSERT OR IGNORE INTO item_completions (item_id, occurs_on, completed_by)
  SELECT id, NEW.completion_occurs_on, assigner_id
  FROM items
  WHERE NEW.auto_complete = 1
    AND id = NEW.item_id;
END;

CREATE VIEW IF NOT EXISTS reopen_play_card_mutation AS
SELECT
  NULL AS item_id,
  NULL AS occurs_on,
  NULL AS state_occurs_on,
  NULL AS card_index,
  NULL AS coach_feedback,
  NULL AS sticky,
  NULL AS is_admin,
  NULL AS actor_member_id;

CREATE TRIGGER IF NOT EXISTS reopen_play_card_mutation_insert
INSTEAD OF INSERT ON reopen_play_card_mutation
BEGIN
  DELETE FROM item_submissions
  WHERE item_id = NEW.item_id
    AND (NEW.sticky = 1 OR occurs_on = NEW.occurs_on);

  DELETE FROM item_play_attempts
  WHERE item_id = NEW.item_id
    AND card_index = NEW.card_index
    AND (NEW.sticky = 1 OR occurs_on = NEW.occurs_on);

  DELETE FROM item_completions
  WHERE item_id = NEW.item_id
    AND occurs_on = NEW.occurs_on
    AND (NEW.is_admin = 1 OR completed_by = NEW.actor_member_id);

  INSERT INTO item_play_card_states (
    item_id,
    occurs_on,
    card_index,
    first_viewed_at,
    coach_feedback
  )
  VALUES (
    NEW.item_id,
    NEW.state_occurs_on,
    NEW.card_index,
    NULL,
    NEW.coach_feedback
  )
  ON CONFLICT(item_id, occurs_on, card_index) DO UPDATE SET
    first_viewed_at = NULL,
    coach_feedback = excluded.coach_feedback,
    updated_at = datetime('now');
END;

CREATE VIEW IF NOT EXISTS reset_play_mutation AS
SELECT
  NULL AS item_id,
  NULL AS occurs_on,
  NULL AS sticky;

CREATE TRIGGER IF NOT EXISTS reset_play_mutation_insert
INSTEAD OF INSERT ON reset_play_mutation
BEGIN
  DELETE FROM item_play_attempts
  WHERE item_id = NEW.item_id
    AND (NEW.sticky = 1 OR occurs_on = NEW.occurs_on);

  DELETE FROM item_play_card_states
  WHERE item_id = NEW.item_id
    AND (NEW.sticky = 1 OR occurs_on = NEW.occurs_on);
END;

CREATE VIEW IF NOT EXISTS complete_item_mutation AS
SELECT
  NULL AS item_id,
  NULL AS occurs_on,
  NULL AS sticky,
  NULL AS is_admin,
  NULL AS actor_member_id;

CREATE TRIGGER IF NOT EXISTS complete_item_mutation_insert
INSTEAD OF INSERT ON complete_item_mutation
BEGIN
  DELETE FROM item_submissions
  WHERE item_id = NEW.item_id
    AND (NEW.sticky = 1 OR occurs_on = NEW.occurs_on);

  INSERT OR IGNORE INTO item_completions (item_id, occurs_on, completed_by)
  SELECT id, NEW.occurs_on, assigner_id
  FROM items
  WHERE id = NEW.item_id
    AND (NEW.is_admin = 1 OR assigner_id = NEW.actor_member_id);
END;

CREATE VIEW IF NOT EXISTS uncomplete_item_mutation AS
SELECT
  NULL AS item_id,
  NULL AS occurs_on,
  NULL AS sticky,
  NULL AS is_admin,
  NULL AS actor_member_id;

CREATE TRIGGER IF NOT EXISTS uncomplete_item_mutation_insert
INSTEAD OF INSERT ON uncomplete_item_mutation
BEGIN
  DELETE FROM item_submissions
  WHERE item_id = NEW.item_id
    AND (NEW.sticky = 1 OR occurs_on = NEW.occurs_on);

  DELETE FROM item_completions
  WHERE item_id = NEW.item_id
    AND occurs_on = NEW.occurs_on
    AND (NEW.is_admin = 1 OR completed_by = NEW.actor_member_id);

  DELETE FROM item_play_attempts
  WHERE item_id = NEW.item_id
    AND (NEW.sticky = 1 OR occurs_on = NEW.occurs_on);

  DELETE FROM item_play_card_states
  WHERE item_id = NEW.item_id
    AND (NEW.sticky = 1 OR occurs_on = NEW.occurs_on);
END;
