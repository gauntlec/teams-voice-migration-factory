import { describe, expect, it } from 'vitest';
import {
  agentIncidentDedupKey,
  agentRaiseIncidentSchema,
  deviceIncidentDedupKey,
  deviceIncidentFields,
  incCountRepeat,
  incRepeatInfo,
  incRepeatNoteDue,
  planDeviceIncidents,
  type DeviceForIncident,
} from './incident-raise';

const T = '11111111-1111-4111-8111-111111111111';
const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 12, min)).toISOString();
const now = (min: number) => new Date(at(min));
const dev = (over: Partial<DeviceForIncident> = {}): DeviceForIncident => ({ kumaId: 1, name: 'Pager 1', sitecode: 'RDG01', deviceKind: 'algo', state: 'down', since: at(10), message: '', incidentSince: null, ...over });
const on = { enabled: true, afterMinutes: 5 as const };

describe('what an assistant sends', () => {
  it('fills in safe defaults and refuses what it does not know', () => {
    const p = agentRaiseIncidentSchema.parse({ tenantId: T, title: 'Calls fail', description: 'Outbound calls fail at one site.' });
    expect(p).toMatchObject({ category: 'other', impact: 'team', urgency: 'feature_broken' });
    expect(agentRaiseIncidentSchema.safeParse({ tenantId: T, title: 'Calls fail', description: 'short' }).success).toBe(false);
    expect(agentRaiseIncidentSchema.safeParse({ tenantId: T, title: 'Calls fail', description: 'Outbound calls fail.', priority: 'p1' }).success).toBe(false);
    expect(agentRaiseIncidentSchema.safeParse({ tenantId: T, title: 'Calls fail', description: 'Outbound calls fail.', dedupKey: 'a\u0007b' }).success).toBe(false);
    expect(agentRaiseIncidentSchema.safeParse({ tenantId: T, title: 'Calls fail', description: 'Outbound calls fail.', dedupKey: 'x'.repeat(201) }).success).toBe(false);
    expect(agentRaiseIncidentSchema.safeParse({ tenantId: T, title: 'Calls fail', description: 'Outbound calls fail.', category: 'made_up' }).success).toBe(false);
  });

  it('keeps each assistant\'s keys and each device\'s key apart', () => {
    expect(agentIncidentDedupKey('a1', 'sbc')).toBe('agent:a1:sbc');
    expect(agentIncidentDedupKey('a2', 'sbc')).not.toBe(agentIncidentDedupKey('a1', 'sbc'));
    expect(deviceIncidentDedupKey(42)).toBe('device:42');
  });
});

describe('repeats', () => {
  it('counts on details.intake, keeping what is there', () => {
    expect(incRepeatInfo({})).toBeNull();
    const d1 = incCountRepeat({ answers: {}, intake: { count: 1, firstAt: at(0), source: 'x' } }, now(5));
    expect(d1).toMatchObject({ answers: {}, intake: { count: 2, firstAt: at(0), source: 'x', lastAt: at(5) } });
    expect(incRepeatInfo(incCountRepeat(d1, now(6)))).toEqual({ count: 3, firstAt: at(0), lastAt: at(6) });
    // Old incidents raised before counting started count from one.
    expect(incCountRepeat({}, now(1))).toMatchObject({ intake: { count: 2 } });
  });

  it('notes a repeat at most every 10 minutes', () => {
    expect(incRepeatNoteDue(null, now(0))).toBe(true);
    expect(incRepeatNoteDue(at(0), now(9))).toBe(false);
    expect(incRepeatNoteDue(at(0), now(10))).toBe(true);
  });
});

describe('devices that go down', () => {
  it('does nothing while off or never switched on', () => {
    expect(planDeviceIncidents({ settings: { enabled: false, afterMinutes: 0 }, enabledAt: at(0), devices: [dev()], now: now(30) }).raise).toHaveLength(0);
    expect(planDeviceIncidents({ settings: on, enabledAt: null, devices: [dev()], now: now(30) }).raise).toHaveLength(0);
  });

  it('waits the chosen time, and raises once per down spell', () => {
    expect(planDeviceIncidents({ settings: on, enabledAt: at(0), devices: [dev()], now: now(14) }).raise).toHaveLength(0);
    expect(planDeviceIncidents({ settings: on, enabledAt: at(0), devices: [dev()], now: now(15) }).raise).toHaveLength(1);
    expect(planDeviceIncidents({ settings: { enabled: true, afterMinutes: 0 }, enabledAt: at(0), devices: [dev()], now: now(10) }).raise).toHaveLength(1);
    // Already raised for this spell.
    expect(planDeviceIncidents({ settings: on, enabledAt: at(0), devices: [dev({ incidentSince: at(10) })], now: now(40) }).raise).toHaveLength(0);
    // A new spell (it came back in between) is raised again, to be counted on the open incident.
    expect(planDeviceIncidents({ settings: on, enabledAt: at(0), devices: [dev({ since: at(30), incidentSince: at(10) })], now: now(40) }).raise).toHaveLength(1);
  });

  it('ignores devices already down when it was switched on, and states that are not down', () => {
    expect(planDeviceIncidents({ settings: on, enabledAt: at(20), devices: [dev({ since: at(10) })], now: now(60) }).raise).toHaveLength(0);
    for (const state of ['pending', 'maintenance', 'unknown', 'up'] as const) expect(planDeviceIncidents({ settings: on, enabledAt: at(0), devices: [dev({ state })], now: now(60) }).raise).toHaveLength(0);
  });

  it('a device back up after an incident is recovered; one still checking waits', () => {
    const r = planDeviceIncidents({ settings: on, enabledAt: at(0), devices: [dev({ state: 'up', since: at(20), incidentSince: at(10) }), dev({ kumaId: 2, state: 'pending', incidentSince: at(10) }), dev({ kumaId: 3, state: 'up' })], now: now(30) });
    expect(r.recovered.map((d) => d.kumaId)).toEqual([1]);
  });

  it('words the incident: a gateway is a site problem under Direct Routing, anything else a team problem under devices', () => {
    const f = deviceIncidentFields(dev({ message: 'Request timed out' }));
    expect(f).toMatchObject({ title: 'Device down: Pager 1 (RDG01)', category: 'devices', impact: 'team', urgency: 'feature_broken', siteCode: 'RDG01' });
    expect(f.description).toContain('2026-12-01 12:10 UTC');
    expect(f.description).toContain('Request timed out');
    expect(deviceIncidentFields(dev({ deviceKind: 'audiocodes', sitecode: null }))).toMatchObject({ title: 'Device down: Pager 1', category: 'direct_routing', impact: 'site', urgency: 'degraded', siteCode: null });
  });
});
