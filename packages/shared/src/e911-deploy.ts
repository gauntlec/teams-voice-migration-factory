import type { CmdletInvocation, SettingDifference, VarRef } from './deployment';
import { E911_ADDRESS_FIELDS, E911_ADDRESS_FIELD_PARAM, sameCivicAddress, type E911AddressFields, type LiveCivicAddress } from './e911-process';
import type { EmergencyNumber } from './e911-policies';

/*
 * E911 chunk C3 (docs/E911-LOCATIONS.md, section 6): what the deployment sends to Teams for emergency calling, before the users.
 *   0. the site's emergency calling policy and its country's emergency call routing policy (New- or Set-, before any grant)
 *   1. each civic address Design & Build has that isn't in Teams (New-CsOnlineLisCivicAddress)
 *   2. each place that isn't in Teams (New-CsOnlineLisLocation), in a new address through the variable step 1 kept
 * Step 4, the numbers' locations, is in planIdentityRow / planResourceAccountRow. Pure functions: the worker and the What-If
 * preview plan the same calls.
 */

/** The objects this step plans, as deployment_changes.object_type. */
export const E911_DEPLOY_OBJECT_TYPES = ['emergency_calling_policy', 'emergency_call_routing_policy', 'civic_address', 'lis_location', 'lis_subnet', 'lis_wireless_access_point', 'lis_switch', 'lis_port', 'trusted_ip'] as const;
export type E911DeployObjectType = (typeof E911_DEPLOY_OBJECT_TYPES)[number];

/** The ids the worker reads back from a call that created something, by cmdlet (TeamsExecutor.readVar). */
export const E911_CAPTURE: Record<string, string[]> = {
  'New-CsOnlineLisCivicAddress': ['CivicAddressId', 'DefaultLocationId'],
  'New-CsOnlineLisLocation': ['LocationId'],
};

/** A PowerShell variable name from a row id: letters, digits and underscores only. */
const varName = (prefix: string, id: string) => `${prefix}_${id.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`;
export const civicAddressVar = (buildAddressId: string) => varName('vxAddr', buildAddressId);
export const lisLocationVar = (placeId: string) => varName('vxLoc', placeId);

/* ------------------------------ linking ------------------------------ */

/**
 * Which civic address in Teams an address is (section 4): one Voxshift created (its id read back by the deployment), one an
 * engineer picked, or the one that matches. `created` = Voxshift made it but Discovery hasn't read it since.
 */
export function civicAddressLink(
  a: { split: boolean; fields: E911AddressFields; liveLink: string; createdId: string | null },
  liveAddresses: readonly LiveCivicAddress[],
): { state: 'not_split' | 'in_teams' | 'choose' | 'will_be_created' | 'created'; live: LiveCivicAddress | null; candidates: LiveCivicAddress[] } {
  if (!a.split) return { state: 'not_split', live: null, candidates: [] };
  const candidates = liveAddresses.filter((l) => sameCivicAddress(a.fields, l.fields));
  if (a.createdId) {
    const made = liveAddresses.find((l) => l.id === a.createdId);
    return made ? { state: 'in_teams', live: made, candidates } : { state: 'created', live: null, candidates };
  }
  const picked = a.liveLink !== 'auto' && a.liveLink !== 'new' ? liveAddresses.find((l) => l.id === a.liveLink) : undefined;
  if (picked) return { state: 'in_teams', live: picked, candidates };
  if (a.liveLink === 'new' || candidates.length === 0) return { state: 'will_be_created', live: null, candidates };
  if (candidates.length === 1) return { state: 'in_teams', live: candidates[0]!, candidates };
  return { state: 'choose', live: null, candidates };
}

/* -------------------------- emergency calling policy -------------------------- */

export interface EmergencyCallingPolicyRow {
  id: string;
  name: string;
  description: string;
  notification_mode: string;
  notification_group: string[];
  dial_out_number: string;
  external_location_lookup: boolean;
  disclaimer: string;
  quiet_test_calls: boolean;
}

