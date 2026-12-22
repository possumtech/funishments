PRAGMA user_version = 1;

INSERT INTO members (id, roblox_subject, username, display_name, avatar_url, active)
VALUES
  (1, '1001', 'parent_legacy', 'Parent Legacy', 'https://tr.rbxcdn.com/parent.png', 1),
  (2, '1002', 'kid_legacy', 'Kid Legacy', NULL, 1);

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
  7,
  '🎁',
  'Pay Kid Legacy 50 points for Legacy Quest',
  'Migrated from v1 schema',
  1,
  1,
  '2026-01-01',
  NULL,
  1,
  2,
  50
);

INSERT INTO item_play_artifacts (item_id, content)
VALUES (7, 'Legacy reading card');
