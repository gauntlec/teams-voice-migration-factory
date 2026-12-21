-- Incidents raised by Monitoring when a device goes down (docs/INTAKE.md "Devices that go down", docs/DEVICE-MONITORING.md).
-- One row per customer, off until someone with monitoring:manage switches it on. enabled_at = when it was last switched on: only devices
-- that go down after that raise an incident, so switching on does not raise one for everything already down.
CREATE TABLE {{SCHEMA}}.device_incident_settings (
  id            boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled       boolean NOT NULL DEFAULT false,
  after_minutes integer NOT NULL DEFAULT 5 CHECK (after_minutes IN (0, 5, 15, 30)),
  enabled_at    timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
INSERT INTO {{SCHEMA}}.device_incident_settings DEFAULT VALUES;

-- The start of the down spell an incident was last raised (or counted) for. NULL = nothing outstanding: set when an incident is raised,
-- cleared when the device comes back (and the incident is told). The incident itself is found by its dedup key, device:<kuma_id>.
ALTER TABLE {{SCHEMA}}.device_monitors ADD COLUMN incident_since timestamptz;
