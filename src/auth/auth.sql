-- PREP: getSession
SELECT data
FROM sessions
WHERE sid = $sid
  AND expires_at > $now;

-- PREP: setSession
INSERT INTO sessions (
  sid,
  member_id,
  data,
  expires_at
)
VALUES (
  $sid,
  $memberId,
  $data,
  $expiresAt
)
ON CONFLICT(sid) DO UPDATE SET
  member_id = excluded.member_id,
  data = excluded.data,
  expires_at = excluded.expires_at,
  last_seen = datetime('now');

-- PREP: destroySession
DELETE FROM sessions
WHERE sid = $sid;

-- PREP: clearExpiredSessions
DELETE FROM sessions
WHERE expires_at <= $now;
