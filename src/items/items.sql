-- INIT: taskAppMutationSchema
DROP TRIGGER IF EXISTS upsert_reward_payout_mutation_insert;
DROP VIEW IF EXISTS upsert_reward_payout_mutation;
CREATE VIEW upsert_reward_payout_mutation AS
SELECT
  NULL AS task_alias,
  NULL AS emoji,
  NULL AS title,
  NULL AS note,
  NULL AS starts_on,
  NULL AS payer_subject,
  NULL AS recipient_subject,
  NULL AS amount,
  NULL AS reward_cap;

CREATE TRIGGER upsert_reward_payout_mutation_insert
INSTEAD OF INSERT ON upsert_reward_payout_mutation
BEGIN
  SELECT CASE
    WHEN NEW.reward_cap IS NOT NULL
      AND (
        COALESCE(
          (
            SELECT SUM(existing.amount)
            FROM reward_payouts AS existing
            WHERE existing.recipient_subject = NEW.recipient_subject
              AND existing.starts_on = NEW.starts_on
              AND existing.task_alias <> NEW.task_alias
          ),
          0
        ) + NEW.amount
      ) > NEW.reward_cap
    THEN RAISE(ABORT, 'REWARD_CAP_EXCEEDED')
  END;

  INSERT INTO reward_payouts (
    task_alias,
    emoji,
    title,
    note,
    starts_on,
    payer_subject,
    recipient_subject,
    amount
  )
  VALUES (
    NEW.task_alias,
    NEW.emoji,
    NEW.title,
    NEW.note,
    NEW.starts_on,
    NEW.payer_subject,
    NEW.recipient_subject,
    NEW.amount
  )
  ON CONFLICT(task_alias) DO UPDATE SET
    emoji = excluded.emoji,
    title = excluded.title,
    note = excluded.note,
    starts_on = excluded.starts_on,
    payer_subject = excluded.payer_subject,
    recipient_subject = excluded.recipient_subject,
    amount = excluded.amount;
END;

DROP TRIGGER IF EXISTS play_attempt_mutation_insert;
DROP VIEW IF EXISTS play_attempt_mutation;
CREATE VIEW play_attempt_mutation AS
SELECT
  NULL AS task_alias,
  NULL AS attempt_occurs_on,
  NULL AS completion_occurs_on,
  NULL AS card_index,
  NULL AS submission,
  NULL AS correct,
  NULL AS auto_complete,
  NULL AS completed_by_subject;

CREATE TRIGGER play_attempt_mutation_insert
INSTEAD OF INSERT ON play_attempt_mutation
BEGIN
  INSERT INTO task_play_attempts (
    task_alias,
    occurs_on,
    card_index,
    submission,
    correct
  )
  VALUES (
    NEW.task_alias,
    NEW.attempt_occurs_on,
    NEW.card_index,
    NEW.submission,
    NEW.correct
  );

  UPDATE task_play_card_states
  SET
    coach_feedback = NULL,
    updated_at = datetime('now')
  WHERE NEW.correct = 1
    AND task_alias = NEW.task_alias
    AND card_index = NEW.card_index
    AND occurs_on <= NEW.completion_occurs_on;

  INSERT OR IGNORE INTO task_completions (task_alias, occurs_on, completed_by_subject)
  SELECT NEW.task_alias, NEW.completion_occurs_on, NEW.completed_by_subject
  WHERE NEW.auto_complete = 1;
END;

DROP TRIGGER IF EXISTS reopen_play_card_mutation_insert;
DROP VIEW IF EXISTS reopen_play_card_mutation;
CREATE VIEW reopen_play_card_mutation AS
SELECT
  NULL AS task_alias,
  NULL AS occurs_on,
  NULL AS state_occurs_on,
  NULL AS card_index,
  NULL AS coach_feedback,
  NULL AS carry_forward;

