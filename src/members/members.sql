-- PREP: upsertMember
INSERT INTO members (
  roblox_subject,
  username,
  display_name,
  avatar_url,
  active
)
VALUES (
  $robloxSubject,
  $username,
  $displayName,
  $avatarUrl,
  1
)
ON CONFLICT(roblox_subject) DO UPDATE SET
  username = excluded.username,
  display_name = excluded.display_name,
  avatar_url = excluded.avatar_url,
  active = 1,
  updated_at = datetime('now')
RETURNING
  id,
  roblox_subject,
  username,
  display_name,
  avatar_url,
  active;

-- PREP: getMemberById
SELECT
  id,
  roblox_subject,
  username,
  display_name,
  avatar_url,
  active
FROM members
WHERE id = $memberId
  AND active = 1;

-- PREP: getMemberBySubject
SELECT
  id,
  roblox_subject,
  username,
  display_name,
  avatar_url,
  active
FROM members
WHERE roblox_subject = $robloxSubject
  AND active = 1;

-- PREP: listActiveMembers
SELECT
  id,
  roblox_subject,
  username,
  display_name,
  avatar_url,
  active
FROM members
WHERE active = 1
ORDER BY display_name COLLATE NOCASE, username COLLATE NOCASE, id;

-- PREP: synchronizeMemberRoster
WITH roster(subject) AS (
  SELECT CAST(value AS TEXT)
  FROM json_each($roster)
)
UPDATE members
SET active = EXISTS (
      SELECT 1
      FROM roster
      WHERE roster.subject = members.roblox_subject
    ),
    updated_at = datetime('now')
WHERE active <> EXISTS (
  SELECT 1
  FROM roster
  WHERE roster.subject = members.roblox_subject
);