const lc = (v: unknown) => String(v ?? '').trim().toLowerCase();
const groupKey = (v: unknown) =>
  (Array.isArray(v) ? v.map(String) : String(v ?? '').split(/[;,]/))
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(';');
const conference = (mode: string) => mode === 'ConferenceMuted' || mode === 'ConferenceUnMuted';
const shown = (v: unknown) => (v === '' || v == null ? 'Not set' : String(v));

/** Whether a live policy has the "933 test calls notify nobody" extended notification. */
function liveQuietTestCalls(live: Record<string, unknown>): boolean {
  const ext = Array.isArray(live.ExtendedNotifications) ? (live.ExtendedNotifications as Record<string, unknown>[]) : [];
  return ext.some((e) => String(e.EmergencyDialString ?? '') === '933' && !String(e.NotificationGroup ?? '').trim());
}

/** An emergency calling policy against the one of the same name in Teams (section 3). */
export function emergencyCallingPolicyDifferences(row: EmergencyCallingPolicyRow, live: Record<string, unknown>): SettingDifference[] {
  const out: SettingDifference[] = [];
  const add = (setting: string, design: unknown, teams: unknown) => out.push({ setting, design: shown(design), teams: shown(teams) });
  if (lc(row.notification_mode) !== lc(live.NotificationMode)) add('Notification mode', row.notification_mode, live.NotificationMode);
  if (groupKey(row.notification_group) !== groupKey(live.NotificationGroup)) add('Who is notified', row.notification_group.join('; '), live.NotificationGroup);
  const dialOut = conference(row.notification_mode) ? row.dial_out_number : '';
  if (lc(dialOut) !== lc(live.NotificationDialOutNumber)) add('Dial-out number', dialOut, live.NotificationDialOutNumber);
  if (row.external_location_lookup !== (lc(live.ExternalLocationLookupMode) === 'enabled')) add('Remote address lookup', row.external_location_lookup ? 'Enabled' : 'Disabled', live.ExternalLocationLookupMode);
  if (lc(row.disclaimer) !== lc(live.EnhancedEmergencyServiceDisclaimer)) add('Disclaimer', row.disclaimer, live.EnhancedEmergencyServiceDisclaimer);
  if (row.quiet_test_calls !== liveQuietTestCalls(live)) add('933 test calls', row.quiet_test_calls ? 'Notify nobody' : 'As other calls', liveQuietTestCalls(live) ? 'Notify nobody' : 'As other calls');
  return out;
}

/** New-CsTeamsEmergencyCallingPolicy, or Set- when Teams has it and something differs; nothing when it's the same. */
export function planEmergencyCallingPolicy(row: EmergencyCallingPolicyRow, live?: Record<string, unknown>): CmdletInvocation[] {
  const differences = live ? emergencyCallingPolicyDifferences(row, live) : [];
  if (live && !differences.length) return [];
  const extVar = varName('vxEn933', row.id);
  const parameters: Record<string, unknown> = {
    Identity: row.name,
    NotificationMode: row.notification_mode,
    NotificationGroup: row.notification_group.join(';'),
    NotificationDialOutNumber: conference(row.notification_mode) ? row.dial_out_number : '',
    ExternalLocationLookupMode: row.external_location_lookup ? 'Enabled' : 'Disabled',
    EnhancedEmergencyServiceDisclaimer: row.disclaimer,
    Description: row.description,
    ...(row.quiet_test_calls ? { ExtendedNotifications: [{ $var: extVar } satisfies VarRef] } : {}),
  };
  return [
    {
      cmdlet: live ? 'Set-CsTeamsEmergencyCallingPolicy' : 'New-CsTeamsEmergencyCallingPolicy',
      parameters,
      objectType: 'emergency_calling_policy',
      objectId: row.id,
      ...(live ? { differences } : {}),
      // An extended notification is an object built in the session (it changes nothing in Teams on its own).
      ...(row.quiet_test_calls
        ? { preamble: [{ assignTo: extVar, cmdlet: 'New-CsTeamsEmergencyCallingExtendedNotification', parameters: { EmergencyDialString: '933', NotificationMode: 'NotificationOnly' } }] }
        : {}),
    },
  ];
}

