import { z } from 'zod';
import { DEVICE_KIND_LABEL, type DeviceKind, type DeviceState } from './device-status';
import { INC_CATEGORY_KEYS, INC_IMPACTS, INC_URGENCIES, type IncImpact, type IncUrgency } from './incidents';

/*
 * Incidents that are raised by something other than a person (docs/INTAKE.md, docs/AGENTS.md "Raising an incident"):
 *  - an assistant (AI agent) calling POST /api/agent/v1/incidents, and
 *  - Monitoring (device status from the monitoring service), when a customer switches "raise an incident when a device goes down" on.
 * Both use a de-duplication key, like monitoring alert sources do: one open incident per key, and a repeat is counted on it instead of
 * raising another. The rules that need no database are here so they are tested on their own.
 */

/** No control characters in a key: it is shown to the team and used in a database index. */
const KEY = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'The dedupKey cannot contain control characters.');

/**
 * What an assistant sends to raise an incident. Everything in it is treated like text a customer typed: it is shown as plain text, never as
 * a link or markup, and it can never choose the priority directly (impact and urgency go through the customer's matrix, and emergency
 * calling is always P1).
 */
export const agentRaiseIncidentSchema = z
  .object({
    tenantId: z.guid(),
    title: z.string().trim().min(3).max(160),
    description: z.string().trim().min(10, 'Describe the problem in at least 10 characters.').max(8000),
    category: z.enum(INC_CATEGORY_KEYS).default('other'),
    impact: z.enum(INC_IMPACTS).default('team'),
    urgency: z.enum(INC_URGENCIES).default('feature_broken'),
    /** The site's code, if the assistant knows it. An unknown code is noted in the description, not refused. */
    siteCode: z.string().trim().max(60).optional(),
    /** Identifies the problem, so the same report twice is one incident ("rdg01-sbc-down"). Left out, every call raises a new incident. */
    dedupKey: KEY.optional(),
  })
  .strict();
export type AgentRaiseIncidentInput = z.infer<typeof agentRaiseIncidentSchema>;

/** What POST /agent/v1/incidents answers. */
export interface AgentRaiseIncidentResult {
  /** created = a new incident; updated = the same problem was already open, so it was counted on that one; reopened = it was resolved and came back. */
  action: 'created' | 'updated' | 'reopened';
  tenantId: string;
  id: string;
  reference: string;
  status: string;
  version: number;
  /** How many times this problem has been reported on this incident. */
  count: number;
  /** A closed incident with the same key that this one follows on from. */
  previous: string | null;
}

/**
 * The key as stored. An assistant's keys are its own: two assistants (or an assistant and a monitoring source) can use the same words
 * without one adding to the other's incident.
 */
export const agentIncidentDedupKey = (agentId: string, key: string) => `agent:${agentId}:${key}`;

/** One key per monitored device, so a device that keeps going down and coming back is one incident while that incident is open. */
export const deviceIncidentDedupKey = (kumaId: number) => `device:${kumaId}`;

/** A repeat report is noted on the timeline at most this often; the count goes up every time. */
export const INC_REPEAT_NOTE_EVERY_MS = 10 * 60_000;

/** The repeat count and when it was last reported, as kept in incidents.details.intake. */
export interface IncRepeatInfo {
  count: number;
  firstAt: string | null;
  lastAt: string | null;
}
export function incRepeatInfo(details: unknown): IncRepeatInfo | null {
  const intake = (details as { intake?: Record<string, unknown> } | null)?.intake;
  if (!intake || typeof intake !== 'object') return null;
  const count = Number(intake.count ?? 1);
  return { count: Number.isFinite(count) && count > 0 ? count : 1, firstAt: typeof intake.firstAt === 'string' ? intake.firstAt : null, lastAt: typeof intake.lastAt === 'string' ? intake.lastAt : null };
}

/** The details.intake after one more report. */
export function incCountRepeat(details: unknown, now: Date): Record<string, unknown> {
  const d = (details ?? {}) as { intake?: Record<string, unknown> } & Record<string, unknown>;
  const count = Number(d.intake?.count ?? 1) + 1;
  return { ...d, intake: { ...(d.intake ?? {}), count, lastAt: now.toISOString() } };
}

/** Should a repeat be written on the timeline now, given when the last such note was written? */
export const incRepeatNoteDue = (lastNoteAt: string | Date | null | undefined, now: Date) => !lastNoteAt || now.getTime() - new Date(lastNoteAt).getTime() >= INC_REPEAT_NOTE_EVERY_MS;

/* ------------------------------ Monitoring: devices that go down ------------------------------ */

