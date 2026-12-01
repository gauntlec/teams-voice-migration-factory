-- E911 per site (docs/E911-LOCATIONS.md, chunk C0). Nothing here changes Teams.
--   e911_enabled            the switch on Tenancy > Sites: null = automatic (on for a US site, off elsewhere), true = on, false = off
--   e911_requested          what Site Data asks the site for, only the choices that differ from the defaults ({"places": "optional", ...})
--   e911_address_confirmed_* the site contact's confirmation that the civic address is right: who, when, and the address as it read
--                           then. Cleared when the address changes, so a confirmation always matches what is there now.
--   e911_notification       who is told of an emergency call, in the customer's words (mode, people or groups, dial-out number, note)
ALTER TABLE {{SCHEMA}}.discovery_sites
  ADD COLUMN IF NOT EXISTS e911_enabled boolean,
  ADD COLUMN IF NOT EXISTS e911_requested jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS e911_address_confirmed_by uuid,
  ADD COLUMN IF NOT EXISTS e911_address_confirmed_by_name text,
  ADD COLUMN IF NOT EXISTS e911_address_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS e911_address_confirmed_text text,
  ADD COLUMN IF NOT EXISTS e911_notification jsonb;
