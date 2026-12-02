-- E911 chunk C2 (docs/E911-LOCATIONS.md, sections 3, 3b and 5): the emergency calling policy per site, the emergency call
-- routing policy per country (Direct Routing), and where each user, common area phone and resource account is for emergency
-- calls. Designed here; nothing changes in Teams until the deployment (C3).

-- One per site, made from the site's notification requirements (Site Data) and then edited. Matched to Teams by name.
CREATE TABLE IF NOT EXISTS {{SCHEMA}}.build_emergency_calling_policies (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id                  uuid NOT NULL UNIQUE REFERENCES {{SCHEMA}}.discovery_sites(id) ON DELETE CASCADE,
  name                     text NOT NULL,
  description              text NOT NULL DEFAULT '',
  notification_mode        text NOT NULL DEFAULT 'NotificationOnly',
  notification_group       text[] NOT NULL DEFAULT '{}',
  dial_out_number          text NOT NULL DEFAULT '',
  external_location_lookup boolean NOT NULL DEFAULT false,
  disclaimer               text NOT NULL DEFAULT '',
  -- true = 933 test calls notify nobody (an extended notification for that dial string)
  quiet_test_calls         boolean NOT NULL DEFAULT false,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

-- One per country (ISO alpha-2) for the customer, Direct Routing only. emergency_numbers: [{dial_string, dial_mask, pstn_usage}].
CREATE TABLE IF NOT EXISTS {{SCHEMA}}.build_emergency_call_routing_policies (
  id                                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  country                           text NOT NULL UNIQUE,
  name                              text NOT NULL,
  description                       text NOT NULL DEFAULT '',
  emergency_numbers                 jsonb NOT NULL DEFAULT '[]'::jsonb,
  allow_enhanced_emergency_services boolean NOT NULL DEFAULT true,
  created_at                        timestamptz NOT NULL DEFAULT now(),
  updated_at                        timestamptz NOT NULL DEFAULT now()
);

-- Where a row is for emergency calls: null = the site's default (the main address, whole building); 'none'; 'main',
-- 'address:<id>' or a place id (as in Site Data); or 'live:<LocationId>' for a location that is only in Teams.
ALTER TABLE {{SCHEMA}}.build_users ADD COLUMN IF NOT EXISTS emergency_place text;
ALTER TABLE {{SCHEMA}}.build_caps ADD COLUMN IF NOT EXISTS emergency_place text;
ALTER TABLE {{SCHEMA}}.build_resource_accounts ADD COLUMN IF NOT EXISTS emergency_place text;

-- A resource account's old free-text emergency location id is kept as a Teams-only location when Discovery has it. Anything
-- else stays in location_id, untouched, and shows as a validation issue on the account.
UPDATE {{SCHEMA}}.build_resource_accounts ra
   SET emergency_place = 'live:' || trim(ra.location_id)
 WHERE ra.emergency_place IS NULL
   AND coalesce(trim(ra.location_id), '') <> ''
   AND EXISTS (
     SELECT 1 FROM {{SCHEMA}}.tenant_objects o
      WHERE o.object_type = 'emergency_location' AND o.object_key = trim(ra.location_id) AND o.removed_at IS NULL
   );