CREATE TRIGGER reopen_play_card_mutation_insert
INSTEAD OF INSERT ON reopen_play_card_mutation
BEGIN
  DELETE FROM task_play_attempts
  WHERE task_alias = NEW.task_alias
    AND card_index = NEW.card_index
    AND (NEW.carry_forward = 1 OR occurs_on = NEW.occurs_on);

  DELETE FROM task_completions
  WHERE task_alias = NEW.task_alias
    AND occurs_on = NEW.occurs_on;

  INSERT INTO task_play_card_states (
    task_alias,
    occurs_on,
    card_index,
    first_viewed_at,
    coach_feedback
  )
  VALUES (
    NEW.task_alias,
    NEW.state_occurs_on,
    NEW.card_index,
    NULL,
    NEW.coach_feedback
  )
  ON CONFLICT(task_alias, occurs_on, card_index) DO UPDATE SET
    first_viewed_at = NULL,
    coach_feedback = excluded.coach_feedback,
    updated_at = datetime('now');
END;

DROP TRIGGER IF EXISTS reset_play_mutation_insert;
DROP VIEW IF EXISTS reset_play_mutation;
CREATE VIEW reset_play_mutation AS
SELECT
  NULL AS task_alias,
  NULL AS occurs_on,
  NULL AS carry_forward;

CREATE TRIGGER reset_play_mutation_insert
INSTEAD OF INSERT ON reset_play_mutation
BEGIN
  DELETE FROM task_play_attempts
  WHERE task_alias = NEW.task_alias
    AND (NEW.carry_forward = 1 OR occurs_on = NEW.occurs_on);

  DELETE FROM task_play_card_states
  WHERE task_alias = NEW.task_alias
    AND (NEW.carry_forward = 1 OR occurs_on = NEW.occurs_on);
END;

DROP TRIGGER IF EXISTS uncomplete_task_mutation_insert;
DROP VIEW IF EXISTS uncomplete_task_mutation;
CREATE VIEW uncomplete_task_mutation AS
SELECT
  NULL AS task_alias,
  NULL AS occurs_on,
  NULL AS carry_forward;

CREATE TRIGGER uncomplete_task_mutation_insert
INSTEAD OF INSERT ON uncomplete_task_mutation
BEGIN
  DELETE FROM task_completions
  WHERE task_alias = NEW.task_alias
    AND occurs_on = NEW.occurs_on;

  DELETE FROM task_play_attempts
  WHERE task_alias = NEW.task_alias
    AND (NEW.carry_forward = 1 OR occurs_on = NEW.occurs_on);

  DELETE FROM task_play_card_states
  WHERE task_alias = NEW.task_alias
    AND (NEW.carry_forward = 1 OR occurs_on = NEW.occurs_on);
END;

DROP TRIGGER IF EXISTS delete_task_app_state_mutation_insert;
DROP VIEW IF EXISTS delete_task_app_state_mutation;
CREATE VIEW delete_task_app_state_mutation AS
SELECT
  NULL AS task_alias;

CREATE TRIGGER delete_task_app_state_mutation_insert
INSTEAD OF INSERT ON delete_task_app_state_mutation
BEGIN
  DELETE FROM reward_payouts
  WHERE task_alias = NEW.task_alias;

  DELETE FROM task_completions
  WHERE task_alias = NEW.task_alias;

  DELETE FROM task_play_artifacts
  WHERE task_alias = NEW.task_alias;

  DELETE FROM task_play_attempts
  WHERE task_alias = NEW.task_alias;

  DELETE FROM task_play_card_states
  WHERE task_alias = NEW.task_alias;
END;

-- PREP: allocateTaskSequence
UPDATE task_alias_counter
SET next_seq = next_seq + 1
WHERE id = 1
RETURNING next_seq - 1 AS seq;

-- PREP: listLegacyPlurnkMembers
SELECT
  roblox_subject,
  username,
  display_name,
  avatar_url,
  active
FROM legacy_plurnk_members
ORDER BY rowid ASC;

-- PREP: deleteLegacyPlurnkMember
DELETE FROM legacy_plurnk_members
WHERE roblox_subject = $robloxSubject;

