-- E911 chunk C1b (docs/E911-LOCATIONS.md, sections 3, 3a and 4): Design & Build's copy of each civic address, split into the
-- fields Teams needs. Site Data keeps the address as the customer typed it; this is the engineer's working copy, one per
-- site address (address_id null = the site's main address).
CREATE TABLE IF NOT EXISTS {{SCHEMA}}.build_e911_addresses (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id             uuid NOT NULL REFERENCES {{SCHEMA}}.discovery_sites(id) ON DELETE CASCADE,
  address_id          uuid REFERENCES {{SCHEMA}}.discovery_site_addresses(id) ON DELETE CASCADE,
  -- the Site Data address these fields were split from, so a later change there is noticed
  source_text         text NOT NULL DEFAULT '',
  company_name        text NOT NULL DEFAULT '',
  house_number        text NOT NULL DEFAULT '',
  house_number_suffix text NOT NULL DEFAULT '',
  pre_directional     text NOT NULL DEFAULT '',
  street_name         text NOT NULL DEFAULT '',
  street_suffix       text NOT NULL DEFAULT '',
  post_directional    text NOT NULL DEFAULT '',
  city                text NOT NULL DEFAULT '',
  state_or_province   text NOT NULL DEFAULT '',
  postal_code         text NOT NULL DEFAULT '',
  country_or_region   text NOT NULL DEFAULT '',
  -- which civic address in Teams this is: 'auto' (matched by Voxshift), 'new' (create one even though some match),
  -- or the CivicAddressId an engineer picked
  live_link           text NOT NULL DEFAULT 'auto',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS build_e911_addresses_site_address_uq
  ON {{SCHEMA}}.build_e911_addresses (site_id, COALESCE(address_id, '00000000-0000-0000-0000-000000000000'::uuid));
