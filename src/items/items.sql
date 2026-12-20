-- INIT: itemMutationSchema
CREATE TABLE IF NOT EXISTS create_item_requests (
  id INTEGER PRIMARY KEY,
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

DROP TRIGGER IF EXISTS create_item_requests_after_insert;
CREATE TRIGGER create_item_requests_after_insert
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

DROP TRIGGER IF EXISTS update_item_mutation_insert;
DROP VIEW IF EXISTS update_item_mutation;
CREATE VIEW update_item_mutation AS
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

CREATE TRIGGER update_item_mutation_insert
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

DROP TRIGGER IF EXISTS play_attempt_mutation_insert;
DROP VIEW IF EXISTS play_attempt_mutation;
CREATE VIEW play_attempt_mutation AS
SELECT
  NULL AS item_id,
  NULL AS attempt_occurs_on,
  NULL AS completion_occurs_on,
  NULL AS card_index,
  NULL AS submission,
  NULL AS correct,
  NULL AS sticky,
  NULL AS auto_complete;

CREATE TRIGGER play_attempt_mutation_insert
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

DROP TRIGGER IF EXISTS reopen_play_card_mutation_insert;
DROP VIEW IF EXISTS reopen_play_card_mutation;
CREATE VIEW reopen_play_card_mutation AS
SELECT
  NULL AS item_id,
  NULL AS occurs_on,
  NULL AS state_occurs_on,
  NULL AS card_index,
  NULL AS coach_feedback,
  NULL AS sticky,
  NULL AS is_admin,
  NULL AS actor_member_id;

CREATE TRIGGER reopen_play_card_mutation_insert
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

DROP TRIGGER IF EXISTS reset_play_mutation_insert;
DROP VIEW IF EXISTS reset_play_mutation;
CREATE VIEW reset_play_mutation AS
SELECT
  NULL AS item_id,
  NULL AS occurs_on,
  NULL AS sticky;

CREATE TRIGGER reset_play_mutation_insert
INSTEAD OF INSERT ON reset_play_mutation
BEGIN
  DELETE FROM item_play_attempts
  WHERE item_id = NEW.item_id
    AND (NEW.sticky = 1 OR occurs_on = NEW.occurs_on);

  DELETE FROM item_play_card_states
  WHERE item_id = NEW.item_id
    AND (NEW.sticky = 1 OR occurs_on = NEW.occurs_on);
END;

DROP TRIGGER IF EXISTS complete_item_mutation_insert;
DROP VIEW IF EXISTS complete_item_mutation;
CREATE VIEW complete_item_mutation AS
SELECT
  NULL AS item_id,
  NULL AS occurs_on,
  NULL AS sticky,
  NULL AS is_admin,
  NULL AS actor_member_id;

CREATE TRIGGER complete_item_mutation_insert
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

DROP TRIGGER IF EXISTS uncomplete_item_mutation_insert;
DROP VIEW IF EXISTS uncomplete_item_mutation;
CREATE VIEW uncomplete_item_mutation AS
SELECT
  NULL AS item_id,
  NULL AS occurs_on,
  NULL AS sticky,
  NULL AS is_admin,
  NULL AS actor_member_id;

CREATE TRIGGER uncomplete_item_mutation_insert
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

-- PREP: createItemAtomic
INSERT INTO create_item_requests (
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
  reward_amount,
  reward_cap,
  play_content
)
VALUES (
  MAX(
    COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'items'), 0),
    COALESCE((SELECT MAX(id) FROM items), 0)
  ) + 1,
  $emoji,
  $title,
  $note,
  $assignerId,
  $assigneeId,
  $startsOn,
  $rrule,
  $sticky,
  $rewardRecipientId,
  $rewardAmount,
  $rewardCap,
  $playContent
)
RETURNING id;

-- PREP: updateItemAtomic
INSERT INTO update_item_mutation (
  item_id,
  assigner_id,
  is_admin,
  emoji,
  title,
  note,
  assignee_id,
  starts_on,
  rrule,
  sticky,
  reward_recipient_id,
  reward_amount,
  reward_cap,
  update_play_content,
  play_content,
  clear_schedule_history
)
VALUES (
  $itemId,
  $assignerId,
  $isAdmin,
  $emoji,
  $title,
  $note,
  $assigneeId,
  $startsOn,
  $rrule,
  $sticky,
  $rewardRecipientId,
  $rewardAmount,
  $rewardCap,
  $updatePlayContent,
  $playContent,
  $clearScheduleHistory
);

