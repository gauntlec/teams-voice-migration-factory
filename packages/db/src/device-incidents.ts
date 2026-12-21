import { DEFAULT_DEVICE_INCIDENT_SETTINGS, type DeviceIncidentAfterMinutes, type DeviceIncidentSettings, type DeviceIncidentSettingsInput } from '@tvmf/shared';
import type { Scoped } from './live-state';

/*
 * Whether Monitoring raises an incident when a device goes down (migration 0113). The rules are in packages/shared/src/incident-raise.ts; the
 * API raises the incidents (apps/api/src/modules/incidents/device-incidents.service.ts), because that is where incidents are made.
 */

const iso = (v: string | Date | null | undefined) => (v ? new Date(v).toISOString() : null);

export async function getDeviceIncidentSettings(s: Scoped): Promise<DeviceIncidentSettings & { enabledAt: string | null }> {
  const r = await s.selectFrom('device_incident_settings').selectAll().executeTakeFirst();
  if (!r) return { ...DEFAULT_DEVICE_INCIDENT_SETTINGS, enabledAt: null };
  return { enabled: r.enabled, afterMinutes: r.after_minutes as DeviceIncidentAfterMinutes, enabledAt: iso(r.enabled_at) };
}

/**
 * Saves the settings. Switching ON starts from now: a device that is already down does not raise an incident (it was news before), only
 * one that goes down from now on. Switching off forgets nothing on the incidents already raised.
 */
export async function saveDeviceIncidentSettings(s: Scoped, input: DeviceIncidentSettingsInput, now = new Date()): Promise<void> {
  const before = await getDeviceIncidentSettings(s);
  const switchingOn = input.enabled && !before.enabled;
  await s.insertInto('device_incident_settings').values({ id: true }).onConflict((oc) => oc.column('id').doNothing()).execute();
  await s
    .updateTable('device_incident_settings')
    .set({ enabled: input.enabled, after_minutes: input.afterMinutes, updated_at: now.toISOString(), ...(switchingOn ? { enabled_at: now.toISOString() } : {}) })
    .execute();
}
