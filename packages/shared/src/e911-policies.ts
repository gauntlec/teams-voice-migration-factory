import { z } from 'zod';
import type { PolicyKey } from './domain';
import type { E911Notification } from './e911';

/*
 * E911 chunk C2 (docs/E911-LOCATIONS.md, sections 3, 3b and 5): the emergency calling policy per site and the emergency call
 * routing policy per country, designed in Design & Build; planned policies that can be given to users before they exist in
 * Teams; and where each user, common area phone and resource account is for emergency calls. Nothing here changes Teams.
 */

/* ---------------------------- planned policies ---------------------------- */

/** The policies Design & Build designs, which a user's policy choice can name before they exist in Teams. */
export const PLANNED_POLICY_KINDS = ['emergency_calling', 'emergency_call_routing', 'shared_calling'] as const;
export type PlannedPolicyKind = (typeof PLANNED_POLICY_KINDS)[number];

/** The user policy each planned kind is given as. */
export const PLANNED_POLICY_KEY: Record<PlannedPolicyKind, PolicyKey> = {
  emergency_calling: 'emergency_calling_policy',
  emergency_call_routing: 'emergency_call_routing_policy',
  shared_calling: 'shared_calling_policy',
};

/** The Design & Build table each planned kind lives in. */
export const PLANNED_POLICY_TABLE = {
  emergency_calling: 'build_emergency_calling_policies',
  emergency_call_routing: 'build_emergency_call_routing_policies',
  shared_calling: 'build_shared_calling_policies',
} as const satisfies Record<PlannedPolicyKind, string>;

const PLANNED_RE = /^planned:(emergency_calling|emergency_call_routing|shared_calling):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** A policy choice that names a policy Design & Build will create: `planned:<kind>:<build row id>`. */
export function plannedPolicyId(kind: PlannedPolicyKind, id: string): string {
  return `planned:${kind}:${id}`;
}

export function parsePlannedPolicyId(v: string | null | undefined): { kind: PlannedPolicyKind; id: string } | null {
  const m = (v ?? '').match(PLANNED_RE);
  return m ? { kind: m[1] as PlannedPolicyKind, id: m[2]!.toLowerCase() } : null;
}

export const isPlannedPolicyId = (v: string | null | undefined): boolean => parsePlannedPolicyId(v) !== null;

/** A policy choice: a tenant_policies id, or a planned policy. */
export const policyChoiceIdSchema = z.union([z.guid(), z.string().regex(PLANNED_RE, 'not a planned policy')]);

/* ------------------------- emergency calling policy ------------------------- */

export const EMERGENCY_NOTIFICATION_MODES = ['NotificationOnly', 'ConferenceMuted', 'ConferenceUnMuted'] as const;
export type EmergencyNotificationMode = (typeof EMERGENCY_NOTIFICATION_MODES)[number];

export const EMERGENCY_NOTIFICATION_MODE_LABEL: Record<EmergencyNotificationMode, string> = {
  NotificationOnly: 'Notify only',
  ConferenceMuted: 'Conference them in, muted',
  ConferenceUnMuted: 'Conference them in, able to speak',
};

/** Teams allows at most 10 entries (users or groups) in -NotificationGroup, and 50 people in all. */
export const EMERGENCY_NOTIFICATION_GROUP_MAX = 10;
/** -EnhancedEmergencyServiceDisclaimer is at most 350 characters. */
export const EMERGENCY_DISCLAIMER_MAX = 350;

const str = (max: number) => z.string().trim().max(max);
/** The shared form sends '' for an untouched field: read it as not sent. */
const blank = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === '' || v === null ? undefined : v), schema);
const notifyGroup = z
  .array(z.string().trim().min(1).max(256))
  .max(EMERGENCY_NOTIFICATION_GROUP_MAX, `At most ${EMERGENCY_NOTIFICATION_GROUP_MAX} people or groups (Teams' limit).`);

const callingPolicyWritable = {
  description: str(500).optional(),
  notification_mode: blank(z.enum(EMERGENCY_NOTIFICATION_MODES).optional()),
  notification_group: notifyGroup.optional(),
  dial_out_number: str(30).optional(),
  external_location_lookup: z.boolean().optional(),
  disclaimer: str(EMERGENCY_DISCLAIMER_MAX).optional(),
  /** true = 933 test calls notify nobody (a separate setting for that dial string, US) */
  quiet_test_calls: z.boolean().optional(),
};

export const emergencyCallingPolicyCreateSchema = z
  .object({
    site_id: z.guid(),
    /** true = fill it from the site's notification requirements (Site Data), then apply what else is sent */
    from_site: z.boolean().optional(),
    name: blank(str(64).min(1).optional()),
    ...callingPolicyWritable,
  })
  .strict();
export type EmergencyCallingPolicyCreateInput = z.infer<typeof emergencyCallingPolicyCreateSchema>;

export const emergencyCallingPolicyPatchSchema = z
  .object({ name: blank(str(64).min(1).optional()), ...callingPolicyWritable })
  .strict();
