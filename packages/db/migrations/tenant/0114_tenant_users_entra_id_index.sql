-- Names for a call flow (docs/DISCOVERY.md "Names for a call flow"): Discovery's call flow diagram looks up the people it names by their
-- Entra object id, a handful at a time, instead of reading every user. This index finds them without reading the whole table.
CREATE INDEX IF NOT EXISTS idx_tenant_users_entra_id ON {{SCHEMA}}.tenant_users (lower(entra_id)) WHERE removed_at IS NULL;
