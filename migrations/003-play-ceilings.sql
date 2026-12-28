-- MIGRATE: 3 playCeilings
DROP TRIGGER IF EXISTS upsert_reward_payout_mutation_insert;
DROP VIEW IF EXISTS upsert_reward_payout_mutation;
DROP TRIGGER IF EXISTS play_attempt_mutation_insert;
DROP VIEW IF EXISTS play_attempt_mutation;
DROP TRIGGER IF EXISTS reopen_play_card_mutation_insert;
DROP VIEW IF EXISTS reopen_play_card_mutation;
DROP TRIGGER IF EXISTS reset_play_mutation_insert;
DROP VIEW IF EXISTS reset_play_mutation;
DROP TRIGGER IF EXISTS uncomplete_task_mutation_insert;
DROP VIEW IF EXISTS uncomplete_task_mutation;
DROP TRIGGER IF EXISTS delete_task_app_state_mutation_insert;
DROP VIEW IF EXISTS delete_task_app_state_mutation;

CREATE TABLE task_play_artifacts_v3 (
  task_alias TEXT PRIMARY KEY CHECK (length(task_alias) BETWEEN 1 AND 128),
  content TEXT NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 256000),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

INSERT INTO task_play_artifacts_v3 (task_alias, content, updated_at)
SELECT task_alias, content, updated_at
FROM task_play_artifacts;

DROP TABLE task_play_artifacts;

ALTER TABLE task_play_artifacts_v3 RENAME TO task_play_artifacts;

CREATE TABLE task_play_card_states_v3 (
  task_alias TEXT NOT NULL CHECK (length(task_alias) BETWEEN 1 AND 128),
  occurs_on TEXT NOT NULL CHECK (
    occurs_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  ),
  card_index INTEGER NOT NULL CHECK (card_index >= 0),
  first_viewed_at TEXT,
  coach_feedback TEXT CHECK (
    coach_feedback IS NULL OR length(trim(coach_feedback)) BETWEEN 1 AND 8000
  ),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (task_alias, occurs_on, card_index)
) STRICT;

INSERT INTO task_play_card_states_v3 (
  task_alias,
  occurs_on,
  card_index,
  first_viewed_at,
  coach_feedback,
  updated_at
)
SELECT
  task_alias,
  occurs_on,
  card_index,
  first_viewed_at,
  coach_feedback,
  updated_at
FROM task_play_card_states;

DROP TABLE task_play_card_states;

ALTER TABLE task_play_card_states_v3 RENAME TO task_play_card_states;
