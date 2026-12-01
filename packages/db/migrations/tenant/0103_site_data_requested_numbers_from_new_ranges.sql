-- Bug report "Users Entered before number ranges caused error": a number typed in for a Site Data user before the site had a range
-- covering it was kept only as the user's requested number, and adding the range later didn't give it to them. From now on adding,
-- importing or extending a range does; this gives the users already waiting their number, when it is free in their site's ranges.
-- Numbers Teams has (live_status) or that are cooling off are left alone: the user keeps the "Requested" note and an engineer decides.
WITH waiting AS (
  SELECT u.id AS user_id, ds.sitecode, right(regexp_replace(u.requested_number, '\D', '', 'g'), 10) AS k, u.created_at
    FROM {{SCHEMA}}.discovery_users u
    JOIN {{SCHEMA}}.discovery_sites ds ON ds.id = u.site_id
   WHERE coalesce(btrim(u.requested_number), '') <> ''
     AND NOT EXISTS (SELECT 1 FROM {{SCHEMA}}.phone_numbers p WHERE p.holder_type = 'user' AND p.holder_id = u.id)
), free AS (
  SELECT n.id AS number_id, r.sitecode, right(regexp_replace(n.e164, '\D', '', 'g'), 10) AS k
    FROM {{SCHEMA}}.phone_numbers n
    JOIN {{SCHEMA}}.discovery_number_ranges r ON r.id = n.range_id
   WHERE n.status = 'available' AND n.holder_id IS NULL AND n.live_status IS NULL
     AND (n.cooling_until IS NULL OR n.cooling_until <= now())
), by_number AS (
  -- one user per number: whoever was added first
  SELECT DISTINCT ON (f.number_id) f.number_id, w.user_id
    FROM free f
    JOIN waiting w ON w.sitecode = f.sitecode AND w.k = f.k AND w.k <> ''
   ORDER BY f.number_id, w.created_at, w.user_id
), pick AS (
  -- and one number per user
  SELECT DISTINCT ON (user_id) number_id, user_id FROM by_number ORDER BY user_id, number_id
)
UPDATE {{SCHEMA}}.phone_numbers n
   SET holder_type = 'user', holder_id = pick.user_id, status = 'assigned', live_only = false
  FROM pick
 WHERE n.id = pick.number_id;