/** How long a device must have been down before an incident is raised. 0 = straight away. Waiting filters out a device that blips. */
export const DEVICE_INCIDENT_AFTER_MINUTES = [0, 5, 15, 30] as const;
export type DeviceIncidentAfterMinutes = (typeof DEVICE_INCIDENT_AFTER_MINUTES)[number];
export const DEVICE_INCIDENT_AFTER_LABEL: Record<DeviceIncidentAfterMinutes, string> = {
  0: 'Straight away',
  5: 'After 5 minutes down',
  15: 'After 15 minutes down',
  30: 'After 30 minutes down',
};

export interface DeviceIncidentSettings {
  enabled: boolean;
  afterMinutes: DeviceIncidentAfterMinutes;
}
export const DEFAULT_DEVICE_INCIDENT_SETTINGS: DeviceIncidentSettings = { enabled: false, afterMinutes: 5 };

export const deviceIncidentSettingsSchema = z
  .object({
    enabled: z.boolean(),
    afterMinutes: z.union([z.literal(0), z.literal(5), z.literal(15), z.literal(30)]),
  })
  .strict();
export type DeviceIncidentSettingsInput = z.infer<typeof deviceIncidentSettingsSchema>;

/** What GET .../device-status/incidents returns. */
export interface DeviceIncidentView extends DeviceIncidentSettings {
  /** Incidents need Managed Services on for the customer; without it nothing is raised and the screen says so. */
  managedServices: boolean;
  /** When it was last switched on: only devices that go down after this raise an incident. */
  enabledAt: string | null;
}

/** A monitored device as the incident rules see it. */
export interface DeviceForIncident {
  kumaId: number;
  name: string;
  sitecode: string | null;
  deviceKind: DeviceKind;
  state: DeviceState;
  /** When it entered its current state. */
  since: string;
  message: string;
  /** The start of the down spell an incident was last raised (or counted) for; null when none is outstanding. */
  incidentSince: string | null;
}

const ms = (v: string | null) => (v ? Date.parse(v) : NaN);

/**
 * What to do now. A device that has been down at least `afterMinutes`, went down after incidents were switched on, and has not yet been
 * reported for this spell, is raised (or counted on its open incident). A device that is up again after one was raised gets a note.
 * Checking (pending), maintenance and "no data" are neither: they wait.
 */
export function planDeviceIncidents(input: { settings: DeviceIncidentSettings; enabledAt: string | null; devices: DeviceForIncident[]; now: Date }): { raise: DeviceForIncident[]; recovered: DeviceForIncident[] } {
  const { settings, enabledAt, devices, now } = input;
  if (!settings.enabled || !enabledAt) return { raise: [], recovered: [] };
  const from = ms(enabledAt);
  const wait = settings.afterMinutes * 60_000;
  const raise = devices.filter((d) => d.state === 'down' && ms(d.since) >= from && now.getTime() - ms(d.since) >= wait && ms(d.incidentSince) !== ms(d.since));
  const recovered = devices.filter((d) => d.state === 'up' && d.incidentSince !== null);
  return { raise, recovered };
}

/** The incident for a device that is down: an SBC or gateway affects a site's calls; anything else a team. */
export function deviceIncidentFields(d: Pick<DeviceForIncident, 'name' | 'sitecode' | 'deviceKind' | 'since' | 'message'>): { title: string; description: string; category: string; impact: IncImpact; urgency: IncUrgency; siteCode: string | null } {
  const gateway = d.deviceKind === 'audiocodes';
  const kind = DEVICE_KIND_LABEL[d.deviceKind] ?? 'Device';
  const where = d.sitecode ? ` at ${d.sitecode}` : '';
  const lines = [
    `Monitoring reports that ${d.name} (${kind})${where} is down, since ${new Date(d.since).toISOString().replace('T', ' ').slice(0, 16)} UTC.`,
    d.message ? `Last message from the check: ${d.message.slice(0, 500)}` : '',
    'Raised automatically from Monitoring. It notes when the device comes back; a person decides when the incident is resolved.',
  ].filter(Boolean);
  return {
    title: `Device down: ${d.name}${d.sitecode ? ` (${d.sitecode})` : ''}`.slice(0, 160),
    description: lines.join('\n'),
    category: gateway ? 'direct_routing' : 'devices',
    impact: gateway ? 'site' : 'team',
    urgency: gateway ? 'degraded' : 'feature_broken',
    siteCode: d.sitecode,
  };
}

/** The name on the timeline for incidents Monitoring raises from device status. */
export const DEVICE_MONITORING_ACTOR_NAME = 'Device monitoring';
/** A fixed id for that actor: it is not a person, an assistant or an alert source. */
export const DEVICE_MONITORING_ACTOR_ID = '00000000-0000-4000-8000-00000000d001';