/* ----------------------- emergency call routing policy ----------------------- */

export interface EmergencyCallRoutingPolicyRow {
  id: string;
  name: string;
  description: string;
  emergency_numbers: EmergencyNumber[];
  allow_enhanced_emergency_services: boolean;
}

const numbersKey = (list: { dial: string; mask: string; usage: string }[]) =>
  list
    .map((n) => `${n.dial}|${n.mask.replace(/\s+/g, '')}|${n.usage}`.toLowerCase())
    .sort()
    .join(',');

/** An emergency call routing policy against the one of the same name in Teams (section 3b). */
export function emergencyCallRoutingPolicyDifferences(row: EmergencyCallRoutingPolicyRow, live: Record<string, unknown>): SettingDifference[] {
  const out: SettingDifference[] = [];
  const liveNumbers = (Array.isArray(live.EmergencyNumbers) ? (live.EmergencyNumbers as Record<string, unknown>[]) : []).map((n) => ({
    dial: String(n.EmergencyDialString ?? ''),
    mask: String(n.EmergencyDialMask ?? ''),
    usage: String(n.OnlinePSTNUsage ?? ''),
  }));
  const ours = row.emergency_numbers.map((n) => ({ dial: n.dial_string, mask: n.dial_mask, usage: n.pstn_usage }));
  if (numbersKey(ours) !== numbersKey(liveNumbers))
    out.push({ setting: 'Emergency numbers', design: ours.map((n) => n.dial).join(', ') || 'None', teams: liveNumbers.map((n) => n.dial).join(', ') || 'None' });
  const liveEnhanced = live.AllowEnhancedEmergencyServices === true || lc(live.AllowEnhancedEmergencyServices) === 'true';
  if (row.allow_enhanced_emergency_services !== liveEnhanced)
    out.push({ setting: 'Enhanced emergency services', design: row.allow_enhanced_emergency_services ? 'On' : 'Off', teams: liveEnhanced ? 'On' : 'Off' });
  return out;
}

/** New-/Set-CsTeamsEmergencyCallRoutingPolicy, each number built in the session first with New-CsTeamsEmergencyNumber. */
export function planEmergencyCallRoutingPolicy(row: EmergencyCallRoutingPolicyRow, live?: Record<string, unknown>): CmdletInvocation[] {
  const differences = live ? emergencyCallRoutingPolicyDifferences(row, live) : [];
  if (live && !differences.length) return [];
  const preamble = row.emergency_numbers.map((n, i) => ({
    assignTo: varName(`vxEn${i + 1}`, row.id),
    cmdlet: 'New-CsTeamsEmergencyNumber',
    parameters: { EmergencyDialString: n.dial_string, EmergencyDialMask: n.dial_mask, OnlinePSTNUsage: n.pstn_usage },
  }));
  return [
    {
      cmdlet: live ? 'Set-CsTeamsEmergencyCallRoutingPolicy' : 'New-CsTeamsEmergencyCallRoutingPolicy',
      parameters: {
        Identity: row.name,
        EmergencyNumbers: preamble.map((p) => ({ $var: p.assignTo }) satisfies VarRef),
        AllowEnhancedEmergencyServices: row.allow_enhanced_emergency_services,
        Description: row.description,
      },
      objectType: 'emergency_call_routing_policy',
      objectId: row.id,
      preamble,
      ...(live ? { differences } : {}),
    },
  ];
}

/* ------------------------- addresses and places ------------------------- */

/** New-CsOnlineLisCivicAddress for a Design & Build address that isn't in Teams; its result is kept for the places in it. */
export function planCivicAddress(a: { id: string; fields: E911AddressFields; latitude: number | null; longitude: number | null; description: string }): CmdletInvocation {
  const parameters: Record<string, unknown> = {};
  for (const f of E911_ADDRESS_FIELDS) parameters[E911_ADDRESS_FIELD_PARAM[f]] = a.fields[f];
  if (a.latitude != null) parameters.Latitude = String(a.latitude);
  if (a.longitude != null) parameters.Longitude = String(a.longitude);
  parameters.Description = a.description;
  return { cmdlet: 'New-CsOnlineLisCivicAddress', parameters, objectType: 'civic_address', objectId: a.id, assignTo: civicAddressVar(a.id) };
}

