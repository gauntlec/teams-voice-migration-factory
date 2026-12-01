-- Bug report "Users Entered before number ranges caused error": a Site Data user added with a requested number before the site
-- had a range covering it kept the request but was never given the number, and showed "already in use" once the range was added.
-- Adding a range now gives those numbers; this gives them to users already waiting. Only a user holding no number, only a free
-- number (nobody holds it, not reserved, parked or cooling off) in one of the user's own site's ranges, and each number to one
-- user (the one added first). Discovery's next sync re-checks the numbers against Teams.
WITH wanted AS (
  SELECT u.id AS user_id, u.created_at, right(regexp_replace(u.requested_number, '\D', '', 'g'), 10) AS k, ds.sitecode
    FROM {{SCHEMA}}.discovery_users u
    JOIN {{SCHEMA}}.discovery_sites ds ON ds.id = u.site_id
   WHERE coalesce(regexp_replace(u.requested_number, '\D', '', 'g'), '') <> ''
     AND NOT EXISTS (SELECT 1 FROM {{SCHEMA}}.phone_numbers h WHERE h.holder_type = 'user' AND h.holder_id = u.id)
), pairs AS (
  SELECT DISTINCT ON (n.id) n.id AS number_id, w.user_id, w.created_at
    FROM wanted w
    JOIN {{SCHEMA}}.discovery_number_ranges r ON r.sitecode = w.sitecode
    JOIN {{SCHEMA}}.phone_numbers n ON n.range_id = r.id AND right(regexp_replace(n.e164, '\D', '', 'g'), 10) = w.k
   WHERE n.holder_id IS NULL
     AND (n.status = 'available' OR n.live_only)
     AND (n.cooling_until IS NULL OR n.cooling_until <= now())
   ORDER BY n.id, w.created_at, w.user_id
), one_each AS (
  SELECT DISTINCT ON (user_id) number_id, user_id FROM pairs ORDER BY user_id, number_id
)
UPDATE {{SCHEMA}}.phone_numbers n
   SET holder_type = 'user', holder_id = o.user_id, status = 'assigned', live_only = false
  FROM one_each o
 WHERE n.id = o.number_id;
