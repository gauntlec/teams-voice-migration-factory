// Monitoring raising incidents (docs/INTAKE.md "Devices that go down"): off by default; once on, a device down long enough raises one
// incident, a device that keeps going down and coming back is counted on it, coming back adds a note, and nothing happens while Monitoring or
// Managed Services is off. (Holds the global settings lock: it switches Monitoring off for the installation.)
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { forgetAppSettings, getDeviceIncidentSettings, platformDb, saveDeviceIncidentSettings } from '@tvmf/db';
import { can, deviceIncidentSettingsSchema } from '@tvmf/shared';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import type { TenantContext } from '../../../../apps/api/src/common/request';
import { DeviceStatusService } from '../../../../apps/api/src/modules/device-status/device-status.service';
import { incidentServices } from '../incidents/services';
import { seedCustomer, seedSite, seedUser, useDb, useGlobalSettingsLock, type TestCustomer } from '../helpers';

const handle = useDb();
useGlobalSettingsLock(handle);
let c: TestCustomer;
let s: ReturnType<typeof incidentServices>;
let eng: Awaited<ReturnType<typeof seedUser>>;
const T0 = new Date('2026-12-01T12:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

async function device(kumaId: number, state: 'up' | 'down' | 'pending', min: number, kind = 'algo') {
  await c.s
    .insertInto('device_monitors')
    .values({ kuma_id: kumaId, name: `Pager ${kumaId}`, sitecode: 'RDG01', device_kind: kind, state, since: at(min).toISOString(), message: state === 'down' ? 'No answer to ping' : '' } as never)
    .onConflict((oc) => oc.column('kuma_id').doUpdateSet({ state, since: at(min).toISOString() } as never))
    .execute();
}
const forDevice = (kumaId: number) => c.s.selectFrom('incidents').selectAll().where('dedup_key', '=', `device:${kumaId}`).orderBy('number').execute();
const events = (id: string) => c.s.selectFrom('incident_events').selectAll().where('incident_id', '=', id).orderBy('created_at').execute();
const tick = (min: number) => s.deviceIncidents.tick({ tenantId: c.t.id, now: at(min) });
const setPlatform = async (off: boolean) => {
  await platformDb(handle.db).insertInto('app_settings').values({ id: true, base_url: null, disabled_features: off ? ['monitoring'] : [] } as never)
    .onConflict((oc) => oc.column('id').doUpdateSet({ disabled_features: off ? ['monitoring'] : [] })).execute();
  forgetAppSettings();
};

beforeAll(async () => {
  c = await seedCustomer(handle, { managedServices: true });
  eng = await seedUser(handle, 'ENGINEER', { displayName: 'Eve Engineer' });
  await seedSite(c.s, { sitecode: 'RDG01' });
  s = incidentServices(handle);
});
beforeEach(async () => {
  await platformDb(handle.db).updateTable('tenants').set({ monitoring_enabled: true, managed_services_enabled: true }).where('id', '=', c.t.id).execute();
  await c.s.deleteFrom('device_monitors').execute();
});
afterAll(async () => {
  await setPlatform(false);
  await platformDb(handle.db).deleteFrom('app_settings').execute();
  forgetAppSettings();
});

describe('the setting', () => {
  it('is off by default, only for people who manage monitoring, needs Managed Services, and is audited', async () => {
    expect(await getDeviceIncidentSettings(c.s)).toMatchObject({ enabled: false, afterMinutes: 5, enabledAt: null });
    expect(can('ENGINEER', 'monitoring:manage')).toBe(true);
    expect(can('CUSTOMER', 'monitoring:manage')).toBe(false);
    expect(deviceIncidentSettingsSchema.safeParse({ enabled: true, afterMinutes: 7 }).success).toBe(false);
    const svc = new DeviceStatusService(handle.db, new AuditService(handle.db), {} as never);
    const t = { ...c.t, managedServices: false } as TenantContext;
    await expect(svc.saveIncidents(t, eng as never, { enabled: true, afterMinutes: 5 })).rejects.toThrow(/Managed Services/);
    const on = await svc.saveIncidents({ ...c.t, managedServices: true } as TenantContext, eng as never, { enabled: true, afterMinutes: 0 });
    expect(on).toMatchObject({ enabled: true, afterMinutes: 0, managedServices: true });
    expect(on.enabledAt).not.toBeNull();
    expect(await c.s.selectFrom('audit_log').select('id').where('action', '=', 'monitoring.incidents_updated').execute()).not.toHaveLength(0);
    await svc.saveIncidents({ ...c.t, managedServices: true } as TenantContext, eng as never, { enabled: false, afterMinutes: 0 });
  });

  it('raises nothing while it is off', async () => {
    await saveDeviceIncidentSettings(c.s, { enabled: false, afterMinutes: 0 }, at(0));
    await device(101, 'down', 1);
    expect(await tick(10)).toMatchObject({ raised: 0 });
    expect(await forDevice(101)).toHaveLength(0);
  });
});

describe('when it is on', () => {
  beforeEach(async () => {
    // Off then on at T0, so "from now" is T0 for every test.
    await saveDeviceIncidentSettings(c.s, { enabled: false, afterMinutes: 5 }, at(0));
    await saveDeviceIncidentSettings(c.s, { enabled: true, afterMinutes: 5 }, at(0));
  });

  it('waits until a device has been down long enough, then raises one incident as Device monitoring', async () => {
    await device(201, 'down', 1);
    expect(await tick(3)).toMatchObject({ raised: 0 });
    expect(await tick(7)).toMatchObject({ raised: 1 });
    const [inc] = await forDevice(201);
    expect(inc).toMatchObject({ source: 'monitor', category: 'devices', status: 'new', title: 'Device down: Pager 201 (RDG01)' });
    expect(inc!.site_id).not.toBeNull();
    // Once per down spell: later passes do nothing.
    expect(await tick(8)).toMatchObject({ raised: 0, counted: 0 });
    expect(await forDevice(201)).toHaveLength(1);
    const view = await s.svc.get(c.t, inc!.id, true, eng.id);
    expect(view.incident.reporter_name).toBe('Device monitoring');
    expect(view.events[0]).toMatchObject({ actor_type: 'system', author_name: 'Device monitoring' });
  });

  it('a gateway is a site problem filed under Direct Routing', async () => {
    await device(202, 'down', 1, 'audiocodes');
    await tick(10);
    expect((await forDevice(202))[0]).toMatchObject({ category: 'direct_routing', impact: 'site', priority: 'p2' });
  });

  it('a flapping device is one incident: each new down spell is counted, and coming back is noted', async () => {
    await device(301, 'down', 1);
    await tick(10);
    const [inc] = await forDevice(301);
    await device(301, 'up', 12);
    expect(await tick(12)).toMatchObject({ recovered: 1 });
    expect((await events(inc!.id)).some((e) => /is back up/.test(e.body ?? ''))).toBe(true);
    // Status is a person's call.
    expect((await forDevice(301))[0]!.status).toBe('new');
    for (let i = 0; i < 3; i++) {
      await device(301, 'down', 20 + i * 20);
      await tick(30 + i * 20);
      await device(301, 'up', 35 + i * 20);
      await tick(35 + i * 20);
    }
    const all = await forDevice(301);
    expect(all).toHaveLength(1);
    expect((all[0]!.details as unknown as { intake: { count: number } }).intake.count).toBe(4);
  });

  it('a short blip shorter than the wait raises nothing', async () => {
    await device(401, 'down', 1);
    await tick(3);
    await device(401, 'up', 4);
    await tick(10);
    expect(await forDevice(401)).toHaveLength(0);
  });

  it('a device already down when it was switched on does not raise one', async () => {
    await device(501, 'down', -60);
    expect(await tick(30)).toMatchObject({ raised: 0 });
    expect(await forDevice(501)).toHaveLength(0);
  });

  it('after the incident is closed, the next outage raises a new incident', async () => {
    await device(601, 'down', 1);
    await tick(10);
    const [first] = await forDevice(601);
    await device(601, 'up', 11);
    await tick(11);
    for (const to of ['in_progress', 'restored', 'resolved', 'closed'] as const) await s.svc.move(c.t, eng, first!.id, { to, note: 'Power supply replaced' }, true);
    await device(601, 'down', 60);
    await tick(70);
    const all = await forDevice(601);
    expect(all).toHaveLength(2);
    expect((all[1]!.details as unknown as { intake: { previous?: string } }).intake.previous).toMatch(/^INC-/);
  });

  it('does nothing while Monitoring or Managed Services is off for the customer, or Monitoring is off for everyone', async () => {
    await device(701, 'down', 1);
    await platformDb(handle.db).updateTable('tenants').set({ monitoring_enabled: false }).where('id', '=', c.t.id).execute();
    expect(await tick(10)).toMatchObject({ raised: 0 });
    await platformDb(handle.db).updateTable('tenants').set({ monitoring_enabled: true, managed_services_enabled: false }).where('id', '=', c.t.id).execute();
    expect(await tick(10)).toMatchObject({ raised: 0 });
    await platformDb(handle.db).updateTable('tenants').set({ managed_services_enabled: true }).where('id', '=', c.t.id).execute();
    await setPlatform(true);
    expect(await tick(10)).toMatchObject({ raised: 0 });
    await setPlatform(false);
    expect(await forDevice(701)).toHaveLength(0);
    // Back on: it catches up.
    expect(await tick(11)).toMatchObject({ raised: 1 });
  });
});