-- PREP: listLegacyPlurnkItems
SELECT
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
FROM legacy_plurnk_items
ORDER BY rowid ASC;

-- PREP: deleteLegacyPlurnkItem
DELETE FROM legacy_plurnk_items
WHERE task_alias = $taskAlias;

-- PREP: upsertRewardPayoutAtomic
INSERT INTO upsert_reward_payout_mutation (
  task_alias,
  emoji,
  title,
  note,
  starts_on,
  payer_subject,
  recipient_subject,
  amount,
  reward_cap
)
VALUES (
  $taskAlias,
  $emoji,
  $title,
  $note,
  $startsOn,
  $payerSubject,
  $recipientSubject,
  $amount,
  $rewardCap
);

-- PREP: deleteRewardPayout
DELETE FROM reward_payouts
WHERE task_alias = $taskAlias;

-- PREP: listUnsettledRewardPayoutAliases
SELECT payout.task_alias
FROM reward_payouts AS payout
WHERE NOT EXISTS (
  SELECT 1
  FROM task_completions AS completion
  WHERE completion.task_alias = payout.task_alias
    AND completion.occurs_on >= payout.starts_on
);

-- PREP: deleteUnsettledRewardPayout
DELETE FROM reward_payouts
WHERE task_alias = $taskAlias
  AND NOT EXISTS (
    SELECT 1
    FROM task_completions AS completion
    WHERE completion.task_alias = reward_payouts.task_alias
      AND completion.occurs_on >= reward_payouts.starts_on
  );

-- PREP: getRewardPayout
SELECT
  task_alias,
  emoji,
  title,
  note,
  starts_on,
  payer_subject,
  recipient_subject,
  amount,
  created_at
FROM reward_payouts
WHERE task_alias = $taskAlias;

-- PREP: listRewardPayouts
SELECT
  payout.task_alias,
  payout.emoji,
  payout.title,
  payout.note,
  payout.starts_on,
  payout.payer_subject,
  payout.recipient_subject,
  payout.amount,
  (
    SELECT MAX(completion.occurs_on)
    FROM task_completions AS completion
    WHERE completion.task_alias = payout.task_alias
      AND completion.occurs_on >= payout.starts_on
      AND completion.occurs_on <= $occursOn
  ) AS last_completed_on
FROM reward_payouts AS payout
WHERE ($recipientSubject IS NULL OR payout.recipient_subject = $recipientSubject)
ORDER BY payout.starts_on DESC, payout.created_at DESC, payout.task_alias DESC;

-- PREP: recordTaskCompletion
INSERT INTO task_completions (
  task_alias,
  occurs_on,
  completed_by_subject
)
VALUES (
  $taskAlias,
  $occursOn,
  $completedBySubject
)
ON CONFLICT(task_alias, occurs_on) DO NOTHING;

-- PREP: getTaskCompletion
SELECT
  task_alias,
  occurs_on,
  completed_by_subject,
  completed_at
FROM task_completions
WHERE task_alias = $taskAlias
  AND occurs_on = $occursOn;

-- PREP: hasPriorTaskCompletion
SELECT 1 AS completed
FROM task_completions
WHERE task_alias = $taskAlias
  AND occurs_on >= $startsOn
  AND occurs_on < $occursOn
LIMIT 1;

-- PREP: listTaskCompletionDates
SELECT occurs_on
FROM task_completions
WHERE task_alias = $taskAlias
  AND occurs_on <= $occursOn
ORDER BY occurs_on DESC;

-- PREP: listAllCompletionDatesUpTo
SELECT task_alias, occurs_on
FROM task_completions
WHERE occurs_on <= $occursOn
ORDER BY occurs_on DESC;

-- PREP: getTaskPlayArtifact
SELECT
  task_alias,
  content,
  updated_at
FROM task_play_artifacts
WHERE task_alias = $taskAlias;