/**
 * New-CsOnlineLisLocation for a place that isn't in Teams. `civicAddressId` is the live id, or, for an address created earlier in
 * the same run, a reference to the variable that holds it.
 */
export function planLisLocation(place: { id: string; name: string }, civicAddressId: string | VarRef): CmdletInvocation {
  return {
    cmdlet: 'New-CsOnlineLisLocation',
    parameters: { CivicAddressId: civicAddressId, Location: place.name },
    objectType: 'lis_location',
    objectId: place.id,
    assignTo: lisLocationVar(place.id),
  };
}

/* --------------------- dynamic emergency calling (C4) --------------------- */

/** Section 6 step 3: the network identifiers Teams matches a client against (Wi-Fi, switch/port, switch, subnet), each to a place. */
export const E911_NETWORK_OBJECT_TYPES = ['lis_subnet', 'lis_wireless_access_point', 'lis_switch', 'lis_port', 'trusted_ip'] as const;
export type E911NetworkObjectType = (typeof E911_NETWORK_OBJECT_TYPES)[number];

const NETWORK_CMDLET = {
  lis_subnet: 'Set-CsOnlineLisSubnet',
  lis_wireless_access_point: 'Set-CsOnlineLisWirelessAccessPoint',
  lis_switch: 'Set-CsOnlineLisSwitch',
  lis_port: 'Set-CsOnlineLisPort',
} as const;

/** The Remove- for each, by the parameters that identify it (rollback of something a run added). */
export const NETWORK_REMOVE: Record<keyof typeof NETWORK_CMDLET, { cmdlet: string; keys: string[] }> = {
  lis_subnet: { cmdlet: 'Remove-CsOnlineLisSubnet', keys: ['Subnet'] },
  lis_wireless_access_point: { cmdlet: 'Remove-CsOnlineLisWirelessAccessPoint', keys: ['BSSID'] },
  lis_switch: { cmdlet: 'Remove-CsOnlineLisSwitch', keys: ['ChassisID'] },
  lis_port: { cmdlet: 'Remove-CsOnlineLisPort', keys: ['ChassisID', 'PortID'] },
};

/**
 * Set-CsOnlineLisSubnet / -WirelessAccessPoint / -Switch / -Port: adds the identifier, or moves it to the place. Nothing when Teams
 * already has it at that place. `identify` is the cmdlet's identifying parameters, e.g. { Subnet: '10.20.0.0' }.
 */
export function planNetworkIdentifier(
  objectType: keyof typeof NETWORK_CMDLET,
  rowId: string,
  identify: Record<string, string>,
  locationId: string,
  description: string,
  liveLocationId: string | null | undefined,
): CmdletInvocation[] {
  if (liveLocationId && liveLocationId.toLowerCase() === locationId.toLowerCase()) return [];
  return [
    {
      cmdlet: NETWORK_CMDLET[objectType],
      parameters: { ...identify, LocationId: locationId, Description: description },
      objectType,
      objectId: rowId,
      ...(liveLocationId ? { differences: [{ setting: 'Emergency location', design: locationId, teams: liveLocationId }] } : {}),
    },
  ];
}

/** New-CsTenantTrustedIPAddress for a trusted IP Teams doesn't have. One Teams has already is left as it is. */
export function planTrustedIp(rowId: string, ip: string, mask: number | null, description: string, inTeams: boolean): CmdletInvocation[] {
  if (inTeams) return [];
  return [
    {
      cmdlet: 'New-CsTenantTrustedIPAddress',
      parameters: { IPAddress: ip.trim(), ...(mask != null ? { MaskBits: mask } : {}), Description: description },
      objectType: 'trusted_ip',
      objectId: rowId,
    },
  ];
}
