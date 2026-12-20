-- PREP: createItemAtomic
INSERT INTO create_item_requests (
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