-- PREP: listAllTaskPlayArtifacts
SELECT
  task_alias,
  content
FROM task_play_artifacts;

-- PREP: upsertTaskPlayArtifact
INSERT INTO task_play_artifacts (
  task_alias,
  content
)
VALUES (
  $taskAlias,
  $content
)
ON CONFLICT(task_alias) DO UPDATE SET
  content = excluded.content,
  updated_at = datetime('now');

-- PREP: deleteTaskPlayArtifact
DELETE FROM task_play_artifacts
WHERE task_alias = $taskAlias;

-- PREP: recordPlayAttemptAtomic
INSERT INTO play_attempt_mutation (
  task_alias,
  attempt_occurs_on,
  completion_occurs_on,
  card_index,
  submission,
  correct,
  auto_complete,
  completed_by_subject
)
VALUES (
  $taskAlias,
  $attemptOccursOn,
  $completionOccursOn,
  $cardIndex,
  $submission,
  $correct,
  $autoComplete,
  $completedBySubject
);

-- PREP: reopenPlayCardAtomic
INSERT INTO reopen_play_card_mutation (
  task_alias,
  occurs_on,
  state_occurs_on,
  card_index,
  coach_feedback,
  carry_forward
)
VALUES (
  $taskAlias,
  $occursOn,
  $stateOccursOn,
  $cardIndex,
  $coachFeedback,
  $carryForward
);

-- PREP: resetPlayAtomic
INSERT INTO reset_play_mutation (
  task_alias,
  occurs_on,
  carry_forward
)
VALUES (
  $taskAlias,
  $occursOn,
  $carryForward
);

-- PREP: uncompleteTaskAtomic
INSERT INTO uncomplete_task_mutation (
  task_alias,
  occurs_on,
  carry_forward
)
VALUES (
  $taskAlias,
  $occursOn,
  $carryForward
);

-- PREP: deleteTaskAppState
INSERT INTO delete_task_app_state_mutation (
  task_alias
)
VALUES (
  $taskAlias
);

-- PREP: listTaskPlayAttempts
SELECT
  id,
  task_alias,
  occurs_on,
  card_index,
  submission,
  correct,
  created_at
FROM task_play_attempts
WHERE task_alias = $taskAlias
  AND (
    ($carryForward = 1 AND occurs_on >= $startsOn AND occurs_on <= $occursOn)
    OR occurs_on = $occursOn
  )
ORDER BY id ASC;

-- PREP: listAllPlayAttemptsUpTo
SELECT
  id,
  task_alias,
  occurs_on,
  card_index,
  submission,
  correct,
  created_at
FROM task_play_attempts
WHERE occurs_on <= $occursOn
ORDER BY id ASC;

-- PREP: listTaskPlayCardStates
SELECT
  task_alias,
  occurs_on,
  card_index,
  first_viewed_at,
  coach_feedback
FROM task_play_card_states
WHERE task_alias = $taskAlias
  AND (
    ($carryForward = 1 AND occurs_on >= $startsOn AND occurs_on <= $occursOn)
    OR occurs_on = $occursOn
  )
ORDER BY card_index ASC, occurs_on DESC;

-- PREP: listAllPlayCardStatesUpTo
SELECT
  task_alias,
  occurs_on,
  card_index,
  first_viewed_at,
  coach_feedback
FROM task_play_card_states
WHERE occurs_on <= $occursOn
ORDER BY task_alias ASC, card_index ASC, occurs_on DESC;

-- PREP: recordTaskPlayCardView
INSERT INTO task_play_card_states (
  task_alias,
  occurs_on,
  card_index,
  first_viewed_at,
  updated_at
)
VALUES (
  $taskAlias,
  $occursOn,
  $cardIndex,
  datetime('now'),
  datetime('now')
)
ON CONFLICT(task_alias, occurs_on, card_index) DO UPDATE SET
  first_viewed_at = COALESCE(task_play_card_states.first_viewed_at, excluded.first_viewed_at),
  updated_at = datetime('now');