-- PREP: recordPlayAttemptAtomic
INSERT INTO play_attempt_mutation (
  item_id,
  attempt_occurs_on,
  completion_occurs_on,
  card_index,
  submission,
  correct,
  sticky,
  auto_complete
)
VALUES (
  $itemId,
  $attemptOccursOn,
  $completionOccursOn,
  $cardIndex,
  $submission,
  $correct,
  $sticky,
  $autoComplete
);

-- PREP: reopenPlayCardAtomic
INSERT INTO reopen_play_card_mutation (
  item_id,
  occurs_on,
  state_occurs_on,
  card_index,
  coach_feedback,
  sticky,
  is_admin,
  actor_member_id
)
VALUES (
  $itemId,
  $occursOn,
  $stateOccursOn,
  $cardIndex,
  $coachFeedback,
  $sticky,
  $isAdmin,
  $actorMemberId
);

-- PREP: resetPlayAtomic
INSERT INTO reset_play_mutation (
  item_id,
  occurs_on,
  sticky
)
VALUES (
  $itemId,
  $occursOn,
  $sticky
);

-- PREP: completeItemAtomic
INSERT INTO complete_item_mutation (
  item_id,
  occurs_on,
  sticky,
  is_admin,
  actor_member_id
)
VALUES (
  $itemId,
  $occursOn,
  $sticky,
  $isAdmin,
  $actorMemberId
);

-- PREP: uncompleteItemAtomic
INSERT INTO uncomplete_item_mutation (
  item_id,
  occurs_on,
  sticky,
  is_admin,
  actor_member_id
)
VALUES (
  $itemId,
  $occursOn,
  $sticky,
  $isAdmin,
  $actorMemberId
);

-- PREP: getItem
SELECT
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
FROM items
WHERE id = $itemId;

-- PREP: getVisibleCandidate
SELECT
  item.id,
  item.emoji,
  item.title,
  item.note,
  item.assigner_id,
  item.assignee_id,
  item.starts_on,
  item.rrule,
  item.sticky,
  item.reward_recipient_id,
  item.reward_amount,
  artifact.content AS play_content,
  assignee.roblox_subject AS assignee_roblox_subject,
  assignee.username AS assignee_username,
  assignee.display_name AS assignee_display_name,
  assignee.avatar_url AS assignee_avatar_url,
  assigner.roblox_subject AS assigner_roblox_subject,
  assigner.username AS assigner_username,
  assigner.display_name AS assigner_display_name,
  assigner.avatar_url AS assigner_avatar_url,
  (
    SELECT MAX(submission.occurs_on)
    FROM item_submissions AS submission
    WHERE submission.item_id = item.id
      AND submission.occurs_on >= item.starts_on
      AND submission.occurs_on <= $occursOn
  ) AS latest_submission_on,
  completion.item_id AS completion_item_id
FROM items AS item
JOIN members AS assignee
  ON assignee.id = item.assignee_id
JOIN members AS assigner
  ON assigner.id = item.assigner_id
LEFT JOIN item_play_artifacts AS artifact
  ON artifact.item_id = item.id
LEFT JOIN item_completions AS completion
  ON completion.item_id = item.id
  AND completion.occurs_on = $occursOn
WHERE item.id = $itemId;

-- PREP: listVisibleCandidates
SELECT
  item.id,
  item.emoji,
  item.title,
  item.note,
  item.assigner_id,
  item.assignee_id,
  item.starts_on,
  item.rrule,
  item.sticky,
  item.reward_recipient_id,
  item.reward_amount,
  artifact.content AS play_content,
  assignee.roblox_subject AS assignee_roblox_subject,
  assignee.username AS assignee_username,
  assignee.display_name AS assignee_display_name,
  assignee.avatar_url AS assignee_avatar_url,
  assigner.roblox_subject AS assigner_roblox_subject,
  assigner.username AS assigner_username,
  assigner.display_name AS assigner_display_name,
  assigner.avatar_url AS assigner_avatar_url,
  (
    SELECT MAX(submission.occurs_on)
    FROM item_submissions AS submission
    WHERE submission.item_id = item.id
      AND submission.occurs_on >= item.starts_on
      AND submission.occurs_on <= $occursOn
  ) AS latest_submission_on,
  completion.item_id AS completion_item_id
