-- E911 chunk C3 (docs/E911-LOCATIONS.md, section 4.3): the ids Teams gives what a deployment creates, read back straight away so
-- later steps in the same run can use them and a re-run doesn't create a second copy.
ALTER TABLE {{SCHEMA}}.build_e911_addresses
  ADD COLUMN IF NOT EXISTS live_civic_address_id text,
  ADD COLUMN IF NOT EXISTS live_default_location_id text;

-- A place the deployment created in Teams (New-CsOnlineLisLocation), by its Site Data place.
CREATE TABLE IF NOT EXISTS {{SCHEMA}}.build_e911_places (
  place_id         uuid PRIMARY KEY REFERENCES {{SCHEMA}}.discovery_locations(id) ON DELETE CASCADE,
  site_id          uuid NOT NULL REFERENCES {{SCHEMA}}.discovery_sites(id) ON DELETE CASCADE,
  live_location_id text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