export type EmergencyCallingPolicyPatchInput = z.infer<typeof emergencyCallingPolicyPatchSchema>;

/** The site's policy name by default: E911-<site code>. */
export const emergencyCallingPolicyName = (sitecode: string) => `E911-${sitecode}`.replace(/\s+/g, '');

/** What a policy made from the site's notification requirements holds. "Don't notify" makes a policy that notifies nobody. */
export function emergencyCallingPolicyFromNotification(n: E911Notification | null) {
  const mode: EmergencyNotificationMode =
    n?.mode === 'conference_muted' ? 'ConferenceMuted' : n?.mode === 'conference_unmuted' ? 'ConferenceUnMuted' : 'NotificationOnly';
  const notify = n && n.mode !== 'none' ? n.notify : [];
  return {
    notification_mode: mode,
    notification_group: notify.map((x) => x.trim()).filter(Boolean).slice(0, EMERGENCY_NOTIFICATION_GROUP_MAX),
    dial_out_number: n && n.mode !== 'none' ? (n.dialOutNumber ?? '').trim() : '',
  };
}

/* ----------------------- emergency call routing policy ----------------------- */

/** One emergency number: what's dialled, other strings that mean the same (masks), and the PSTN usage that routes it. */
export interface EmergencyNumber {
  dial_string: string;
  dial_mask: string;
  pstn_usage: string;
}

/**
 * The emergency dial strings Voxshift proposes for a country (section 3b). Only well-known numbers; anything else is typed by the
 * engineer. 933 is the US test number that reads the address back.
 */
export const EMERGENCY_DIAL_STRINGS: Record<string, string[]> = {
  US: ['911', '933'],
  CA: ['911'],
  GB: ['999', '112'],
  IE: ['999', '112'],
  AU: ['000', '112'],
  NZ: ['111'],
  ...Object.fromEntries(['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'NO', 'CH', 'IS'].map((c) => [c, ['112']])),
};

/** The routing policy's name by default: ECRP-<country>. */
export const emergencyCallRoutingPolicyName = (country: string) => `ECRP-${country.toUpperCase()}`;

/** Emergency numbers as the form shows them: one per line, "911", or "112: 999; 000" with the masks after a colon. */
export function emergencyNumbersToLines(numbers: readonly EmergencyNumber[]): string[] {
  return numbers.map((n) => (n.dial_mask ? `${n.dial_string}: ${n.dial_mask}` : n.dial_string));
}

export function emergencyNumbersFromLines(lines: readonly string[], pstnUsage: string): EmergencyNumber[] {
  return lines
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [dial, mask] = l.split(':');
      return { dial_string: (dial ?? '').trim(), dial_mask: (mask ?? '').trim(), pstn_usage: pstnUsage.trim() };
    });
}

const routingWritable = {
  description: str(500).optional(),
  /** one per line: "911", or "112: 999; 000" */
  emergency_numbers: z.array(z.string().trim().min(1).max(100).regex(/^[0-9*#+]+(\s*:\s*[0-9*#+;\s]+)?$/, 'An emergency number is digits, with masks after a colon (112: 999; 000).')).max(20).optional(),
  /** the PSTN usage every number is routed by (from Discovery's Get-CsOnlinePstnUsage) */
  pstn_usage: str(200).optional(),
  allow_enhanced_emergency_services: z.boolean().optional(),
};

export const emergencyCallRoutingPolicyCreateSchema = z
  .object({ country: z.string().trim().regex(/^[A-Za-z]{2}$/, 'The country is two letters, such as US.'), name: blank(str(64).min(1).optional()), ...routingWritable })
  .strict();
export type EmergencyCallRoutingPolicyCreateInput = z.infer<typeof emergencyCallRoutingPolicyCreateSchema>;

export const emergencyCallRoutingPolicyPatchSchema = z.object({ name: blank(str(64).min(1).optional()), ...routingWritable }).strict();
export type EmergencyCallRoutingPolicyPatchInput = z.infer<typeof emergencyCallRoutingPolicyPatchSchema>;

/* ------------------------- where a row is, for E911 ------------------------- */

/**
 * The Emergency location of a user, common area phone or resource account (`emergency_place`): null = the site's default
 * (the main address, whole building); 'none' = no location; 'main', 'address:<id>' or a place id, as in Site Data
 * (e911PlaceRef); or 'live:<LocationId>' for a location that is only in Teams (how the old free-text location ids are kept).
 */
export const E911_NO_PLACE = 'none';
export const E911_LIVE_PREFIX = 'live:';

export const emergencyPlaceSchema = z.preprocess(
  (v) => (v === '' ? null : v),
  z
    .union([
      z.literal('none'),
      z.literal('main'),
      z.guid(),
      z.string().regex(/^address:[0-9a-f-]{36}$/i),
      z.string().regex(/^live:[A-Za-z0-9-]{1,100}$/),
    ])
    .nullable()
    .optional(),
);

/** The number types whose number must have an emergency location (section 1): Calling Plan. Shared Calling is checked on its resource account. */
export const NUMBER_TYPES_NEEDING_LOCATION = ['CallingPlan'] as const;