FROM items AS item
JOIN members AS assignee
  ON assignee.id = item.assignee_id
JOIN members AS assigner
  ON assigner.id = item.assigner_id
LEFT JOIN item_play_artifacts AS artifact
  ON artifact.item_id = item.id
LEFT JOIN item_completions AS completion
  ON completion.item_id = item.id
  AND completion.occurs_on = $occursOn
WHERE (item.assignee_id = $memberId OR item.assigner_id = $memberId)
  AND (
    item.rrule IS NOT NULL
    OR item.starts_on >= $occursOn
    OR NOT EXISTS (
      SELECT 1
      FROM item_completions AS prior_completion
      WHERE prior_completion.item_id = item.id
        AND prior_completion.occurs_on >= item.starts_on
        AND prior_completion.occurs_on < $occursOn
    )
  )
ORDER BY item.created_at, item.id;

-- PREP: listAllActiveCandidates
SELECT
  item.id,
  item.emoji,
  item.title,
  item.note,
  item.assigner_id,
  item.assignee_id,
  item.starts_on,
  item.rrule,
  item.sticky,
  item.reward_recipient_id,
  item.reward_amount,
  artifact.content AS play_content,
  assignee.roblox_subject AS assignee_roblox_subject,
  assignee.username AS assignee_username,
  assignee.display_name AS assignee_display_name,
  assignee.avatar_url AS assignee_avatar_url,
  assigner.roblox_subject AS assigner_roblox_subject,
  assigner.username AS assigner_username,
  assigner.display_name AS assigner_display_name,
  assigner.avatar_url AS assigner_avatar_url,
  (
    SELECT MAX(submission.occurs_on)
    FROM item_submissions AS submission
    WHERE submission.item_id = item.id
      AND submission.occurs_on >= item.starts_on
      AND submission.occurs_on <= $occursOn
  ) AS latest_submission_on,
  completion.item_id AS completion_item_id
FROM items AS item
JOIN members AS assignee
  ON assignee.id = item.assignee_id
JOIN members AS assigner
  ON assigner.id = item.assigner_id
LEFT JOIN item_play_artifacts AS artifact
  ON artifact.item_id = item.id
LEFT JOIN item_completions AS completion
  ON completion.item_id = item.id
  AND completion.occurs_on = $occursOn
WHERE item.rrule IS NOT NULL
  OR item.starts_on >= $occursOn
  OR NOT EXISTS (
    SELECT 1
    FROM item_completions AS prior_completion
    WHERE prior_completion.item_id = item.id
      AND prior_completion.occurs_on >= item.starts_on
      AND prior_completion.occurs_on < $occursOn
  )
ORDER BY item.created_at, item.id;

-- PREP: deleteItem
DELETE FROM items
WHERE id = $itemId
  AND assigner_id = $assignerId;

-- PREP: deleteItemAdmin
DELETE FROM items
WHERE id = $itemId;

-- PREP: submitItemOccurrence
INSERT INTO item_submissions (
  item_id,
  occurs_on,
  submitted_by
)
SELECT
  id,
  $occursOn,
  $submittedBy
FROM items
WHERE id = $itemId
  AND assignee_id = $submittedBy
  AND assigner_id != $submittedBy
ON CONFLICT(item_id, occurs_on) DO NOTHING
RETURNING item_id, occurs_on, submitted_by, submitted_at;

-- PREP: unsubmitItemOccurrence
DELETE FROM item_submissions
WHERE item_id = $itemId
  AND occurs_on = $occursOn
  AND submitted_by = $submittedBy;

-- PREP: unsubmitItemForAssignee
DELETE FROM item_submissions
WHERE item_id = $itemId
  AND submitted_by = $submittedBy;

-- PREP: clearItemSubmission
DELETE FROM item_submissions
WHERE item_id = $itemId
  AND occurs_on = $occursOn;

-- PREP: clearItemSubmissionsForItem
DELETE FROM item_submissions
WHERE item_id = $itemId;

-- PREP: getItemCompletion
SELECT
  item_id,
  occurs_on,
  completed_by,
  completed_at
FROM item_completions
WHERE item_id = $itemId
  AND occurs_on = $occursOn;

