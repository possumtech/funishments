-- PREP: getSession
SELECT data
FROM sessions
WHERE sid = $sid
  AND expires_at > $now;

-- PREP: setSession
INSERT INTO sessions (
  sid,
  actor_subject,
  data,
  expires_at
)
VALUES (
  $sid,
  $actorSubject,
  $data,
  $expiresAt
)
ON CONFLICT(sid) DO UPDATE SET
  actor_subject = excluded.actor_subject,
  data = excluded.data,
  expires_at = excluded.expires_at,
  last_seen = datetime('now');

-- PREP: destroySession
DELETE FROM sessions
WHERE sid = $sid;

-- PREP: clearExpiredSessions
DELETE FROM sessions
WHERE expires_at <= $now;
