-- The people in the Microsoft 365 groups the voice apps use (call queue agent groups and shared voicemail groups), read from
-- Microsoft Graph with the groups. The Service Handover pack lists them under each group, and the call flow diagrams show a
-- queue's groups with their members. Only groups the voice apps use are read, so a tenant with thousands of groups stays quick.
-- NULL = not read (a group no voice app uses, or Graph wasn't signed in). Each entry is {"name": ..., "upn": ...}.
ALTER TABLE {{SCHEMA}}.tenant_groups
  ADD COLUMN IF NOT EXISTS members jsonb;
