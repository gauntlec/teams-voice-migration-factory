-- E911 chunk C1 (docs/E911-LOCATIONS.md, section 3a): what Site Data collects for emergency calling, as the customer types it.
-- Raw information only; Design & Build checks it and turns it into Teams settings later.

-- The places inside an address ("Floor 2", "Warehouse"). address_id null = the site's main address.
CREATE TABLE IF NOT EXISTS {{SCHEMA}}.discovery_locations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     uuid NOT NULL REFERENCES {{SCHEMA}}.discovery_sites(id) ON DELETE CASCADE,
  address_id  uuid REFERENCES {{SCHEMA}}.discovery_site_addresses(id) ON DELETE CASCADE,
  name        text NOT NULL,
  description text,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS discovery_locations_site_idx ON {{SCHEMA}}.discovery_locations (site_id);

-- Where a subnet is: a place, or an address's whole building (place_id null), or neither (the main address, whole building).
ALTER TABLE {{SCHEMA}}.discovery_network
  ADD COLUMN IF NOT EXISTS address_id uuid REFERENCES {{SCHEMA}}.discovery_site_addresses(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS place_id uuid REFERENCES {{SCHEMA}}.discovery_locations(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS {{SCHEMA}}.discovery_wireless_access_points (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     uuid NOT NULL REFERENCES {{SCHEMA}}.discovery_sites(id) ON DELETE CASCADE,
  bssid       text NOT NULL,
  description text,
  address_id  uuid REFERENCES {{SCHEMA}}.discovery_site_addresses(id) ON DELETE SET NULL,
  place_id    uuid REFERENCES {{SCHEMA}}.discovery_locations(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS discovery_wireless_access_points_site_idx ON {{SCHEMA}}.discovery_wireless_access_points (site_id);

CREATE TABLE IF NOT EXISTS {{SCHEMA}}.discovery_switches (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     uuid NOT NULL REFERENCES {{SCHEMA}}.discovery_sites(id) ON DELETE CASCADE,
  chassis_id  text NOT NULL,
  description text,
  address_id  uuid REFERENCES {{SCHEMA}}.discovery_site_addresses(id) ON DELETE SET NULL,
  place_id    uuid REFERENCES {{SCHEMA}}.discovery_locations(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS discovery_switches_site_idx ON {{SCHEMA}}.discovery_switches (site_id);

CREATE TABLE IF NOT EXISTS {{SCHEMA}}.discovery_switch_ports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     uuid NOT NULL REFERENCES {{SCHEMA}}.discovery_sites(id) ON DELETE CASCADE,
  switch_id   uuid NOT NULL REFERENCES {{SCHEMA}}.discovery_switches(id) ON DELETE CASCADE,
  port_id     text NOT NULL,
  description text,
  address_id  uuid REFERENCES {{SCHEMA}}.discovery_site_addresses(id) ON DELETE SET NULL,
  place_id    uuid REFERENCES {{SCHEMA}}.discovery_locations(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS discovery_switch_ports_site_idx ON {{SCHEMA}}.discovery_switch_ports (site_id);

-- The site's external IP addresses or ranges, as seen from the internet.
CREATE TABLE IF NOT EXISTS {{SCHEMA}}.discovery_trusted_ips (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     uuid NOT NULL REFERENCES {{SCHEMA}}.discovery_sites(id) ON DELETE CASCADE,
  ip_address  text NOT NULL,
  mask        integer,
  description text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS discovery_trusted_ips_site_idx ON {{SCHEMA}}.discovery_trusted_ips (site_id);

-- A name for the site's network and the subnets in it (free text; only collected when someone asks for it).
CREATE TABLE IF NOT EXISTS {{SCHEMA}}.discovery_network_sites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     uuid NOT NULL REFERENCES {{SCHEMA}}.discovery_sites(id) ON DELETE CASCADE,
  name        text NOT NULL,
  subnets     text,
  description text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS discovery_network_sites_site_idx ON {{SCHEMA}}.discovery_network_sites (site_id);
