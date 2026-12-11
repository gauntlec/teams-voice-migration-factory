-- Link a Site Data common area phone to the real tenant account found by Discovery (matched on lower(upn)), as
-- discovery_users.tenant_user_id does for users (0009). Set when a phone is added, imported or given a new UPN, by
-- "Link to tenant" on the Common area phones tab, and when Discovery adds an account as a common area phone.
ALTER TABLE {{SCHEMA}}.discovery_caps
  ADD COLUMN tenant_user_id uuid REFERENCES {{SCHEMA}}.tenant_users(id) ON DELETE SET NULL;
CREATE INDEX idx_discovery_caps_tenant_user ON {{SCHEMA}}.discovery_caps(tenant_user_id);