-- PREP: listItemCompletionDates
SELECT occurs_on
FROM item_completions
WHERE item_id = $itemId
  AND occurs_on <= $occursOn
ORDER BY occurs_on DESC;

-- PREP: listCompletionDatesUpTo
SELECT item_id, occurs_on
FROM item_completions
WHERE occurs_on <= $occursOn
ORDER BY occurs_on DESC;

-- PREP: listRewardPayoutItems
SELECT
  item.id,
  item.emoji,
  item.title,
  item.note,
  item.starts_on,
  item.reward_recipient_id,
  item.reward_amount,
  recipient.username AS recipient_username,
  recipient.display_name AS recipient_display_name,
  payer.id AS payer_id,
  payer.username AS payer_username,
  payer.display_name AS payer_display_name,
  (
    SELECT MAX(completion.occurs_on)
    FROM item_completions AS completion
    WHERE completion.item_id = item.id
      AND completion.occurs_on >= item.starts_on
      AND completion.occurs_on <= $occursOn
  ) AS last_completed_on
FROM items AS item
JOIN members AS recipient
  ON recipient.id = item.reward_recipient_id
JOIN members AS payer
  ON payer.id = item.assignee_id
WHERE item.reward_recipient_id IS NOT NULL
  AND item.reward_amount IS NOT NULL
  AND ($recipientId IS NULL OR item.reward_recipient_id = $recipientId)
ORDER BY item.starts_on DESC, item.id DESC;

-- PREP: listItemPlayAttempts
SELECT
  attempt.id,
  attempt.item_id,
  attempt.occurs_on,
  attempt.card_index,
  attempt.submission,
  attempt.correct,
  attempt.created_at
FROM item_play_attempts AS attempt
JOIN items AS item
  ON item.id = attempt.item_id
WHERE attempt.item_id = $itemId
  AND (
    ((item.rrule IS NULL OR item.sticky = 1) AND attempt.occurs_on >= item.starts_on AND attempt.occurs_on <= $occursOn)
    OR attempt.occurs_on = $occursOn
  )
ORDER BY attempt.id ASC;

-- PREP: listPlayAttemptsForOccurrence
SELECT
  attempt.id,
  attempt.item_id,
  attempt.occurs_on,
  attempt.card_index,
  attempt.submission,
  attempt.correct,
  attempt.created_at
FROM item_play_attempts AS attempt
JOIN items AS item
  ON item.id = attempt.item_id
WHERE ((item.rrule IS NULL OR item.sticky = 1) AND attempt.occurs_on >= item.starts_on AND attempt.occurs_on <= $occursOn)
   OR attempt.occurs_on = $occursOn
ORDER BY attempt.id ASC;

-- PREP: listItemPlayCardStates
SELECT
  state.item_id,
  state.occurs_on,
  state.card_index,
  state.first_viewed_at,
  state.coach_feedback
FROM item_play_card_states AS state
JOIN items AS item
  ON item.id = state.item_id
WHERE state.item_id = $itemId
  AND (
    ((item.rrule IS NULL OR item.sticky = 1) AND state.occurs_on >= item.starts_on AND state.occurs_on <= $occursOn)
    OR state.occurs_on = $occursOn
  )
ORDER BY state.card_index ASC, state.occurs_on DESC;

-- PREP: listPlayCardStatesForOccurrence
SELECT
  state.item_id,
  state.occurs_on,
  state.card_index,
  state.first_viewed_at,
  state.coach_feedback
FROM item_play_card_states AS state
JOIN items AS item
  ON item.id = state.item_id
WHERE ((item.rrule IS NULL OR item.sticky = 1) AND state.occurs_on >= item.starts_on AND state.occurs_on <= $occursOn)
   OR state.occurs_on = $occursOn
ORDER BY state.item_id ASC, state.card_index ASC, state.occurs_on DESC;

-- PREP: recordItemPlayCardView
INSERT INTO item_play_card_states (
  item_id,
  occurs_on,
  card_index,
  first_viewed_at,
  updated_at
)
VALUES (
  $itemId,
  $occursOn,
  $cardIndex,
  datetime('now'),
  datetime('now')
)
ON CONFLICT(item_id, occurs_on, card_index) DO UPDATE SET
  first_viewed_at = COALESCE(item_play_card_states.first_viewed_at, excluded.first_viewed_at),
  updated_at = datetime('now');
