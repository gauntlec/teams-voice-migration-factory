import { VOICEMAIL_UNANSWERED_DEFAULT, delegateMatchesLive, forwardingMatchesLive, pickupGroupMatchesLive, unansweredMatchesLive } from './calling-settings';
import {
  AA_CALLABLE_ENTITY_KINDS,
  AA_DIRECTORY_SEARCH_METHODS,
  AA_SUPPORTED_LANGUAGES,
  AA_DTMF_RESPONSES,
  AA_MENU_OPTION_ACTIONS,
  AA_SCHEDULE_TYPES,
  CALL_QUEUE_NO_AGENT_ACTIONS,
  CALL_QUEUE_OVERFLOW_ACTIONS,
  CALL_QUEUE_ROUTING_METHODS,
  CALL_QUEUE_TIMEOUT_ACTIONS,
  GREETING_TYPES,
  POLICY_KIND_TO_TENANT_TYPE,
  POLICY_KINDS,
  RESOURCE_ACCOUNT_APPLICATION_IDS,
} from './domain';
import type { LiveAutoAttendantStructured } from './aa-live-parse';
import { accessWarnings, resolveUpnIds, sameIds, type UserNameExtension } from './voice-app-access';

/**
 * What Discovery's live-tenant snapshot (tenant_users) knows about a UPN -
 * the same data BuildValidationService compares against for Design & Build's
 * amber "pending change" badge (apps/api/src/modules/build/
 * build-validation.service.ts), reused here so a deployment only issues a
 * cmdlet when it would actually change something. `undefined` means no live
 * row was found for this UPN (e.g. a brand-new user not yet in the tenant) -
 * callers fall back to always emitting, since there's nothing to diff
 * against.
 */
export interface LiveIdentityState {
  enterpriseVoiceEnabled: boolean;
  lineUri: string | null;
  /** keyed by TenantPolicyType (e.g. 'OnlineVoiceRoutingPolicy') - the raw tenant_users.policies shape. */
  policies: Record<string, string | null>;
  /** tenant_users.entra_id - the real Entra/Azure AD object GUID, needed by cmdlets that take -Users/-Identities as GUIDs (e.g. Set-CsCallQueue), not UPNs. NOT tenant_users.object_id, which is our own internal tenant_objects.id row reference - a bug fixed this session (confirmed against OVP012's real live Call Queue Agents, whose ObjectId matched entra_id, never object_id). */
  objectId?: string;
  /**
   * From a targeted Get-CsOnlineVoicemailUserSettings check (Design &
   * Build's "Validate against tenant"), not the full-tenant sweep -
   * Get-CsOnlineVoicemailUserSettings has no bulk/wildcard form (confirmed
   * against Microsoft Learn: -Identity is mandatory, single value), so it
   * can't join Get-CsOnlineUser's tenant-wide sweep. `undefined` means this
   * UPN has never had a targeted check run - planIdentityRow falls back to
   * always emitting, same as an unmatched `live` elsewhere in this file.
   */
  voicemailEnabled?: boolean;
  voicemailPromptLanguage?: string | null;
  /**
   * Get-CsUserCallingSettings, read by the sync for voice-enabled users. `undefined` = never read for this user, so planIdentityRow
   * falls back to always emitting a designed call forwarding / call group / delegate setting.
   */
  callingSettings?: import('./calling-settings').LiveCallingSettings;
}

/** Last 10 significant digits, for loose number matching (same rule Site Data and Design & Build use). */
function numKey(v: string | null | undefined): string {
  return String(v ?? '').replace(/\D/g, '').slice(-10);
}

/**
 * One local, non-mutating object-constructor line needed before a compound
 * cmdlet can run - e.g. Auto Attendant deployment's real construction chain
 * (New-CsAutoAttendantCallableEntity -> ...Prompt -> ...MenuOption ->
 * ...Menu -> ...CallFlow -> New-CsOnlineSchedule -> ...CallHandlingAssociation)
 * before the one call that actually mutates the tenant
 * (New-CsAutoAttendant). Assigned to a PowerShell variable so later steps -
 * including the CmdletInvocation's own `parameters` - can reference it via
 * a `VarRef` instead of a literal value. Never audited/recorded on its own;
 * see renderCommand and handleDeploymentRun in apps/worker/src/main.ts,
 * which treats a CmdletInvocation with a `preamble` as a single change.
 */
export interface PreambleCallStep {
  kind?: 'call';
  /** PowerShell variable name (no leading $) this step's result is assigned to. */
  assignTo: string;
  cmdlet: string;
  parameters: Record<string, unknown>;
  /** Only for a Get- lookup by -NameFilter: keep just the object with exactly this name. */
  exactName?: string;
}

/**
 * `$target.property = value` - not a cmdlet call. Set-CsAutoAttendant has no
 * -Identity/-Name/-LanguageId/... parameters of its own (confirmed against
 * Microsoft Learn - its entire parameter surface is `-Instance`/`-Tenant`);
 * the only supported pattern is Get-CsAutoAttendant -Identity ... into a
 * variable, set each property on that object, then
 * Set-CsAutoAttendant -Instance $that. These steps are how
 * planAutoAttendantRow renders the "set each property" half of that.
 */
export interface PreambleAssignStep {
  kind: 'assign';
  /** PowerShell variable name (no leading $) whose property is being set. */
  target: string;
  property: string;
  value: unknown;
}

export type PreambleStep = PreambleCallStep | PreambleAssignStep;

/** Get-CsCallQueue/Get-CsAutoAttendant -NameFilter matches part of a name, so an exact match is one more fixed filter on the same name. */
const exactNameFilter = (name: string) => ` | Where-Object { $_.Name -eq ${psQuote(name)} }`;

/**
 * Sentinel: reference an earlier PreambleStep's result by variable name,
 * instead of a literal value. `prop` renders a property access on it
 * (`$name.Id`) - needed for New-CsAutoAttendantCallHandlingAssociation's
 * -ScheduleId/-CallFlowId, which take the *string* Id a locally-constructed
 * New-CsOnlineSchedule/New-CsAutoAttendantCallFlow object generates, not the
 * object itself.
 */
export interface VarRef {
  $var: string;
  prop?: string;
}

/**
 * "Global" isn't a per-user policy you can grant by name - it's what a user
 * has when there's no per-user assignment. Teams reports it as no value
 * (Get-CsOnlineUser's policy field is empty), and it's granted by unassigning:
 * Grant-Cs*Policy -PolicyName $null (Microsoft Learn: "To unassign a per-user
 * policy, set the PolicyName to a null value ($null)").
 */
export function isGlobalPolicyName(name: string | null | undefined): boolean {
  return !!name && /^global$/i.test(name.trim());
}

/** Whether a user's live policy already matches the design - with "Global" matching no assignment at all. */
export function policyMatchesLive(target: string, live: string | null | undefined): boolean {
  if (isGlobalPolicyName(target)) return live == null || live === '' || isGlobalPolicyName(live);
  return live === target;
}

/** The -PolicyName value to grant a designed policy: the name, or $null for Global. */
function grantPolicyName(target: string): string | VarRef {
  return isGlobalPolicyName(target) ? { $var: 'null' } : target;
}

function isVarRef(v: unknown): v is VarRef {
  return typeof v === 'object' && v !== null && typeof (v as VarRef).$var === 'string';
}

/**
 * Renders as a literal empty PowerShell array, `@()`. renderValue drops an
 * ordinary empty array (an optional parameter left blank), but a parameter that
 * is both mandatory and AllowEmptyCollection - Set-CsUserCallingSettings
 * -CallGroupTargets, which is how a call group is cleared - needs the explicit
 * empty list: left out, PowerShell prompts for it, and in the worker's piped
 * session that prompt waits for the next line of input until the command times
 * out. Only this one literal is ever rendered verbatim, never arbitrary text.
 */
export interface PsEmptyArray {
  $ps: '@()';
}
export const PS_EMPTY_ARRAY: PsEmptyArray = { $ps: '@()' };
function isPsEmptyArray(v: unknown): v is PsEmptyArray {
  return typeof v === 'object' && v !== null && (v as PsEmptyArray).$ps === '@()';
}

/**
 * The `cmdlet` of a deployment_changes row that records a user or common area phone left out of a run
 * (or stopped part way) instead of a command sent to Teams. Its `message` says why.
 */
export const NOT_DEPLOYED_CMDLET = '(not deployed)';

/** One setting that made the planner send a command: what the design wants and what Teams has, in words. */
export interface SettingDifference {
  setting: string;
  design: string;
  teams: string;
}

/** A difference as one phrase, for a warning line. */
export function formatDifference(d: SettingDifference): string {
  return `${d.setting.charAt(0).toLowerCase()}${d.setting.slice(1)} (design ${d.design}, live ${d.teams})`;
}

const NOT_SET = 'Not set';
const shown = (v: string | number | boolean | null | undefined): string => (v === null || v === undefined || v === '' ? NOT_SET : typeof v === 'boolean' ? (v ? 'On' : 'Off') : String(v));
const shownList = (v: string[]): string => (v.length ? v.join(', ') : 'None');

export interface CmdletInvocation {
  cmdlet: string;
  parameters: Record<string, unknown>;
  objectType: string;
  objectId?: string;
  /**
   * Why a command is planned against a live object, from the comparison that planned it, so a report can't disagree with what would be
   * sent. Absent when there is nothing to compare with (a new object).
   */
  differences?: SettingDifference[];
  /** Planned because of a Voxshift default, not anything designed for this row, so it doesn't count as drift. */
  byDefault?: boolean;
  /**
   * True for a cmdlet that must never run live - e.g. New-CsOnlineApplicationInstance,
   * which always needs a manual licensing step (a role a Teams Administrator
   * doesn't have) before anything downstream can succeed. A deferred call is
   * always rendered to the exported script and recorded as 'whatif', in both
   * dry_run and execute mode - see handleDeploymentRun in apps/worker/src/main.ts.
   */
  deferred?: boolean;
  /**
   * Local object-construction lines to run first - see PreambleStep.
   * `renderCommand` flattens these into one multi-line string for display
   * (What-If preview, exported PS1 script), but PwshTeamsExecutor.invoke
   * executes each step as its own separate round-trip to the pwsh session,
   * then the final call as one more - so a hang or error pins to a single
   * named step instead of an opaque combined script. Still exactly one
   * deployment_changes row per CmdletInvocation regardless of preamble size.
   */
  preamble?: PreambleStep[];
  /**
   * Keep what the cmdlet returns in this PowerShell variable (no leading $), so a later call in the same run (or the exported script)
   * can use it with a VarRef, and the worker can read ids back from it (TeamsExecutor.readVar). E911 C3: a new civic address's
   * CivicAddressId feeds the places created in it.
   */
  assignTo?: string;
}

/**
 * Every character PowerShell treats as a single-quote delimiter: the straight
 * apostrophe plus the smart/typographic single quotes (U+2018 ‘, U+2019 ’,
 * U+201A ‚, U+201B ‛). Microsoft Learn (about_Quoting_Rules) says PowerShell
 * reads smart quotes as ordinary quotes, and the parser was confirmed to end a
 * single-quoted literal at each of these four.
 */
const PS_SINGLE_QUOTE_CHARS = /['\u2018\u2019\u201A\u201B]/g;

/**
 * PowerShell single-quoted string literal. Single quotes are the only safe
 * choice here: PS double-quoted strings interpolate `$variables` and treat
 * backslash as a plain character (not an escape), so `JSON.stringify` output
 * (which escapes `"` as `\"`) does NOT close cleanly inside one - a value
 * containing a `"` breaks out of the literal and the remainder is parsed as
 * live PowerShell. Inside a single-quoted literal nothing is special except
 * the single-quote characters, and each one is escaped by doubling it (Learn:
 * `'don''t'`, and `'‘‘smart’’'` for the smart forms). Doubling every one of the
 * four quote characters is what keeps a value like `Sales’ Queue` from ending
 * the literal early - previously only the straight `'` was doubled, so a
 * curly apostrophe broke the script, and anything after it ran as PowerShell.
 */
export function psQuote(v: string): string {
  return `'${v.replace(PS_SINGLE_QUOTE_CHARS, (q) => q + q)}'`;
}

/** Renders a VarRef as `$name` or, with `prop` set, `$name.Prop` (no quoting either way - it's a variable/property reference, not a literal). */
function renderVarRef(v: VarRef): string {
  return v.prop ? `$${v.$var}.${v.prop}` : `$${v.$var}`;
}

/** Render one -Param value; a VarRef renders per renderVarRef. */
function renderValue(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (isVarRef(v)) return renderVarRef(v);
  if (isPsEmptyArray(v)) return '@()';
  if (Array.isArray(v)) {
    if (v.length === 0) return null;
    return `@(${v.map((item) => (isVarRef(item) ? renderVarRef(item) : psQuote(String(item)))).join(', ')})`;
  }
  if (typeof v === 'boolean') return `$${v}`;
  if (typeof v === 'number') return String(v);
  return psQuote(String(v));
}

/** Render one `Cmdlet -Param value ...` statement, with no assignment/wrapping. */
export function renderStatement(cmdlet: string, parameters: Record<string, unknown>): string {
  const parts = [cmdlet];
  for (const [k, v] of Object.entries(parameters)) {
    const rendered = renderValue(v);
    if (rendered === null) continue;
    // A boolean must bind with colon syntax (-Param:$true), never a bare
    // space (-Param $true) - PowerShell only auto-consumes the next token
    // for a switch parameter when it's `:`-joined; written with a space,
    // $true/$false is parsed as a *positional* argument instead, and fails
    // with "A positional parameter cannot be found that accepts argument
    // 'True'" the moment the cmdlet has no positional slot free - confirmed
    // live on New-CsOnlineSchedule's -WeeklyRecurrentSchedule/-Complement.
    // Colon syntax is valid for every switch AND every plain [bool]
    // parameter, so it's safe to use unconditionally here.
    parts.push(typeof v === 'boolean' ? `-${k}:${rendered}` : `-${k} ${rendered}`);
  }
  return parts.join(' ');
}

/**
 * Render exactly one PreambleStep as its own standalone statement - either
 * `$var = Cmdlet ...` (call) or `$target.property = value` (assign). Used
 * both by renderCommand (the flattened preview/export text) and by
 * PwshTeamsExecutor.invoke, which now runs each step as its own separate
 * round-trip to the pwsh session instead of bundling every step into one
 * script - see that file for why (a hung step used to be untraceable inside
 * an opaque multi-line blob).
 */
export function renderPreambleStep(step: PreambleStep): string {
  return step.kind === 'assign'
    ? `$${step.target}.${step.property} = ${renderValue(step.value) ?? '$null'}`
    : `$${step.assignTo} = ${renderStatement(step.cmdlet, step.parameters)}${step.exactName ? exactNameFilter(step.exactName) : ''}`;
}

/**
 * Render a cmdlet + params as PowerShell (What-If output and the exported
 * PS1 script). A `preamble` renders as one construction line per step
 * before it, each usable by name (via VarRef) in any later step or in this
 * call's own `parameters`. This flattened text is for *display* only now -
 * PwshTeamsExecutor.invoke executes each line as its own round-trip rather
 * than sending this whole string at once.
 */
export function renderCommand(call: CmdletInvocation): string {
  const lines = (call.preamble ?? []).map(renderPreambleStep);
  lines.push(`${call.assignTo ? `$${call.assignTo} = ` : ''}${renderStatement(call.cmdlet, call.parameters)}`);
  return lines.join('\n');
}

/**
 * The exported .ps1 for a dry run or a read-only tenant, the only way a change
 * reaches such a tenant. The live path runs every step with -ErrorAction Stop
 * and abandons the object at its first failure; bare commands in a script keep
 * going after an error, so a failed New-CsAutoAttendantCallFlow leaves $flow1
 * empty and the next command builds from it. Stopping at the first error is the
 * safe equivalent for a script run by hand (Microsoft Learn's own examples use
 * -ErrorAction Stop for the same reason), and Disconnect still runs.
 */
export function renderExportScript(lines: string[], opts: { deploymentId: string }): string {
  return [
    '#Requires -Modules MicrosoftTeams',
    `# Voxshift deployment ${opts.deploymentId} - review each command before running.`,
    "$ErrorActionPreference = 'Stop'",
    'Connect-MicrosoftTeams',
    'try {',
    ...lines,
    '} finally {',
    '  Disconnect-MicrosoftTeams',
    '}',
  ].join('\n');
}

/** Comment line placed before a deferred call in the exported script (see CmdletInvocation.deferred). */
export const DEFERRED_SCRIPT_NOTE =
  '# Deferred: needs a manual licensing step (not possible with a Teams Administrator role) before the commands that depend on it can succeed.';

/** Mirrors dto.ts's callForwardingSchema exactly - see that file for the field-by-field cmdlet mapping. */
export interface CallForwardingSettings {
  forwarding?: {
    enabled: boolean;
    type?: 'Immediate' | 'Simultaneous';
    targetType?: 'Voicemail' | 'SingleTarget' | 'MyDelegates' | 'Group';
    target?: string | null;
  };
  unanswered?: {
    enabled: boolean;
    delaySeconds?: number;
    targetType?: 'Voicemail' | 'SingleTarget' | 'MyDelegates' | 'Group';
    target?: string | null;
  };
  busyOnBusy?: 'PlayBusySignal' | 'RedirectAsUnansweredCall' | 'RingUser';
}

/** Mirrors dto.ts's pickupGroupSchema - Set-CsUserCallingSettings' CallGroup settings group. */
export interface PickupGroupSettings {
  order: 'Simultaneous' | 'InOrder';
  targets: string[];
}

/** Mirrors dto.ts's delegateSchema - New-CsUserCallingDelegate's own parameters, one entry per delegate. */
export interface CallDelegate {
  delegateUpn: string;
  makeCalls: boolean;
  receiveCalls: boolean;
  manageSettings: boolean;
  pickUpHeldCalls: boolean;
  joinActiveCalls: boolean;
}

export interface BuildIdentityRow {
  id: string;
  upn: string;
  e164: string | null;
  number_type: string | null;
  revoke_ev: boolean;
  policies: Record<string, string | null> | null;
  voicemail: { enabled?: boolean | null; language?: string | null } | null;
  call_forwarding: CallForwardingSettings | null;
  pickup_group: PickupGroupSettings | null;
  delegates: CallDelegate[] | null;
  /**
   * E911 (docs/E911-LOCATIONS.md, C3): the Teams LocationId this row's number should have, worked out from its Emergency location
   * (null = leave the number's location as it is), and the one Discovery last read on the number.
   */
  emergency_location_id?: string | null;
  live_location_id?: string | null;
}

/**
 * The emergency location part of a number (section 6, step 4): with the assignment when the number is being assigned, or the
 * location-only form of Set-CsPhoneNumberAssignment when the number is already right and only its location differs.
 */
function numberLocationCall(
  number: string,
  want: string | null | undefined,
  has: string | null | undefined,
  objectType: string,
  objectId: string,
): CmdletInvocation | null {
  if (!want || want === (has ?? '')) return null;
  return {
    cmdlet: 'Set-CsPhoneNumberAssignment',
    parameters: { TelephoneNumber: number, LocationId: want },
    objectType,
    objectId,
    differences: [{ setting: 'Emergency location', design: want, teams: shown(has ?? null) }],
  };
}

/** hh:mm:ss format Set-CsUserCallingSettings' -UnansweredDelay expects. */
function toHms(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

/**
 * Flags a build_users/build_caps row whose phone number won't actually get
 * assigned: planIdentityRow's Set-CsPhoneNumberAssignment guard (below)
 * requires `number_type` too, and a row can easily have `e164` set with
 * `number_type` still null (e.g. populated from Site Data on a site with no
 * PSTN/licensing model chosen yet) - that command, and the Enterprise Voice
 * enablement it carries, then just silently never appears in the plan.
 */
export function identityRowWarnings(row: Pick<BuildIdentityRow, 'e164' | 'number_type' | 'policies'>): string[] {
  if (row.policies?.shared_calling_policy && row.e164) {
    // Per Microsoft's Shared Calling setup guide, a Shared Calling user
    // shouldn't be assigned a phone number at all - planIdentityRow enables
    // Enterprise Voice directly for these rows and never emits
    // Set-CsPhoneNumberAssignment with a number, so this row's number is
    // just being silently ignored rather than deployed wrong - flag it so
    // it's not mistaken for a working assignment.
    return [
      "Shared Calling policy is set but this row also has a phone number - Shared Calling users shouldn't have one assigned. The number on this row will be ignored by deployment.",
    ];
  }
  return row.e164 && !row.number_type
    ? ['Phone number set but no Number type - Set-CsPhoneNumberAssignment (and Enterprise Voice) will be skipped until Number type is set.']
    : [];
}

/**
 * Turn a build_users/build_caps row into the ordered list of cmdlets the
 * deployment engine would run. Mirrors the order in the real
 * Teams-Migration-Build .ps1: number assignment first, then policy grants.
 * Users and CAPs plan identically - only the object type tag differs, matching
 * `deployment_changes.object_type` ('user' | 'cap').
 */
/** For a setting Teams hasn't been asked about yet, so it can't be called a difference from anything. */
const NOT_READ = 'Not read yet';
function describeForwarding(f: CallForwardingSettings['forwarding'] | null | undefined): string {
  if (!f?.enabled) return 'Off';
  return [f.type, f.targetType, f.target].filter(Boolean).join(', ');
}
function describeUnanswered(u: CallForwardingSettings['unanswered'] | null | undefined): string {
  if (!u?.enabled) return 'Off';
  return [u.targetType, u.target, u.delaySeconds != null ? `after ${u.delaySeconds} seconds` : null].filter(Boolean).join(', ');
}
function describePickupGroup(p: PickupGroupSettings | null | undefined): string {
  if (!p?.targets?.length) return 'None';
  return `${p.targets.join(', ')}${p.order ? ` (${p.order})` : ''}`;
}
function describeDelegate(d: CallDelegate | null | undefined): string {
  if (!d) return 'Not a delegate';
  const can = [d.makeCalls && 'make calls', d.receiveCalls && 'receive calls', d.manageSettings && 'manage settings', d.pickUpHeldCalls && 'pick up held calls', d.joinActiveCalls && 'join active calls'].filter(Boolean);
  return can.length ? `Can ${can.join(', ')}` : 'No permissions';
}

export function planIdentityRow(
  row: BuildIdentityRow,
  objectType: 'user' | 'cap',
  live?: LiveIdentityState,
): CmdletInvocation[] {
  const calls: CmdletInvocation[] = [];
  const identity = row.upn;
  const diff = (setting: string, design: string | boolean | null | undefined, teams: string | boolean | null | undefined) =>
    live ? { differences: [{ setting, design: shown(design), teams: shown(teams) }] } : {};

  if (row.revoke_ev) {
    // Skip if live already shows EV off - nothing left to revoke.
    if (!live || live.enterpriseVoiceEnabled) {
      calls.push({
        cmdlet: 'Remove-CsPhoneNumberAssignment',
        parameters: { Identity: identity, RemoveAll: true },
        objectType,
        objectId: row.id,
        ...diff('Enterprise Voice', 'Off, number removed', true),
      });
    }
    return calls;
  }

  if (row.policies?.shared_calling_policy) {
    // Shared Calling users don't get a phone number - Set-CsPhoneNumberAssignment's
    // separate "Attribute" parameter set enables Enterprise Voice on its own
    // (see docs/DEPLOYMENT.md and Microsoft's Shared Calling setup guide).
    // The Grant-CsTeamsSharedCallingRoutingPolicy call below (from POLICY_KINDS)
    // is what actually gives them calling via the resource account.
    if (!live || !live.enterpriseVoiceEnabled) {
      calls.push({
        cmdlet: 'Set-CsPhoneNumberAssignment',
        parameters: { Identity: identity, EnterpriseVoiceEnabled: true },
        objectType,
        objectId: row.id,
        ...diff('Enterprise Voice', true, false),
      });
    }
  } else if (row.e164 && row.number_type && (!live || numKey(live.lineUri) !== numKey(row.e164))) {
    // Skip if live already has this number - can only compare the number
    // itself (normalized), not the assignment type (DirectRouting/CallingPlan/
    // etc): Discovery doesn't track live number type per-assignment.
    calls.push({
      cmdlet: 'Set-CsPhoneNumberAssignment',
      parameters: {
        Identity: identity,
        PhoneNumber: row.e164,
        PhoneNumberType: row.number_type,
        ...(row.emergency_location_id ? { LocationId: row.emergency_location_id } : {}),
      },
      objectType,
      objectId: row.id,
      ...diff('Phone number', row.e164, live?.lineUri),
    });
  } else if (row.e164 && row.number_type) {
    const loc = numberLocationCall(row.e164, row.emergency_location_id, row.live_location_id, objectType, row.id);
    if (loc) calls.push(loc);
  }

  for (const kind of POLICY_KINDS) {
    const value = row.policies?.[kind.key];
    if (!value) continue;
    // Every kind maps to a live TenantPolicyType (POLICY_KIND_TO_TENANT_TYPE);
    // the guard is just defensive for any future kind added without one.
    const tenantType = POLICY_KIND_TO_TENANT_TYPE[kind.key];
    if (tenantType && live && policyMatchesLive(value, live.policies[tenantType])) continue;
    calls.push({
      cmdlet: kind.cmdlet,
      parameters: { Identity: identity, PolicyName: grantPolicyName(value) },
      objectType,
      objectId: row.id,
      ...diff(kind.label, value, (tenantType ? live?.policies[tenantType] : undefined) ?? 'Global (default)'),
    });
  }

  // Voicemail on/off + language are settings we set directly in Teams
  // (Set-CsOnlineVoicemailUserSettings), not a policy grant - separate from
  // voicemail_policy in POLICY_KINDS above, which governs a different set of
  // tenant-defined behaviours. `row.voicemail.enabled` undefined/null means
  // "not designed yet" and is left alone; explicitly true/false is a real
  // target either way. Diffed against live.voicemailEnabled/
  // voicemailPromptLanguage when available (from a targeted
  // Get-CsOnlineVoicemailUserSettings check - see LiveIdentityState); if that
  // UPN has never had a targeted check run, `live.voicemailEnabled` is
  // undefined and this falls back to always emitting, same as every other
  // live-optional check in this function.
  if (row.voicemail?.enabled != null) {
    const matches =
      live?.voicemailEnabled === row.voicemail.enabled &&
      (!row.voicemail.enabled || !row.voicemail.language || live.voicemailPromptLanguage === row.voicemail.language);
    if (!matches) {
      calls.push({
        cmdlet: 'Set-CsOnlineVoicemailUserSettings',
        parameters: {
          Identity: identity,
          VoicemailEnabled: row.voicemail.enabled,
          ...(row.voicemail.enabled && row.voicemail.language ? { PromptLanguage: row.voicemail.language } : {}),
        },
        objectType,
        objectId: row.id,
        ...(live
          ? {
              differences:
                live.voicemailEnabled === row.voicemail.enabled
                  ? [{ setting: 'Voicemail language', design: shown(row.voicemail.language), teams: shown(live.voicemailPromptLanguage) }]
                  : [{ setting: 'Voicemail', design: shown(row.voicemail.enabled), teams: live.voicemailEnabled === undefined ? NOT_READ : shown(live.voicemailEnabled) }],
            }
          : {}),
      });
    }
  }

  // Call forwarding / unanswered / busy-on-busy / pickup group / delegates -
  // Set-CsUserCallingSettings and New-CsUserCallingDelegate, per
  // docs/DEPLOYMENT.md's "natural next increment". None of these are
  // diffable against live state yet (Discovery doesn't capture
  // Get-CsUserCallingSettings - see build-validation.service.ts), so - like
  // voicemail above - they always re-issue whenever a target is designed.
  const liveCalling = live?.callingSettings;
  if (row.call_forwarding?.forwarding && !(liveCalling && forwardingMatchesLive(row.call_forwarding.forwarding, liveCalling.callForwarding.forwarding))) {
    const f = row.call_forwarding.forwarding;
    calls.push({
      cmdlet: 'Set-CsUserCallingSettings',
      parameters: {
        Identity: identity,
        IsForwardingEnabled: f.enabled,
        ...(f.enabled ? { ForwardingType: f.type, ForwardingTargetType: f.targetType, ForwardingTarget: f.target } : {}),
      },
      objectType,
      objectId: row.id,
      ...diff('Call forwarding', describeForwarding(f), liveCalling ? describeForwarding(liveCalling.callForwarding.forwarding) : NOT_READ),
    });
  }
  // A user with voicemail on and no choice of their own gets the default, unless Teams already has an active rule for them: someone
  // chose that, and a default mustn't overwrite it. It isn't a difference from the design, so it never counts as drift (byDefault).
  const designedUnanswered = row.call_forwarding?.unanswered;
  const liveUnanswered = liveCalling?.callForwarding?.unanswered;
  const unansweredByDefault = !designedUnanswered && objectType === 'user' && row.voicemail?.enabled === true && !liveUnanswered?.enabled;
  const u: CallForwardingSettings['unanswered'] = designedUnanswered ?? (unansweredByDefault ? VOICEMAIL_UNANSWERED_DEFAULT : undefined);
  if (u && !(liveCalling && unansweredMatchesLive(u, liveUnanswered))) {
    calls.push({
      ...(unansweredByDefault ? { byDefault: true } : {}),
      cmdlet: 'Set-CsUserCallingSettings',
      parameters: {
        Identity: identity,
        IsUnansweredEnabled: u.enabled,
        ...(u.enabled
          ? {
              UnansweredDelay: toHms(u.delaySeconds ?? 20),
              UnansweredTargetType: u.targetType,
              ...(u.target ? { UnansweredTarget: u.target } : {}),
            }
          : {}),
      },
      objectType,
      objectId: row.id,
      ...diff('If a call is unanswered', describeUnanswered(u), liveCalling ? describeUnanswered(liveUnanswered) : NOT_READ),
    });
  }
  if (row.call_forwarding?.busyOnBusy && !(liveCalling && liveCalling.callForwarding.busyOnBusy === row.call_forwarding.busyOnBusy)) {
    calls.push({
      cmdlet: 'Set-CsUserCallingSettings',
      parameters: { Identity: identity, BusyOnBusyOption: row.call_forwarding.busyOnBusy },
      objectType,
      objectId: row.id,
      ...diff('Busy on busy', row.call_forwarding.busyOnBusy, liveCalling ? liveCalling.callForwarding.busyOnBusy : NOT_READ),
    });
  }
  // build_users/build_caps.pickup_group defaults to `{}` (NOT NULL, see the
  // 0001_init migration) for every never-designed row, so checking the
  // object's mere presence would fire this call for literally every row on
  // every deploy. `order` is only ever set by the settings dialog's own
  // save (BuildSiteWorkspace.tsx) - present means "explicitly designed",
  // absent means "still the untouched default" - so it's the real signal,
  // not `.targets.length` (which the dialog can legitimately save as empty
  // to clear a previously-saved group).
  if (row.pickup_group?.order && !(liveCalling && pickupGroupMatchesLive(row.pickup_group, liveCalling.pickupGroup))) {
    calls.push({
      cmdlet: 'Set-CsUserCallingSettings',
      parameters: {
        Identity: identity,
        CallGroupOrder: row.pickup_group.order,
        // Empty means "clear the group": it must still be sent, as an explicit @().
        CallGroupTargets: row.pickup_group.targets?.length ? row.pickup_group.targets : PS_EMPTY_ARRAY,
      },
      objectType,
      objectId: row.id,
      ...diff('Call group', describePickupGroup(row.pickup_group), liveCalling ? describePickupGroup(liveCalling.pickupGroup) : NOT_READ),
    });
  }
  for (const d of Array.isArray(row.delegates) ? row.delegates : []) {
    // New-CsUserCallingDelegate -Delegate is mandatory; a blank one would render
    // without it and make PowerShell prompt (hanging the run), so skip it.
    if (!d.delegateUpn?.trim()) continue;
    if (liveCalling && delegateMatchesLive(d, liveCalling.delegates)) continue;
    calls.push({
      cmdlet: 'New-CsUserCallingDelegate',
      parameters: {
        Identity: identity,
        Delegate: d.delegateUpn,
        MakeCalls: d.makeCalls,
        ReceiveCalls: d.receiveCalls,
        ManageSettings: d.manageSettings,
        PickUpHeldCalls: d.pickUpHeldCalls,
        JoinActiveCalls: d.joinActiveCalls,
      },
      objectType,
      objectId: row.id,
      ...diff(
        `Delegate ${d.delegateUpn}`,
        describeDelegate(d),
        liveCalling ? describeDelegate(liveCalling.delegates.find((l) => l.delegateUpn?.toLowerCase() === d.delegateUpn.toLowerCase())) : NOT_READ,
      ),
    });
  }

  return calls;
}

export interface BuildResourceAccountRow {
  id: string;
  upn: string;
  display_name: string | null;
  kind: 'auto_attendant' | 'call_queue';
  location_id: string | null;
  phone_number: string | null;
  number_type: string | null;
  voice_routing_policy: string | null;
  application_id: string | null;
  /** E911 (C3): as on BuildIdentityRow. When set it's used instead of the old free-text location_id. */
  emergency_location_id?: string | null;
  live_location_id?: string | null;
}

/** Same gap as identityRowWarnings, for build_resource_accounts. */
export function resourceAccountRowWarnings(row: Pick<BuildResourceAccountRow, 'phone_number' | 'number_type'>): string[] {
  return row.phone_number && !row.number_type
    ? ['Phone number set but no Number type - Set-CsPhoneNumberAssignment (and Enterprise Voice) will be skipped until Number type is set.']
    : [];
}

/**
 * Resource accounts are a genuine two-phase process (see docs/DEPLOYMENT.md):
 * New-CsOnlineApplicationInstance always needs a Phone System license applied
 * by a User/Global Admin before anything else can succeed - a role a Teams
 * Administrator doesn't have. So phase 1 is always `deferred: true` (rendered
 * to the exported script, never invoked live, in either dry_run or execute
 * mode). Only once the row has an `application_id` from a completed phase 1
 * does phase 2 (number + voice routing policy, live-capable) run.
 */
export function planResourceAccountRow(row: BuildResourceAccountRow, live?: LiveIdentityState): CmdletInvocation[] {
  if (!row.application_id) {
    return [
      {
        cmdlet: 'New-CsOnlineApplicationInstance',
        parameters: {
          UserPrincipalName: row.upn,
          ApplicationId: RESOURCE_ACCOUNT_APPLICATION_IDS[row.kind],
          DisplayName: row.display_name ?? row.upn,
        },
        objectType: 'resource_account',
        objectId: row.id,
        deferred: true,
      },
    ];
  }

  const calls: CmdletInvocation[] = [];
  // Same diffing as planIdentityRow - a resource account is a normal
  // Entra/Teams identity under its own UPN, so it appears in tenant_users
  // (Discovery's live snapshot) just like a regular user or CAP.
  if (row.phone_number && row.number_type && (!live || numKey(live.lineUri) !== numKey(row.phone_number))) {
    calls.push({
      cmdlet: 'Set-CsPhoneNumberAssignment',
      parameters: {
        Identity: row.upn,
        PhoneNumber: row.phone_number,
        PhoneNumberType: row.number_type,
        ...((row.emergency_location_id ?? row.location_id) ? { LocationId: row.emergency_location_id ?? row.location_id } : {}),
      },
      objectType: 'resource_account',
      objectId: row.id,
      ...(live ? { differences: [{ setting: 'Phone number', design: shown(row.phone_number), teams: shown(live.lineUri) }] } : {}),
    });
  } else if (row.phone_number && row.number_type) {
    const loc = numberLocationCall(row.phone_number, row.emergency_location_id, row.live_location_id, 'resource_account', row.id);
    if (loc) calls.push(loc);
  }
  if (row.voice_routing_policy && (!live || !policyMatchesLive(row.voice_routing_policy, live.policies['OnlineVoiceRoutingPolicy']))) {
    calls.push({
      cmdlet: 'Grant-CsOnlineVoiceRoutingPolicy',
      parameters: { Identity: row.upn, PolicyName: grantPolicyName(row.voice_routing_policy) },
      objectType: 'resource_account',
      objectId: row.id,
      ...(live ? { differences: [{ setting: 'Voice Routing Policy', design: shown(row.voice_routing_policy), teams: live.policies['OnlineVoiceRoutingPolicy'] ?? 'Global (default)' }] } : {}),
    });
  }
  return calls;
}

/* ========================================================================
 * Shared Calling routing policies - New-/Set-CsTeamsSharedCallingRoutingPolicy.
 * Confirmed against Microsoft Learn 2026-09-23: -Identity (name),
 * -ResourceAccount (an existing resource account's Identity/ObjectId, used
 * as outbound/callback caller ID), -EmergencyNumbers (array of PSTN numbers
 * reserved for emergency callback), -Description. A Shared Calling *user*
 * is granted an existing policy by name (POLICY_KINDS' shared_calling_policy
 * -> Grant-CsTeamsSharedCallingRoutingPolicy, already handled by
 * planIdentityRow) - this section is the separate, missing piece: managing
 * the policy OBJECT itself.
 * ======================================================================== */

export interface BuildSharedCallingPolicyRow {
  id: string;
  name: string;
  /** build_resource_accounts.id - resolved to its live Entra Object ID via raObjectIds before planning, same map planCallQueueRow/planAutoAttendantRow already use for a linked resource account. */
  resource_account_id: string | null;
  emergency_numbers: string[];
  description: string | null;
}

/**
 * What Discovery's live-tenant snapshot (tenant_policies, policy_type
 * 'TeamsSharedCallingRoutingPolicy') knows about a policy, matched by
 * lowercased Identity/name - no separate live capture needed, Discovery's
 * existing generic TENANT_POLICY_TYPES sweep (Get-Cs<type> for every entry,
 * apps/worker/src/discovery/cmdlets.ts) already stores the full raw object
 * under tenant_policies.data.
 */
export interface SharedCallingPolicyLiveState {
  identity: string;
  resourceAccount?: string;
  emergencyNumbers?: string[];
  description?: string;
}

/** Missing resource account is the only "silently produces an undeployable row" gap here - Microsoft Learn documents -ResourceAccount as required. */
export function sharedCallingPolicyRowWarnings(row: Pick<BuildSharedCallingPolicyRow, 'resource_account_id'>, raObjectIds: Map<string, string>): string[] {
  if (!row.resource_account_id) {
    return ['No resource account set - New-CsTeamsSharedCallingRoutingPolicy requires one, so this policy will not deploy.'];
  }
  if (!raObjectIds.has(row.resource_account_id)) {
    return ['Linked resource account has no live Application Instance yet, so this policy cannot deploy until that resolves.'];
  }
  return [];
}

/**
 * New- when the policy doesn't exist live yet, Set- when it does and
 * something differs. Skips entirely (no calls) when the resource account
 * hasn't resolved live - same "don't guess, don't send a cmdlet certain to
 * fail" rule as every other row here.
 */
export function planSharedCallingPolicyRow(
  row: BuildSharedCallingPolicyRow,
  raObjectIds: Map<string, string>,
  live?: SharedCallingPolicyLiveState,
): CmdletInvocation[] {
  const resourceAccount = row.resource_account_id ? raObjectIds.get(row.resource_account_id) : undefined;
  if (!resourceAccount) return [];

  const sortedNumbers = [...row.emergency_numbers].sort();
  const parameters: Record<string, unknown> = {
    Identity: row.name,
    ResourceAccount: resourceAccount,
    ...(row.emergency_numbers.length ? { EmergencyNumbers: row.emergency_numbers } : {}),
    ...(row.description ? { Description: row.description } : {}),
  };

  if (!live) {
    return [{ cmdlet: 'New-CsTeamsSharedCallingRoutingPolicy', parameters, objectType: 'shared_calling_policy', objectId: row.id }];
  }
  const sortedLive = [...(live.emergencyNumbers ?? [])].sort();
  const differences: SettingDifference[] = [];
  if ((live.resourceAccount ?? '').toLowerCase() !== resourceAccount.toLowerCase()) differences.push({ setting: 'Resource account', design: resourceAccount, teams: shown(live.resourceAccount) });
  if (JSON.stringify(sortedNumbers) !== JSON.stringify(sortedLive)) differences.push({ setting: 'Emergency numbers', design: shownList(sortedNumbers), teams: shownList(sortedLive) });
  if ((live.description ?? undefined) !== (row.description ?? undefined)) differences.push({ setting: 'Description', design: shown(row.description), teams: shown(live.description) });
  if (!differences.length) return [];
  return [{ cmdlet: 'Set-CsTeamsSharedCallingRoutingPolicy', parameters, objectType: 'shared_calling_policy', objectId: row.id, differences }];
}

type CallQueueRoutingMethod = (typeof CALL_QUEUE_ROUTING_METHODS)[number];

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * Confirmed against Microsoft Learn: Set-CsCallQueue's Overflow/Timeout/
 * NoAgentActionTarget ("must be set to a Guid or a telephone number with a
 * mandatory 'tel:' prefix") and New-CsAutoAttendantCallableEntity's
 * ExternalPstn -Identity both require a raw PSTN number to carry a 'tel:'
 * prefix - a bare GUID (person, or a nested AA/CQ resource account) or an
 * already-prefixed value passes through unchanged.
 */
export function normalizePstnTarget(target: string): string {
  const trimmed = target.trim();
  if (GUID_RE.test(trimmed)) return trimmed;
  // A typed number often carries spaces, brackets, dots or dashes ("+1 (555) 555-0100"), which a TEL URI can't. Only those are
  // removed: a missing '+' is not guessed (the country code is unknown), it is warned about instead (externalNumberProblem).
  const prefix = /^tel:/i.exec(trimmed)?.[0] ?? 'tel:';
  return `${prefix}${trimmed.replace(/^tel:/i, '').replace(/[\s().-]/g, '')}`;
}

/**
 * Teams needs an outside number in E.164 form: '+', the country code, then the number (Microsoft Learn: 'tel:+1234567890'). A number
 * typed without the '+' is sent as typed and Teams may not reach it, so this says why (a phrase), or null when the number is fine or
 * not a phone number at all (a GUID or a person).
 */
export function externalNumberProblem(target: string | null | undefined): string | null {
  const t = target?.trim();
  if (!t || GUID_RE.test(t)) return null;
  const number = normalizePstnTarget(t).replace(/^tel:/i, '');
  if (/^\+\d{6,15}$/.test(number)) return null;
  return `"${t}" is not in international format - write it as '+', the country code, then the number (for example +15555550100)`;
}

/**
 * The international form of an outside number written without its '+', for a one-click fix next to externalNumberProblem's warning
 * (bug report "Refresh from Teams": Teams itself held tel:49..., so the import showed it that way). Only offered where the number can
 * only be international: '00' then the country code becomes '+', and a plain run of 8 to 15 digits that does not start with 0 gets a
 * '+'. A number starting with a single 0 is a national number whose country is unknown, so nothing is suggested. Never applied on its
 * own: the person sees the suggestion and chooses it. Returned without 'tel:'; deployment adds it.
 */
export function suggestInternationalNumber(target: string | null | undefined): string | null {
  const t = target?.trim();
  if (!t || GUID_RE.test(t) || !externalNumberProblem(t)) return null;
  const digits = normalizePstnTarget(t).replace(/^tel:/i, '');
  if (!/^\d+$/.test(digits)) return null;
  const international = digits.startsWith('00') ? digits.slice(2) : digits.startsWith('0') ? null : digits;
  return international && /^[1-9]\d{7,14}$/.test(international) ? `+${international}` : null;
}

/** Mirrors dto.ts's callQueueActionSchema - Set-CsCallQueue's Overflow/Timeout parameter groups. */
export interface CallQueueActionSettings {
  action?: string;
  threshold?: number;
  target?: string | null;
  /**
   * PowerShell only (not in Teams Admin Center): the call's priority, 1 (highest) to 5, when it is forwarded to another call
   * queue or auto attendant - Set-CsCallQueue -OverflowActionCallPriority / -TimeoutActionCallPriority / -NoAgentActionCallPriority.
   */
  priority?: number;
  /**
   * What the caller hears (text to speech) before the action: before being forwarded to a person or sent to a person's voicemail
   * (PowerShell only: -<Overflow|Timeout|NoAgent>Redirect<Person|Voicemail>TextToSpeechPrompt), or before the call is ended
   * (Disconnect / DisconnectWithBusy: -<Overflow|Timeout|NoAgent>DisconnectTextToSpeechPrompt).
   */
  redirectPrompt?: string;
  /** An uploaded audio prompt (voice_audio_files) played instead - -<X>Redirect<Person|Voicemail>AudioFilePrompt or -<X>DisconnectAudioFilePrompt. */
  redirectAudio?: { fileId: string; filename: string };
  /** SharedVoicemail only: the name of a Microsoft 365 group still to be made, kept until `target` is a real group. Never sent to Teams. */
  groupName?: string;
}

/**
 * The Set-CsCallQueue parameter stem for an exception action's prompt: `<X>RedirectPerson`, `<X>RedirectVoicemail` or
 * `<X>Disconnect` (append TextToSpeechPrompt / AudioFilePrompt), or null for an action that plays no prompt of its own.
 */
export function callQueuePromptStem(prefix: 'Overflow' | 'Timeout' | 'NoAgent', action: string | undefined): string | null {
  if (action === 'Forward') return `${prefix}RedirectPerson`;
  if (action === 'Voicemail') return `${prefix}RedirectVoicemail`;
  if (action === 'Disconnect' || action === 'DisconnectWithBusy') return `${prefix}Disconnect`;
  return null;
}

/**
 * A redirect audio prompt not yet imported to Teams: the worker swaps this for the id Import-CsOnlineAudioFile returns, in the
 * same live run (see resolveAudioPlaceholders in the worker). Shown as-is in a What-If.
 */
export const AUDIO_PLACEHOLDER = /^<audio:([0-9a-f-]{36})>$/i;
export const audioPlaceholder = (fileId: string) => `<audio:${fileId}>`;

/**
 * The Set-CsCallQueue parameters for one exception's PowerShell-only extras (priority, redirect prompt or audio), for its action.
 * `audio` = voice_audio_files.id -> the Teams audio file id it was imported as (absent: not imported yet, so a placeholder).
 */
export function callQueueActionExtras(prefix: 'Overflow' | 'Timeout' | 'NoAgent', settings: CallQueueActionSettings | null | undefined, audio: Map<string, string> = new Map()): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (settings?.action === 'Forward' && settings.priority != null) out[`${prefix}ActionCallPriority`] = settings.priority;
  const stem = callQueuePromptStem(prefix, settings?.action);
  const prompt = settings?.redirectPrompt?.trim();
  if (stem && prompt) out[`${stem}TextToSpeechPrompt`] = prompt;
  if (stem && settings?.redirectAudio) out[`${stem}AudioFilePrompt`] = audio.get(settings.redirectAudio.fileId) ?? audioPlaceholder(settings.redirectAudio.fileId);
  return out;
}

/** The live counterparts of callQueueActionExtras, from Get-CsCallQueue's output, for the action the queue has live. */
export function liveCallQueueActionExtras(prefix: 'Overflow' | 'Timeout' | 'NoAgent', data: Record<string, unknown>, action: string | undefined): { priority?: number; redirectPrompt?: string; redirectAudioId?: string } {
  const priority = data[`${prefix}ActionCallPriority`];
  const stem = callQueuePromptStem(prefix, action);
  const prompt = stem ? data[`${stem}TextToSpeechPrompt`] : undefined;
  const audio = stem ? data[`${stem}AudioFilePrompt`] : undefined;
  return {
    ...(action === 'Forward' && typeof priority === 'number' ? { priority } : {}),
    ...(typeof prompt === 'string' && prompt.trim() ? { redirectPrompt: prompt.trim() } : {}),
    ...(typeof audio === 'string' && audio ? { redirectAudioId: audio } : {}),
  };
}

export interface BuildCallQueueRow {
  id: string;
  name: string;
  routing_method: CallQueueRoutingMethod;
  agent_alert_time: number;
  presence_based_routing: boolean;
  /** agent UPNs - resolved to Entra object GUIDs via agentObjectIds before planning, see planCallQueueRow. */
  agents: string[];
  /**
   * Group agents (-DistributionLists): Entra object ids of distribution lists, mail-enabled security groups or Microsoft 365 groups,
   * sent as they are. null/undefined = not managed (Teams keeps its own groups); [] = none (any live ones are removed).
   */
  distribution_lists?: string[] | null;
  overflow: CallQueueActionSettings | null;
  timeout: CallQueueActionSettings | null;
  /** Zero-agents-opted-in action - same shape as overflow/timeout, Set-CsCallQueue -NoAgentAction/-NoAgentActionTarget. */
  no_agent_action: CallQueueActionSettings | null;
  /** Set-CsCallQueue -NoAgentApplyTo. */
  no_agent_apply_to: 'AllCalls' | 'NewCalls' | null;
  language_id: string | null;
  /** build_resource_accounts.id array - resolved to Application Instance GUIDs via raObjectIds. */
  resource_accounts: string[];
  /** -AuthorizedUsers / -HideAuthorizedUsers as UPNs, and -SharedVoicemailTriageSettingsTemplateId (voice-app-access.ts). null = not managed. */
  authorized_users?: string[] | null;
  hide_authorized_users?: string[] | null;
  voicemail_triage_template_id?: string | null;
}

/**
 * What Discovery's live-tenant snapshot (tenant_objects, object_type
 * 'call_queue') knows about a queue matched by Name - undefined means the
 * queue doesn't exist live yet, so New-CsCallQueue is emitted instead of
 * Set-CsCallQueue. `identity` is the queue's own Identity GUID, needed to
 * target Set-CsCallQueue and to associate a resource account with it.
 */
export interface CallQueueLiveState {
  identity: string;
  routingMethod?: string;
  agentAlertTime?: number;
  presenceBasedRouting?: boolean;
  /** The people added to the queue directly (liveCallQueueDirectAgentIds) - not the members of its groups. */
  agentObjectIds?: string[];
  /** Group agents: the -DistributionLists object ids (liveCallQueueGroupIds). */
  distributionListIds?: string[];
  overflowAction?: string;
  overflowThreshold?: number;
  /** Unwrapped via extractLiveCallTargetId - a raw GUID or 'tel:' number, directly comparable to resolveActionTarget's own output. */
  overflowActionTarget?: string;
  timeoutAction?: string;
  timeoutThreshold?: number;
  timeoutActionTarget?: string;
  /** No live NoAgentThreshold exists - "no agents" fires purely on zero agents opted in, not a numeric threshold. */
  noAgentAction?: string;
  noAgentActionTarget?: string;
  noAgentApplyTo?: string;
  authorizedUsers?: string[];
  hideAuthorizedUsers?: string[];
  voicemailTriageTemplateId?: string;
  /** PowerShell-only extras per exception (liveCallQueueActionExtras). */
  overflowExtras?: { priority?: number; redirectPrompt?: string; redirectAudioId?: string };
  timeoutExtras?: { priority?: number; redirectPrompt?: string; redirectAudioId?: string };
  noAgentExtras?: { priority?: number; redirectPrompt?: string; redirectAudioId?: string };
  languageId?: string;
  /**
   * From the live tenant_objects call_queue record's ApplicationInstances -
   * confirmed live across several real tenants this session (populates with
   * real GUIDs when a resource account is directly linked, `[]` when none
   * is - same field AutoAttendantLiveState already uses reliably), despite
   * an earlier comment here claiming Get-CsCallQueue's output "doesn't
   * reliably expose" this. That was wrong; the diffing below relies on it.
   */
  applicationInstanceIds?: string[];
}

/**
 * Get-CsCallQueue's Overflow/Timeout/NoAgentActionTarget each serialize as
 * an object ({ Id: string, ... }), not a plain string - same shape
 * populateStructuredFromLive's own targetOf closure
 * (apps/api/.../build.service.ts) already unwraps for the Populate path.
 * resolveLiveCallQueueState (duplicated in api and worker) needs the same
 * unwrap so planCallQueueRow's live-diff can compare it directly against
 * resolveActionTarget's own GUID/'tel:' output.
 */
export function extractLiveCallTargetId(raw: unknown): string | undefined {
  const o = raw as Record<string, unknown> | null;
  return o && typeof o.Id === 'string' ? o.Id : undefined;
}

/** A list of object ids as Get-CsCallQueue writes it: plain GUID strings, or objects carrying Id / ObjectId. */
function liveObjectIdList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => {
      if (typeof x === 'string') return x;
      const o = x as { Id?: unknown; ObjectId?: unknown } | null;
      return typeof o?.Id === 'string' ? o.Id : typeof o?.ObjectId === 'string' ? o.ObjectId : null;
    })
    .filter((x): x is string => !!x);
}

/** A live queue's group agents: the object ids in Get-CsCallQueue's DistributionLists (distribution lists, security or Microsoft 365 groups). */
export function liveCallQueueGroupIds(data: Record<string, unknown>): string[] {
  return liveObjectIdList(data.DistributionLists);
}

/**
 * The people added to a live queue one by one (-Users). Get-CsCallQueue's Agents is everyone who can answer, the members Teams expanded
 * from its groups included, so for a queue with groups that list would make each group member look like a person added directly (and
 * a deployment would add them all as people). When the queue has groups and Users is there, Users is used; otherwise Agents, as before.
 */
export function liveCallQueueDirectAgentIds(data: Record<string, unknown>): string[] {
  if (liveCallQueueGroupIds(data).length && Array.isArray(data.Users)) return liveObjectIdList(data.Users);
  return Array.isArray(data.Agents)
    ? (data.Agents as Record<string, unknown>[]).map((a) => (typeof a?.ObjectId === 'string' ? a.ObjectId : null)).filter((v): v is string => !!v)
    : [];
}

/** The group ids a queue's design manages: trimmed, no blanks or repeats (case-insensitive); null when not managed. */
export function designedGroupIds(groups: string[] | null | undefined): string[] | null {
  if (groups == null) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const g of groups) {
    const id = typeof g === 'string' ? g.trim() : '';
    if (!id || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    out.push(id);
  }
  return out;
}

/**
 * Get-CsCallQueue serializes RoutingMethod/OverflowAction/TimeoutAction/
 * NoAgentAction as their underlying numeric enum value, not the string name
 * PowerShell displays - confirmed against OVP012's real live tenant_objects
 * data this session (e.g. `OverflowAction: 3`, not `"SharedVoicemail"`).
 * Callers building CallQueueLiveState from raw tenant_objects.data must
 * decode through this instead of a bare `typeof v === 'string'` check, or
 * every real tenant's live-diff silently sees `undefined` and never detects
 * "unchanged". The numeric codes line up with these arrays' own index order.
 */
export function decodeCallQueueEnum(v: unknown, values: readonly string[]): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && values[v] !== undefined) return values[v];
  return undefined;
}

/**
 * Every UPN a Call Queue's Forward action targets (Overflow/Timeout/
 * NoAgent) across a batch of rows - the Design & Build editor's target
 * field is a freeform UpnAutocomplete (it also accepts a raw phone number
 * or an existing GUID), so a person target is stored as their plain UPN.
 * planCallQueueRow/callQueueRowWarnings need each one resolved to its live
 * Entra Object ID first (Set-CsCallQueue's …ActionTarget takes a GUID or a
 * 'tel:' number, never a bare UPN), so the caller collects them up front
 * the same way it already does for agent UPNs and
 * collectAutoAttendantUserUpns does for Auto Attendant 'user'-kind targets,
 * before calling resolveLiveIdentityState. Only 'Forward' is collected -
 * SharedVoicemail's target is an M365 group GUID, a different identity
 * space entirely, and the other actions don't use target at all.
 */
export function collectCallQueueTargetUpns(
  rows: Pick<BuildCallQueueRow, 'overflow' | 'timeout' | 'no_agent_action' | 'authorized_users' | 'hide_authorized_users'>[],
): string[] {
  const out: string[] = [];
  const add = (s: CallQueueActionSettings | null | undefined) => {
    if ((s?.action === 'Forward' || s?.action === 'Voicemail') && s.target) out.push(s.target);
  };
  for (const row of rows) {
    add(row.overflow);
    add(row.timeout);
    add(row.no_agent_action);
    // authorised users resolve the same way (UPN -> Entra object id)
    out.push(...(row.authorized_users ?? []), ...(row.hide_authorized_users ?? []));
  }
  return out;
}

/**
 * Set-CsCallQueue's …ActionTarget for one Overflow/Timeout/NoAgent action,
 * per Microsoft Learn: Forward = a person/voice-app GUID or a 'tel:' number;
 * Voicemail ("Voicemail (personal)") = the person whose mailbox receives it;
 * SharedVoicemail = an M365 group/DL GUID. Every other action takes no
 * target, so none is sent even if a stale one is still stored. Undefined =
 * no usable target (callQueueRowWarnings explains which).
 */
function resolveCallQueueActionTarget(settings: CallQueueActionSettings | null | undefined, userObjectIds: Map<string, string>): string | undefined {
  const target = settings?.target?.trim();
  if (!target) return undefined;
  switch (settings?.action) {
    case 'Forward':
      return userObjectIds.get(target.toLowerCase()) ?? normalizePstnTarget(target);
    case 'Voicemail':
      return userObjectIds.get(target.toLowerCase()) ?? (GUID_RE.test(target) ? target : undefined);
    case 'SharedVoicemail':
      return GUID_RE.test(target) ? target : undefined;
    default:
      return undefined;
  }
}

/** Teams rounds -TimeoutThreshold to the nearest 15 seconds (Microsoft Learn: 47 -> 45); sending the rounded value keeps the live diff from seeing 47 vs 45 as a change forever. */
function roundTimeoutThreshold(t: number | undefined): number | undefined {
  return t == null ? undefined : Math.min(2700, Math.max(0, Math.round(t / 15) * 15));
}

function sameTarget(a: string | undefined, b: string | undefined): boolean {
  return (a ?? '').toLowerCase() === (b ?? '').toLowerCase();
}

/**
 * Flags agent UPNs / linked resource accounts that don't resolve to a live
 * Entra object id - planCallQueueRow silently skips these (a typo'd UPN or a
 * resource account not yet licensed shouldn't block the rest of the queue's
 * config from deploying), so this is the only place that gap is visible.
 * Also flags a queue with no language_id - planCallQueueRow sends LanguageId
 * only when the design has one, never a guess. With a SharedVoicemail action
 * or a spoken message Teams then rejects the cmdlet (see needsLanguage
 * below), so that case says it will fail; otherwise the queue is made with
 * no language, which is flagged too.
 */
/**
 * Whether New-CsCallQueue/Set-CsCallQueue need -LanguageId. Teams rejects a text-to-speech prompt without one ("Language ID must be present
 * for text to speech prompt", seen on 6 Nov 2026 on a disconnect prompt), as well as a SharedVoicemail action (Microsoft Learn).
 */
function callQueueNeedsLanguage(row: Pick<BuildCallQueueRow, 'overflow' | 'timeout' | 'no_agent_action'>): boolean {
  return ([row.overflow, row.timeout, row.no_agent_action] as (CallQueueActionSettings | null | undefined)[]).some(
    (a) => a?.action === 'SharedVoicemail' || (!!a?.redirectPrompt?.trim() && !!callQueuePromptStem('Overflow', a.action)),
  );
}

export function callQueueRowWarnings(
  row: Pick<BuildCallQueueRow, 'agents' | 'distribution_lists' | 'resource_accounts' | 'overflow' | 'timeout' | 'no_agent_action' | 'language_id' | 'authorized_users' | 'hide_authorized_users'>,
  agentObjectIds: Map<string, string>,
  raObjectIds: Map<string, string>,
  /**
   * The customer's known group ids (tenant_groups.object_id, lower-case), when Discovery has a group list (Microsoft Graph connected).
   * Undefined = no group list to check against, so groups aren't questioned.
   */
  knownGroupIds?: Set<string>,
): string[] {
  const warnings: string[] = [];
  // Only people: group agents are object ids, sent as they are.
  const unresolvedAgents = row.agents.filter((upn) => !agentObjectIds.has(upn.toLowerCase()));
  if (unresolvedAgents.length) {
    warnings.push(
      `${unresolvedAgents.length} agent UPN(s) not found in the tenant's synced users, so they'll be skipped: ${unresolvedAgents.join(', ')}`,
    );
  }
  const groups = designedGroupIds(row.distribution_lists) ?? [];
  const notIds = groups.filter((g) => !GUID_RE.test(g));
  if (notIds.length) warnings.push(`${notIds.length} agent group(s) are not group object ids, so Teams will refuse them: ${notIds.join(', ')}. Choose each group from the list.`);
  if (knownGroupIds) {
    const unknown = groups.filter((g) => GUID_RE.test(g) && !knownGroupIds.has(g.toLowerCase()));
    if (unknown.length) warnings.push(`${unknown.length} agent group(s) are not in the customer's group list from Discovery (removed, or newer than the last sync): ${unknown.join(', ')}. Teams will refuse a group that does not exist.`);
  }
  const unresolvedRas = row.resource_accounts.filter((id) => !raObjectIds.has(id));
  if (unresolvedRas.length) {
    warnings.push(
      `${unresolvedRas.length} linked resource account(s) have no live Application Instance yet (New-CsOnlineApplicationInstance not run), so this queue won't get a phone number until that's done.`,
    );
  }
  const needsLanguage = callQueueNeedsLanguage(row);
  if (needsLanguage && !row.language_id) {
    warnings.push('A SharedVoicemail action or a spoken message is configured but no language is set, so this queue will fail to deploy until one is chosen.');
  } else if (!row.language_id) {
    warnings.push('No language is set, so this queue is made in Teams without one - choose its language.');
  }
  // Each action's target rules - see resolveCallQueueActionTarget.
  const checkTarget = (settings: CallQueueActionSettings | null | undefined, where: string) => {
    const target = settings?.target?.trim();
    switch (settings?.action) {
      case 'Forward':
        if (!target) warnings.push(`${where} forwards calls but has no destination set, so it won't deploy correctly.`);
        else if (!/^tel:/i.test(target) && !GUID_RE.test(target) && !/^\+?[\d\s()-]+$/.test(target) && !agentObjectIds.has(target.toLowerCase())) {
          warnings.push(`${where} forwards to "${target}", which doesn't resolve to a live Entra identity yet, so it won't deploy correctly.`);
        } else if (!GUID_RE.test(target) && !agentObjectIds.has(target.toLowerCase())) {
          const problem = externalNumberProblem(target);
          if (problem) warnings.push(`${where} forwards to an outside number, but ${problem}, or Teams may not reach it.`);
        }
        break;
      case 'Voicemail':
        if (!target) warnings.push(`${where} sends calls to personal voicemail but no person is set - choose whose voicemail receives them.`);
        else if (!GUID_RE.test(target) && !agentObjectIds.has(target.toLowerCase())) {
          warnings.push(`${where} sends calls to "${target}"'s voicemail, which doesn't resolve to a live Entra identity yet, so it won't deploy correctly.`);
        }
        break;
      case 'SharedVoicemail':
        if (!target || !GUID_RE.test(target)) {
          const toMake = settings.groupName?.trim();
          warnings.push(`${where} sends calls to shared voicemail but no Microsoft 365 group is selected, so it won't deploy correctly.${toMake ? ` Make the group "${toMake}" in Microsoft 365, then choose it.` : ''}`);
        }
        break;
    }
  };
  checkTarget(row.overflow, 'Overflow');
  checkTarget(row.timeout, 'Timeout');
  checkTarget(row.no_agent_action, 'No-agent');
  warnings.push(...accessWarnings(row.authorized_users, row.hide_authorized_users, agentObjectIds));
  return warnings;
}

/**
 * Turn a build_call_queues row into the ordered list of cmdlets: create/
 * update the queue itself (New-CsCallQueue / Set-CsCallQueue), then
 * associate any linked resource accounts so the queue actually has a phone
 * number (New-CsOnlineApplicationInstanceAssociation). Only the Call Queue
 * subset of Set-CsCallQueue's full parameter surface is implemented here -
 * see the Phase B plan for the full list of what's deliberately left out
 * (ConferenceMode, compliance recording, Teams channels, etc). Group agents
 * (-DistributionLists) are sent when the design manages them.
 */
/**
 * Links the resource accounts to a call queue or auto attendant created earlier in the same run. New-CsOnlineApplicationInstanceAssociation
 * needs the new object's id (Microsoft Learn: -ConfigurationId, the identity of the configuration), which only exists once
 * New-CsCallQueue/New-CsAutoAttendant has run, so it is read back by its exact name first. Without this the number reached nothing until
 * a second deployment after a Discovery sync. If the create fails, the worker leaves this out; if the read finds nothing, it fails on its
 * own and the next deployment, which then sees the object live, links it.
 */
function linkNewVoiceApp(
  configurationType: 'CallQueue' | 'AutoAttendant',
  getCmdlet: 'Get-CsCallQueue' | 'Get-CsAutoAttendant',
  objectType: 'call_queue' | 'auto_attendant',
  row: { id: string; name: string },
  instanceIds: string[],
): CmdletInvocation {
  return {
    cmdlet: 'New-CsOnlineApplicationInstanceAssociation',
    parameters: { Identities: instanceIds, ConfigurationId: { $var: 'created', prop: 'Identity' }, ConfigurationType: configurationType },
    preamble: [{ assignTo: 'created', cmdlet: getCmdlet, parameters: { NameFilter: row.name }, exactName: row.name }],
    objectType,
    objectId: row.id,
  };
}

export function planCallQueueRow(
  row: BuildCallQueueRow,
  agentObjectIds: Map<string, string>,
  raObjectIds: Map<string, string>,
  live?: CallQueueLiveState,
  /** voice_audio_files.id -> Teams audio file id, for redirect audio prompts already imported (callQueueActionExtras). */
  audio: Map<string, string> = new Map(),
): CmdletInvocation[] {
  const calls: CmdletInvocation[] = [];
  const users = row.agents
    .map((upn) => agentObjectIds.get(upn.toLowerCase()))
    .filter((id): id is string => !!id);
  // Group agents are object ids already (only well-formed ones are sent - callQueueRowWarnings names the rest). A managed empty list
  // removes the live queue's groups (an explicit @(), as an empty array is otherwise left out); a design that doesn't manage groups
  // leaves Teams' alone.
  const designedGroups = designedGroupIds(row.distribution_lists);
  const groups = designedGroups?.filter((g) => GUID_RE.test(g)) ?? null;
  const liveGroups = live?.distributionListIds ?? [];
  const distributionLists = groups == null ? undefined : groups.length ? groups : liveGroups.length ? PS_EMPTY_ARRAY : undefined;

  // A Forward/Voicemail target picked via the Design & Build editor's
  // UpnAutocomplete is stored as the person's plain UPN, not their Entra
  // Object ID - resolved the same way -Users is (see
  // resolveCallQueueActionTarget for every action's rules).
  const overflowTarget = resolveCallQueueActionTarget(row.overflow, agentObjectIds);
  const timeoutTarget = resolveCallQueueActionTarget(row.timeout, agentObjectIds);
  const noAgentTarget = resolveCallQueueActionTarget(row.no_agent_action, agentObjectIds);
  const timeoutThreshold = roundTimeoutThreshold(row.timeout?.threshold);

  const parameters: Record<string, unknown> = {
    Name: row.name,
    RoutingMethod: row.routing_method,
    AgentAlertTime: row.agent_alert_time,
    PresenceBasedRouting: row.presence_based_routing,
    Users: users,
    ...(distributionLists !== undefined ? { DistributionLists: distributionLists } : {}),
    // Sent whenever the design has one: a queue made without it has no language in Teams, so a prompt or shared voicemail added later
    // fails, and the queue's own announcements use the tenant default.
    ...(row.language_id ? { LanguageId: row.language_id } : {}),
    ...(row.overflow?.action ? { OverflowAction: row.overflow.action } : {}),
    ...(row.overflow?.threshold != null ? { OverflowThreshold: row.overflow.threshold } : {}),
    ...(overflowTarget ? { OverflowActionTarget: overflowTarget } : {}),
    ...(row.timeout?.action ? { TimeoutAction: row.timeout.action } : {}),
    ...(timeoutThreshold != null ? { TimeoutThreshold: timeoutThreshold } : {}),
    ...(timeoutTarget ? { TimeoutActionTarget: timeoutTarget } : {}),
    ...(row.no_agent_action?.action ? { NoAgentAction: row.no_agent_action.action } : {}),
    ...(noAgentTarget ? { NoAgentActionTarget: noAgentTarget } : {}),
    ...(row.no_agent_apply_to ? { NoAgentApplyTo: row.no_agent_apply_to } : {}),
    ...callQueueActionExtras('Overflow', row.overflow, audio),
    ...callQueueActionExtras('Timeout', row.timeout, audio),
    ...callQueueActionExtras('NoAgent', row.no_agent_action, audio),
    ...(row.authorized_users != null ? { AuthorizedUsers: resolveUpnIds(row.authorized_users, agentObjectIds).length ? resolveUpnIds(row.authorized_users, agentObjectIds) : PS_EMPTY_ARRAY } : {}),
    ...(row.hide_authorized_users != null ? { HideAuthorizedUsers: resolveUpnIds(row.hide_authorized_users, agentObjectIds).length ? resolveUpnIds(row.hide_authorized_users, agentObjectIds) : PS_EMPTY_ARRAY } : {}),
    ...(row.voicemail_triage_template_id ? { SharedVoicemailTriageSettingsTemplateId: row.voicemail_triage_template_id } : {}),
  };
  // A design that leaves an extra unset keeps whatever Teams has: only a set one is compared.
  const extrasDifferences = (label: string, want: CallQueueActionSettings | null | undefined, have: { priority?: number; redirectPrompt?: string; redirectAudioId?: string } | undefined): SettingDifference[] => {
    const w = callQueueActionExtras('Overflow', want, audio);
    const tts = w.OverflowRedirectPersonTextToSpeechPrompt ?? w.OverflowRedirectVoicemailTextToSpeechPrompt ?? w.OverflowDisconnectTextToSpeechPrompt;
    const file = (w.OverflowRedirectPersonAudioFilePrompt ?? w.OverflowRedirectVoicemailAudioFilePrompt ?? w.OverflowDisconnectAudioFilePrompt) as string | undefined;
    const out: SettingDifference[] = [];
    if (w.OverflowActionCallPriority !== undefined && w.OverflowActionCallPriority !== have?.priority) out.push({ setting: `${label}: call priority`, design: shown(w.OverflowActionCallPriority as number), teams: shown(have?.priority) });
    if (tts !== undefined && tts !== have?.redirectPrompt) out.push({ setting: `${label}: spoken message`, design: shown(tts as string), teams: shown(have?.redirectPrompt) });
    // a placeholder (not imported yet) never matches, so the import and Set happen
    if (file !== undefined && file.toLowerCase() !== (have?.redirectAudioId ?? '').toLowerCase()) out.push({ setting: `${label}: audio message`, design: shown(want?.redirectAudio?.filename), teams: shown(have?.redirectAudioId) });
    return out;
  };

  if (!live) {
    // Every Microsoft Learn New-CsCallQueue example sets music on hold
    // explicitly (-UseDefaultMusicOnHold or -MusicOnHoldAudioFileId); no
    // custom hold music is modeled here, so use Teams' default.
    calls.push({ cmdlet: 'New-CsCallQueue', parameters: { ...parameters, UseDefaultMusicOnHold: true }, objectType: 'call_queue', objectId: row.id });
  } else {
    const sortedUsers = users.map((u) => u.toLowerCase()).sort();
    const sortedLive = (live.agentObjectIds ?? []).map((u) => u.toLowerCase()).sort();
    const upnOf = new Map([...agentObjectIds].map(([upn, id]) => [id.toLowerCase(), upn]));
    const named = (ids: string[] | undefined) => shownList((ids ?? []).map((id) => upnOf.get(id.toLowerCase()) ?? id));
    const differences: SettingDifference[] = [];
    const differs = (isDifferent: boolean, setting: string, design: string | number | boolean | null | undefined, teams: string | number | boolean | null | undefined) => {
      if (isDifferent) differences.push({ setting, design: shown(design), teams: shown(teams) });
    };
    differs(live.routingMethod !== row.routing_method, 'Routing method', row.routing_method, live.routingMethod);
    differs(live.agentAlertTime !== row.agent_alert_time, 'Agent alert time', row.agent_alert_time, live.agentAlertTime);
    differs(live.presenceBasedRouting !== row.presence_based_routing, 'Presence-based routing', row.presence_based_routing, live.presenceBasedRouting);
    differs((live.overflowAction ?? undefined) !== (row.overflow?.action ?? undefined), 'Overflow: action', row.overflow?.action, live.overflowAction);
    differs((live.overflowThreshold ?? undefined) !== (row.overflow?.threshold ?? undefined), 'Overflow: threshold', row.overflow?.threshold, live.overflowThreshold);
    differs(!sameTarget(live.overflowActionTarget, overflowTarget), 'Overflow: target', overflowTarget, live.overflowActionTarget);
    differs((live.timeoutAction ?? undefined) !== (row.timeout?.action ?? undefined), 'Timeout: action', row.timeout?.action, live.timeoutAction);
    differs((live.timeoutThreshold ?? undefined) !== timeoutThreshold, 'Timeout: threshold', timeoutThreshold, live.timeoutThreshold);
    differs(!sameTarget(live.timeoutActionTarget, timeoutTarget), 'Timeout: target', timeoutTarget, live.timeoutActionTarget);
    differs((live.noAgentAction ?? undefined) !== (row.no_agent_action?.action ?? undefined), 'No agents: action', row.no_agent_action?.action, live.noAgentAction);
    differs(!sameTarget(live.noAgentActionTarget, noAgentTarget), 'No agents: target', noAgentTarget, live.noAgentActionTarget);
    differs((live.noAgentApplyTo ?? undefined) !== (row.no_agent_apply_to ?? undefined), 'No agents: applies to', row.no_agent_apply_to, live.noAgentApplyTo);
    differences.push(...extrasDifferences('Overflow', row.overflow, live.overflowExtras), ...extrasDifferences('Timeout', row.timeout, live.timeoutExtras), ...extrasDifferences('No agents', row.no_agent_action, live.noAgentExtras));
    if (row.authorized_users != null && !sameIds(resolveUpnIds(row.authorized_users, agentObjectIds), live.authorizedUsers)) differences.push({ setting: 'Authorised users', design: shownList(row.authorized_users), teams: named(live.authorizedUsers) });
    if (row.hide_authorized_users != null && !sameIds(resolveUpnIds(row.hide_authorized_users, agentObjectIds), live.hideAuthorizedUsers)) differences.push({ setting: 'Hidden authorised users', design: shownList(row.hide_authorized_users), teams: named(live.hideAuthorizedUsers) });
    differs(!!row.voicemail_triage_template_id && row.voicemail_triage_template_id.toLowerCase() !== (live.voicemailTriageTemplateId ?? '').toLowerCase(), 'Voicemail triage template', row.voicemail_triage_template_id, live.voicemailTriageTemplateId);
    differs(!!row.language_id && row.language_id.toLowerCase() !== (live.languageId ?? '').toLowerCase(), 'Language', row.language_id, live.languageId);
    if (JSON.stringify(sortedUsers) !== JSON.stringify(sortedLive)) differences.push({ setting: 'Agents', design: named(users), teams: named(live.agentObjectIds) });
    if (groups != null && !sameIds(groups, liveGroups)) differences.push({ setting: 'Agent groups', design: shownList(groups), teams: shownList(liveGroups) });
    if (differences.length) {
      calls.push({
        cmdlet: 'Set-CsCallQueue',
        parameters: { Identity: live.identity, ...parameters },
        objectType: 'call_queue',
        objectId: row.id,
        differences,
      });
    }
  }

  // The queue needs a live Identity before it can be associated with a
  // resource account, so this only ever plans once New-CsCallQueue has
  // already run on a prior pass (mirrors the two-phase resource-account
  // pattern above). Diffed against live.applicationInstanceIds - same
  // pattern as planAutoAttendantRow's equivalent step - so it only emits
  // instance ids not already associated live, instead of re-emitting every
  // pass regardless.
  const linkedInstanceIds = row.resource_accounts.map((id) => raObjectIds.get(id)).filter((id): id is string => !!id);
  // Every still-linked resource account resolving is what makes the removal
  // diff below trustworthy - see the comment there.
  const allLinkedResolved = linkedInstanceIds.length === row.resource_accounts.length;
  const alreadyAssociated = new Set((live?.applicationInstanceIds ?? []).map((id) => id.toLowerCase()));
  const unassociatedInstanceIds = linkedInstanceIds.filter((id) => !alreadyAssociated.has(id.toLowerCase()));
  if (live?.identity && unassociatedInstanceIds.length > 0) {
    calls.push({
      cmdlet: 'New-CsOnlineApplicationInstanceAssociation',
      parameters: { Identities: unassociatedInstanceIds, ConfigurationId: live.identity, ConfigurationType: 'CallQueue' },
      objectType: 'call_queue',
      objectId: row.id,
      differences: [{ setting: 'Linked resource accounts', design: shownList(linkedInstanceIds), teams: shownList(live.applicationInstanceIds ?? []) }],
    });
  } else if (!live && linkedInstanceIds.length > 0 && calls.some((c) => c.cmdlet === 'New-CsCallQueue')) {
    calls.push(linkNewVoiceApp('CallQueue', 'Get-CsCallQueue', 'call_queue', row, linkedInstanceIds));
  }
  // A resource account unlinked in Design & Build keeps its live
  // association forever otherwise (confirmed bug: the diff above only ever
  // adds). Only emitted when every still-linked resource account resolved
  // this pass - if one didn't (not yet licensed, sync lag), skip removal
  // entirely rather than risk tearing down a still-wanted association based
  // on incomplete data; callQueueRowWarnings' existing unresolved-RA warning
  // already explains why nothing happened.
  if (allLinkedResolved) {
    const linkedInstanceIdSet = new Set(linkedInstanceIds.map((id) => id.toLowerCase()));
    const removedInstanceIds = (live?.applicationInstanceIds ?? []).filter((id) => !linkedInstanceIdSet.has(id.toLowerCase()));
    if (removedInstanceIds.length > 0) {
      calls.push({
        cmdlet: 'Remove-CsOnlineApplicationInstanceAssociation',
        parameters: { Identities: removedInstanceIds },
        objectType: 'call_queue',
        objectId: row.id,
        differences: [{ setting: 'Linked resource accounts', design: shownList(linkedInstanceIds), teams: shownList(live?.applicationInstanceIds ?? []) }],
      });
    }
  }

  return calls;
}

/* ========================================================================
 * Auto Attendants - structured call-flow config, mirroring
 * BuildAutoAttendantsTable's columns (packages/db/src/schema.ts). Reverse-
 * engineered against OVP012's real live Auto Attendants and Microsoft
 * Learn's New-CsAutoAttendant construction chain this session - see the
 * "reverse-engineer OVP012" plan. planAutoAttendantRow itself (the actual
 * cmdlet-chain builder) needs the `preamble` extension to CmdletInvocation
 * below and is implemented separately; these are the data shapes it will
 * consume, and what BuildAutoAttendantsTable/buildAutoAttendantWritable
 * already store today.
 * ======================================================================== */

/**
 * A transfer target - New-CsAutoAttendantCallableEntity's -Type, plus the
 * app-only 'auto_attendant'/'call_queue' kinds for same-site menu targets
 * (resolved to the target's live Identity at deploy time, the same way
 * planCallQueueRow resolves agent UPNs - see raObjectIds-style resolution).
 * Mirrors dto.ts's autoAttendantCallableEntitySchema.
 */
export interface AutoAttendantCallableEntity {
  kind: (typeof AA_CALLABLE_ENTITY_KINDS)[number];
  /** build_auto_attendants.id or build_call_queues.id - same-site, app-enforced like policy_ids. Only for kind 'auto_attendant'|'call_queue'. */
  buildId?: string;
  /**
   * The Teams id of an auto attendant / call queue that exists in the tenant but is not part of this site's design (so there is no
   * build row to point at). Kept as read from Teams so importing it loses nothing and deploying sends the same target. Only for
   * kind 'auto_attendant'|'call_queue'; ignored when `buildId` is set.
   */
  liveId?: string;
  /** UPN - only for kind 'user'. */
  upn?: string;
  /** tel: number or raw digits - only for kind 'external'. */
  number?: string;
  /** M365 group Object ID - only for kind 'shared_voicemail'. */
  groupId?: string;
  /** kind 'shared_voicemail' only: the name of a Microsoft 365 group still to be made, kept until a real group is chosen. Never sent to Teams. */
  groupName?: string;
}

/** New-CsAutoAttendantPrompt - a greeting or menu prompt. Mirrors dto.ts's autoAttendantPromptSchema. */
export interface AutoAttendantPrompt {
  type: (typeof GREETING_TYPES)[number];
  text?: string;
  /** files.id (an uploaded audio prompt) - only for type 'AudioFile'. */
  fileId?: string;
}

/** New-CsAutoAttendantMenuOption. Mirrors dto.ts's autoAttendantMenuOptionSchema. */
export interface AutoAttendantMenuOption {
  dtmf: (typeof AA_DTMF_RESPONSES)[number];
  action: (typeof AA_MENU_OPTION_ACTIONS)[number];
  target?: AutoAttendantCallableEntity;
  /** -Prompt - only for action 'Announcement' (played, then the caller returns to the menu). */
  prompt?: AutoAttendantPrompt;
  /**
   * -VoiceResponses: what a caller can say instead of pressing the key, when the attendant has voice inputs on. Learn: one per option, and
   * it can be several words. Left out means never set here, so a command already in Teams is kept; an empty string means remove it.
   */
  voiceResponse?: string;
}

/** New-CsAutoAttendantMenu. Mirrors dto.ts's autoAttendantMenuSchema. */
export interface AutoAttendantMenu {
  enableDialByName?: boolean;
  directorySearchMethod?: (typeof AA_DIRECTORY_SEARCH_METHODS)[number];
  options: AutoAttendantMenuOption[];
  /** -Prompts - the menu's own spoken prompt (e.g. "For Sales press 1, for Support press 2"), distinct from the CallFlow's Greetings (the initial "Thank you for calling..."). Confirmed against Microsoft Learn's own New-CsAutoAttendantMenu examples. */
  prompts?: AutoAttendantPrompt[];
}

/** New-CsAutoAttendantCallFlow. Mirrors dto.ts's autoAttendantCallFlowSchema. */
export interface AutoAttendantCallFlow {
  greetings: AutoAttendantPrompt[];
  menu: AutoAttendantMenu;
}

/** New-CsOnlineTimeRange. */
export interface AutoAttendantTimeRange {
  /** "HH:mm" */
  start: string;
  end: string;
}

/** New-CsOnlineSchedule. Mirrors dto.ts's autoAttendantScheduleSchema. */
export interface AutoAttendantSchedule {
  type: (typeof AA_SCHEDULE_TYPES)[number];
  weekly?: {
    monday: AutoAttendantTimeRange[];
    tuesday: AutoAttendantTimeRange[];
    wednesday: AutoAttendantTimeRange[];
    thursday: AutoAttendantTimeRange[];
    friday: AutoAttendantTimeRange[];
    saturday: AutoAttendantTimeRange[];
    sunday: AutoAttendantTimeRange[];
    /** New-CsOnlineSchedule -Complement - the hours above are business hours; this schedule fires outside them. */
    complement?: boolean;
  };
  fixed?: {
    /** ISO date strings, e.g. a holiday date range. */
    ranges: { start: string; end: string }[];
  };
}

/** One New-CsAutoAttendantCallHandlingAssociation of Type Holiday, paired with its own schedule. Mirrors dto.ts's autoAttendantHolidayCallFlowSchema. */
export interface AutoAttendantHolidayCallFlow {
  name: string;
  callFlow: AutoAttendantCallFlow;
  schedule: AutoAttendantSchedule;
}

export interface BuildAutoAttendantRow {
  id: string;
  name: string;
  language_id: string | null;
  time_zone_id: string | null;
  voice_id: string | null;
  voice_response_enabled: boolean;
  operator: AutoAttendantCallableEntity | null;
  default_call_flow: AutoAttendantCallFlow | null;
  after_hours_call_flow: AutoAttendantCallFlow | null;
  holiday_call_flows: AutoAttendantHolidayCallFlow[];
  schedule: AutoAttendantSchedule | null;
  /** build_resource_accounts.id array - resolved to Application Instance GUIDs via raObjectIds, same as BuildCallQueueRow's own field. */
  resource_accounts: string[];
  /** -AuthorizedUsers / -HideAuthorizedUsers as UPNs, and -UserNameExtension (voice-app-access.ts). null = not managed, Teams keeps its own. */
  authorized_users?: string[] | null;
  hide_authorized_users?: string[] | null;
  user_name_extension?: UserNameExtension | null;
}

/**
 * What Discovery's live-tenant snapshot (tenant_objects, object_type
 * 'auto_attendant') knows about an AA, matched by Name - same rationale as
 * CallQueueLiveState. `identity` is needed both to target Set-CsAutoAttendant
 * and to resolve this AA as a menu-option target from another AA (see
 * AutoAttendantCrossRef). `structured`, when the caller resolved it (the
 * deployment preview/execute path does; AutoAttendantCrossRef's own
 * identity-only resolution pass doesn't need to), is the same live object
 * converted to build_auto_attendants' own shape via
 * aa-live-parse.ts's liveAutoAttendantToStructured - what planAutoAttendantRow
 * diffs the saved row against to decide whether anything actually changed.
 */
export interface AutoAttendantLiveState {
  identity: string;
  languageId?: string;
  timeZoneId?: string;
  voiceId?: string;
  enableVoiceResponse?: boolean;
  structured?: LiveAutoAttendantStructured;
  /** Get-CsAutoAttendant's own ApplicationInstances array (the resource accounts already associated with it) - lets the resource-account association step diff instead of always re-sending. */
  applicationInstanceIds?: string[];
}

/**
 * Live Identity GUIDs for every same-site Auto Attendant/Call Queue, keyed
 * `${kind}:${buildId}` - resolves a menu option or -Operator that targets
 * another AA/CQ on the same site (AutoAttendantCallableEntity.buildId) to
 * the live GUID New-CsAutoAttendantCallableEntity -Type ApplicationEndpoint
 * -Identity needs. Built by the caller (mirrors raObjectIds/agentObjectIds
 * in planCallQueueRow) from every build_auto_attendants/build_call_queues
 * row on the site, not just the one(s) being planned - a target can point at
 * a sibling row outside the current plan/preview scope.
 */
export type AutoAttendantCrossRef = Map<string, string>;

/**
 * The same keys as AutoAttendantCrossRef -> the name of every same-site Auto Attendant/Call Queue, live or not. A transfer to one that isn't
 * in Teams yet is planned as a lookup by this name, so the commands show where the call goes (see buildCallableEntity).
 */
export type AutoAttendantTargetNames = Map<string, string>;

function crossRefKey(kind: 'auto_attendant' | 'call_queue', buildId: string): string {
  return `${kind}:${buildId}`;
}

/**
 * Flags anything planAutoAttendantRow silently drops rather than guesses -
 * an unresolved menu-option/operator target, no default call flow at all
 * (nothing to deploy without one, so the row plans no calls), or a linked
 * resource account with no live Application Instance yet - same check,
 * same wording, as callQueueRowWarnings' own unresolved-RA warning (an AA
 * can have several resource accounts or none, exactly like a Call Queue).
 */
function collectUserUpnsFromCallFlow(cf: AutoAttendantCallFlow | null | undefined, out: string[]) {
  for (const opt of cf?.menu.options ?? []) {
    if (opt.action === 'TransferCallToTarget' && opt.target?.kind === 'user' && opt.target.upn) out.push(opt.target.upn);
  }
}
/**
 * Every UPN a 'user'-kind callable entity (an AA's -Operator, or a menu
 * option's TransferCallToTarget) references across a batch of rows -
 * planAutoAttendantRow/autoAttendantRowWarnings need each one resolved to
 * its live Entra Object ID first (see buildCallableEntity's 'user' case),
 * so the caller collects them up front the same way it already does for
 * Call Queue agent UPNs before calling resolveLiveIdentityState.
 */
export function collectAutoAttendantUserUpns(
  rows: Pick<BuildAutoAttendantRow, 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows' | 'authorized_users' | 'hide_authorized_users'>[],
): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (row.operator?.kind === 'user' && row.operator.upn) out.push(row.operator.upn);
    out.push(...(row.authorized_users ?? []), ...(row.hide_authorized_users ?? []));
    collectUserUpnsFromCallFlow(row.default_call_flow, out);
    collectUserUpnsFromCallFlow(row.after_hours_call_flow, out);
    for (const h of row.holiday_call_flows) collectUserUpnsFromCallFlow(h.callFlow, out);
  }
  return out;
}

/** One AA/CQ transfer target - see collectAutoAttendantVoiceAppRefs. */
export interface AutoAttendantVoiceAppRef {
  kind: 'auto_attendant' | 'call_queue';
  buildId: string;
}

function collectVoiceAppRefsFromCallFlow(cf: AutoAttendantCallFlow | null | undefined, out: AutoAttendantVoiceAppRef[]) {
  for (const opt of cf?.menu.options ?? []) {
    const target = opt.target;
    if (opt.action === 'TransferCallToTarget' && target && (target.kind === 'auto_attendant' || target.kind === 'call_queue') && target.buildId) {
      out.push({ kind: target.kind, buildId: target.buildId });
    }
  }
}

/**
 * Every same-site Auto Attendant/Call Queue a row's -Operator or menu
 * options transfer to (AutoAttendantCallableEntity.buildId) - used by
 * orderAutoAttendantRowsByDependency to sequence a deployment run so a
 * target deploys before the row that references it, the same way
 * collectAutoAttendantUserUpns collects 'user'-kind targets for identity
 * resolution.
 */
export function collectAutoAttendantVoiceAppRefs(
  row: Pick<BuildAutoAttendantRow, 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows'>,
): AutoAttendantVoiceAppRef[] {
  const out: AutoAttendantVoiceAppRef[] = [];
  if (row.operator && (row.operator.kind === 'auto_attendant' || row.operator.kind === 'call_queue') && row.operator.buildId) {
    out.push({ kind: row.operator.kind, buildId: row.operator.buildId });
  }
  collectVoiceAppRefsFromCallFlow(row.default_call_flow, out);
  collectVoiceAppRefsFromCallFlow(row.after_hours_call_flow, out);
  for (const h of row.holiday_call_flows) collectVoiceAppRefsFromCallFlow(h.callFlow, out);
  return out;
}

/**
 * Orders a batch of Auto Attendant rows being deployed together so a row
 * that transfers to another Auto Attendant IN THE SAME BATCH deploys after
 * its target - otherwise the target's live Identity may not exist yet when
 * this row is planned, and the transfer silently stays unresolved for the
 * rest of the run (flagged by autoAttendantRowWarnings, not fixed until a
 * later Discovery sync + a second deployment run). A Call Queue target isn't
 * ordered here - planCallQueueRow never references another build row, so
 * call_queues has nothing to topologically sort; the worker's block-level
 * order (call_queues before auto_attendants) already covers CQ-before-AA.
 * Stable for any row with no same-batch AA dependency (keeps the original
 * order); a same-batch cycle (A targets B, B targets A) can't be fully
 * ordered either way and is left as encountered, same as before this sort
 * existed.
 */
export function orderAutoAttendantRowsByDependency(rows: BuildAutoAttendantRow[]): BuildAutoAttendantRow[] {
  const dependsOn = new Map<string, Set<string>>();
  const idSet = new Set(rows.map((r) => r.id));
  for (const row of rows) {
    const deps = new Set<string>();
    for (const ref of collectAutoAttendantVoiceAppRefs(row)) {
      if (ref.kind === 'auto_attendant' && ref.buildId !== row.id && idSet.has(ref.buildId)) deps.add(ref.buildId);
    }
    dependsOn.set(row.id, deps);
  }
  const idToRow = new Map(rows.map((r) => [r.id, r]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: BuildAutoAttendantRow[] = [];
  const visit = (id: string) => {
    if (visited.has(id) || visiting.has(id)) return; // already placed, or a cycle - leave the rest to unwind as-is
    visiting.add(id);
    for (const dep of dependsOn.get(id) ?? []) visit(dep);
    visiting.delete(id);
    visited.add(id);
    const row = idToRow.get(id);
    if (row) ordered.push(row);
  };
  for (const row of rows) visit(row.id);
  return ordered;
}

/**
 * Given the Call Queue/Auto Attendant rows selected for a deployment run and
 * this site's build_users rows, returns the build_users row ids that must
 * also be included so a referenced agent/-Operator/menu-option target's own
 * Enterprise Voice/number/policy config deploys before the queue/attendant
 * that relies on it, instead of the operator having to notice and select it
 * separately. Matching is by UPN, case-insensitive.
 */
export function collectDependencyUserRowIds(
  selectedCallQueues: Pick<BuildCallQueueRow, 'agents'>[],
  selectedAutoAttendants: Pick<BuildAutoAttendantRow, 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows'>[],
  siteUsers: { id: string; upn: string }[],
): string[] {
  const upns = new Set<string>();
  for (const cq of selectedCallQueues) for (const upn of cq.agents ?? []) upns.add(upn.toLowerCase());
  for (const upn of collectAutoAttendantUserUpns(selectedAutoAttendants)) upns.add(upn.toLowerCase());
  if (upns.size === 0) return [];
  return siteUsers.filter((u) => upns.has(u.upn.toLowerCase())).map((u) => u.id);
}

export function autoAttendantRowWarnings(
  row: BuildAutoAttendantRow,
  crossRef: AutoAttendantCrossRef,
  raObjectIds: Map<string, string>,
  userObjectIds: Map<string, string>,
  targetNames: AutoAttendantTargetNames = new Map(),
  live?: AutoAttendantLiveState,
): string[] {
  const warnings: string[] = [];
  const unresolvedRas = row.resource_accounts.filter((id) => !raObjectIds.has(id));
  if (unresolvedRas.length) {
    warnings.push(
      `${unresolvedRas.length} linked resource account(s) have no live Application Instance yet (New-CsOnlineApplicationInstance not run), so this Auto Attendant won't get a phone number until that's done.`,
    );
  }
  if (!row.default_call_flow) {
    warnings.push('No business-hours call flow configured yet, so nothing will deploy for this Auto Attendant.');
    return warnings;
  }
  if (!row.language_id || !row.time_zone_id) {
    warnings.push('Language and time zone must both be set before this Auto Attendant can be created - New-CsAutoAttendant requires both, and this row deploys nothing until they are.');
  }
  const unresolved: string[] = [];
  const check = (entity: AutoAttendantCallableEntity | undefined, where: string) => {
    const problem = entity && callableEntityProblem(entity, crossRef, userObjectIds, targetNames);
    if (problem) unresolved.push(`${where} ${problem}`);
  };
  // An outside number without its '+' deploys, but Teams may not reach it - a warning, not a blocker (callableEntityProblem blocks).
  const checkNumber = (entity: AutoAttendantCallableEntity | undefined, where: string) => {
    const problem = entity?.kind === 'external' ? externalNumberProblem(entity.number) : null;
    if (problem) unresolved.push(`${where} forwards to an outside number, but ${problem}, or Teams may not reach it`);
  };
  check(row.operator ?? undefined, 'Operator');
  checkNumber(row.operator ?? undefined, 'Operator');
  const checkFlow = (cf: AutoAttendantCallFlow | null | undefined, label: string) => {
    for (const opt of cf?.menu.options ?? []) {
      if (opt.action === 'TransferCallToTarget') {
        check(opt.target, `${label} DTMF ${opt.dtmf}`);
        checkNumber(opt.target, `${label} DTMF ${opt.dtmf}`);
      }
      // TransferCallToOperator routes via the AA's own -Operator (Microsoft
      // Learn: "the operator defined for the Auto attendant").
      if (opt.action === 'TransferCallToOperator' && !row.operator) {
        unresolved.push(`${label} DTMF ${opt.dtmf} transfers to the operator, but this Auto Attendant has no operator set`);
      }
      if (opt.action === 'Announcement' && !(opt.prompt?.type === 'Text' && opt.prompt.text)) {
        unresolved.push(`${label} DTMF ${opt.dtmf} is an announcement with no text - it will disconnect the call instead of deploying`);
      }
    }
  };
  checkFlow(row.default_call_flow, 'Business hours');
  checkFlow(row.after_hours_call_flow, 'After hours');
  for (const h of row.holiday_call_flows) checkFlow(h.callFlow, h.name);
  if (unresolved.length) warnings.push(...unresolved);
  const savedFlows = [row.default_call_flow, row.after_hours_call_flow, ...row.holiday_call_flows.map((h) => h.callFlow)];
  if (!row.voice_response_enabled && savedFlows.some((cf) => cf?.menu.options.some((o) => o.voiceResponse?.trim()))) {
    warnings.push('Voice commands are set, but voice response is off for this Auto Attendant, so callers can only press keys until it is switched on.');
  }
  const language = AA_SUPPORTED_LANGUAGES.find((l) => l.code === row.language_id);
  if (row.voice_response_enabled && language && !language.speechInput) {
    warnings.push(`Voice response is on, but Teams has no speech recognition for ${language.label}, so callers can only press keys.`);
  }
  warnings.push(...menuPromptProblems(row, crossRef, userObjectIds, live).map((p) => `${p} A live deployment leaves this Auto Attendant out until it has one.`));
  if (transferBlockers(row, crossRef, userObjectIds, targetNames).length) {
    warnings.push("A live deployment leaves this Auto Attendant out until its transfer targets are ready, rather than disconnect those callers. A queue or attendant in the same run counts as ready.");
  }
  // Same "after hours only deploys with both a flow and a schedule" rule as planAutoAttendantRow.
  if (row.after_hours_call_flow && row.schedule) warnings.push(...scheduleProblems(row.schedule, 'After-hours schedule'));
  for (const h of row.holiday_call_flows) warnings.push(...scheduleProblems(h.schedule, `Holiday "${h.name}"`));
  warnings.push(...accessWarnings(row.authorized_users, row.hide_authorized_users, userObjectIds));
  return warnings;
}

/**
 * Why a transfer can't reach this target (a phrase following where it is used), or null when it can. A same-site Auto Attendant/Call Queue
 * not in Teams yet, a person not found there, or Shared Voicemail with no group: the design says where the call goes, but Teams can't be told.
 */
function callableEntityProblem(entity: AutoAttendantCallableEntity, crossRef: AutoAttendantCrossRef, userObjectIds: Map<string, string>, targetNames: AutoAttendantTargetNames): string | null {
  switch (entity.kind) {
    case 'auto_attendant':
    case 'call_queue': {
      if (entity.liveId && !entity.buildId) return null;
      if (entity.buildId && crossRef.has(crossRefKey(entity.kind, entity.buildId))) return null;
      const label = entity.kind === 'call_queue' ? 'Call Queue' : 'Auto Attendant';
      const name = entity.buildId ? targetNames.get(crossRefKey(entity.kind, entity.buildId)) : undefined;
      return name ? `transfers to ${label} ${name}, which isn't in Teams yet` : `transfers to a ${label} that isn't in Teams yet`;
    }
    case 'user':
      if (!entity.upn) return 'has no UPN set for its user target';
      return userObjectIds.has(entity.upn.toLowerCase()) ? null : `targets a user (${entity.upn}) that doesn't resolve to a live Entra identity yet`;
    case 'external':
      return entity.number ? null : 'has no phone number set for its external target';
    case 'voicemail':
      // Microsoft's -Type enum has no "Voicemail" entry and -Identity is mandatory, so this can't be sent at all. Use Shared Voicemail.
      return 'targets plain Voicemail, which Teams has no command for: choose Shared Voicemail instead';
    case 'shared_voicemail':
      if (entity.groupId) return null;
      return entity.groupName?.trim()
        ? `targets Shared Voicemail, but its M365 group isn't chosen yet (the group "${entity.groupName.trim()}" is still to be made in Microsoft 365)`
        : "targets Shared Voicemail, but its M365 group ID isn't set yet";
  }
}

/**
 * Why a live deployment must leave this Auto Attendant out. Sending it anyway would make a working key press drop the caller: a menu option
 * has to have a -CallTarget to transfer (Microsoft Learn), and the only other choice is a different action from the one designed. Only what
 * would be sent counts, so an after-hours flow with no schedule doesn't.
 */
function transferBlockers(
  row: Pick<BuildAutoAttendantRow, 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'schedule' | 'holiday_call_flows'>,
  crossRef: AutoAttendantCrossRef,
  userObjectIds: Map<string, string>,
  targetNames: AutoAttendantTargetNames = new Map(),
): string[] {
  const out: string[] = [];
  const check = (entity: AutoAttendantCallableEntity | undefined, where: string) => {
    if (!entity) {
      out.push(`${where} has no transfer target set`);
      return;
    }
    const problem = callableEntityProblem(entity, crossRef, userObjectIds, targetNames);
    if (problem) out.push(`${where} ${problem}`);
  };
  const checkFlow = (cf: AutoAttendantCallFlow | null | undefined, label: string) => {
    for (const opt of cf?.menu.options ?? []) if (opt.action === 'TransferCallToTarget') check(opt.target, `${label} key ${opt.dtmf}`);
  };
  if (row.operator) check(row.operator, 'The operator');
  checkFlow(row.default_call_flow, 'Business hours');
  if (row.schedule) checkFlow(row.after_hours_call_flow, 'After hours');
  for (const h of row.holiday_call_flows) checkFlow(h.callFlow, h.name);
  return out;
}

/** Why a live run must leave this attendant out: a transfer target that isn't ready, or a menu with nothing to say to callers. */
export function autoAttendantDeployBlockers(
  row: BuildAutoAttendantRow,
  crossRef: AutoAttendantCrossRef,
  userObjectIds: Map<string, string>,
  targetNames: AutoAttendantTargetNames = new Map(),
  live?: AutoAttendantLiveState,
): string[] {
  return [...transferBlockers(row, crossRef, userObjectIds, targetNames), ...menuPromptProblems(row, crossRef, userObjectIds, live)];
}

/**
 * Menus that would be refused because nothing can be spoken: keys or a name search with no text to read out. An audio prompt counts as
 * nothing here because it can't be sent yet (see buildPrompt). An attendant that already matches Teams has nothing to send, so no problem.
 */
function menuPromptProblems(row: BuildAutoAttendantRow, crossRef: AutoAttendantCrossRef, userObjectIds: Map<string, string>, live?: AutoAttendantLiveState): string[] {
  if (live && autoAttendantMatchesLive(row, live, crossRef, userObjectIds)) return [];
  const resolved = asSentToTeams(row, live, crossRef);
  const out: string[] = [];
  const checkFlow = (cf: AutoAttendantCallFlow | null | undefined, label: string) => {
    if (cf && menuTakesInput(cf.menu) && !(cf.menu.prompts ?? []).some(isSpoken)) {
      out.push(`${label} menu has no spoken prompt, and Teams refuses a menu that takes key presses without one. Add a Menu prompt such as "For Sales press 1".`);
    }
  };
  checkFlow(resolved.default_call_flow, 'Business hours');
  if (resolved.schedule) checkFlow(resolved.after_hours_call_flow, 'After hours');
  for (const h of resolved.holiday_call_flows) checkFlow(h.callFlow, h.name);
  return out;
}

/** Accumulates one AA row's preamble steps plus its own per-prefix variable-name counters - passed through every builder below instead of module state, so nothing leaks across calls. */
interface AaBuildCtx {
  steps: PreambleStep[];
  counters: Record<string, number>;
  targetNames: AutoAttendantTargetNames;
}
function nextAaVar(ctx: AaBuildCtx, prefix: string): string {
  ctx.counters[prefix] = (ctx.counters[prefix] ?? 0) + 1;
  return `${prefix}${ctx.counters[prefix]}`;
}

/**
 * New-CsAutoAttendantCallableEntity - a menu option's transfer target or the
 * AA's -Operator. Returns undefined (skip, don't guess) when the target
 * can't resolve to a live identity - an unresolved same-site AA/CQ, or a
 * user target with no UPN. 'external'/'voicemail'/'shared_voicemail' always
 * resolve (a raw number needs no live lookup; Voicemail/SharedVoicemail
 * don't take an -Identity at all).
 */
function buildCallableEntity(ctx: AaBuildCtx, entity: AutoAttendantCallableEntity, crossRef: AutoAttendantCrossRef, userObjectIds: Map<string, string>): VarRef | undefined {
  let type: string;
  let identity: string | VarRef | undefined;
  switch (entity.kind) {
    case 'auto_attendant':
    case 'call_queue':
      // Microsoft Learn's own -Type parameter doc is explicit: ApplicationEndpoint
      // is "when transferring to a Resource Account", ConfigurationEndpoint is
      // "when transferring directly to a nested Auto Attendant or Call Queue" -
      // this is the nested-AA/CQ case, not the resource-account one (that's the
      // separate New-CsOnlineApplicationInstanceAssociation step below).
      type = 'ConfigurationEndpoint';
      identity = entity.buildId ? crossRef.get(crossRefKey(entity.kind, entity.buildId)) : entity.liveId || undefined;
      if (!identity && entity.buildId) {
        // Not in Teams yet (it deploys first in the same run, or hasn't been deployed): the commands still show the transfer, looking the
        // target up by name when they run. A live run never gets here with one missing - see autoAttendantDeployBlockers.
        const name = ctx.targetNames.get(crossRefKey(entity.kind, entity.buildId));
        if (name) {
          const lookup = nextAaVar(ctx, entity.kind === 'call_queue' ? 'cq' : 'aa');
          ctx.steps.push({ assignTo: lookup, cmdlet: entity.kind === 'call_queue' ? 'Get-CsCallQueue' : 'Get-CsAutoAttendant', parameters: { NameFilter: name }, exactName: name });
          identity = { $var: lookup, prop: 'Identity' };
        }
      }
      if (!identity) return undefined;
      break;
    case 'user':
      // New-CsAutoAttendantCallableEntity -Type User needs the Enterprise-
      // Voice-enabled user's Entra Object ID (every Microsoft Learn example
      // resolves via Get-CsOnlineUser), not the raw UPN - mirrors how
      // planCallQueueRow already resolves agent UPNs via agentObjectIds.
      type = 'User';
      identity = entity.upn ? userObjectIds.get(entity.upn.toLowerCase()) ?? `<${entity.upn}: not found in Teams>` : undefined;
      if (!identity) return undefined;
      break;
    case 'external':
      // New-CsAutoAttendantCallableEntity's -Identity for ExternalPstn is a
      // TEL URI (Microsoft Learn's own example: 'tel:+1234567890') - the
      // Design & Build editor only hints at the 'tel:' prefix via a
      // placeholder, it doesn't enforce it, so normalize here too.
      type = 'ExternalPstn';
      identity = entity.number ? normalizePstnTarget(entity.number) : undefined;
      if (!identity) return undefined;
      break;
    case 'voicemail':
      // Microsoft's cmdlet has no plain "Voicemail" -Type at all (Microsoft
      // Learn's -Type enum is only User | ApplicationEndpoint |
      // ConfigurationEndpoint | ExternalPstn | SharedVoicemail) and
      // -Identity is mandatory for every type it does support - there is no
      // way to render this kind correctly today. Skip it, same as any other
      // unresolved target (buildMenuOption falls back to DisconnectCall),
      // instead of sending an invalid enum value.
      return undefined;
    case 'shared_voicemail':
      // SharedVoicemail's -Identity is the M365 group's Object ID (Find-
      // CsGroup per Microsoft Learn's own example) - the Design & Build
      // editor now has a groupId field for it (a raw GUID; no Find-CsGroup
      // search yet, matching the bug's own accepted scope). Falls back to
      // the same "skip, don't guess" behavior as every other unresolved
      // target when it isn't set yet.
      // Shown as not set rather than as a different action; a live run leaves the row out (autoAttendantDeployBlockers).
      type = 'SharedVoicemail';
      identity = entity.groupId || '<M365 group ID not set>';
      break;
  }
  const varName = nextAaVar(ctx, 'ce');
  ctx.steps.push({ assignTo: varName, cmdlet: 'New-CsAutoAttendantCallableEntity', parameters: { Type: type, ...(identity ? { Identity: identity } : {}) } });
  return { $var: varName };
}

/**
 * New-CsAutoAttendantMenuOption. Per Microsoft Learn only TransferCallToTarget
 * takes a -CallTarget and only Announcement takes a -Prompt;
 * TransferCallToOperator and DisconnectCall take neither (operator routing
 * uses the AA's own -Operator). An Announcement with no text falls back to
 * DisconnectCall, and so does a TransferCallToTarget with no way of naming
 * its target, in the preview and What-If only: autoAttendantRowWarnings says
 * so, and autoAttendantDeployBlockers keeps such a transfer from going live.
 */
function buildMenuOption(ctx: AaBuildCtx, opt: AutoAttendantMenuOption, crossRef: AutoAttendantCrossRef, userObjectIds: Map<string, string>): VarRef {
  let parameters: Record<string, unknown> = { Action: 'DisconnectCall', DtmfResponse: opt.dtmf };
  if (opt.action === 'TransferCallToTarget') {
    const callTarget = opt.target ? buildCallableEntity(ctx, opt.target, crossRef, userObjectIds) : undefined;
    if (callTarget) parameters = { Action: 'TransferCallToTarget', DtmfResponse: opt.dtmf, CallTarget: callTarget };
  } else if (opt.action === 'Announcement') {
    const promptRef = opt.prompt ? buildPrompt(ctx, opt.prompt) : undefined;
    if (promptRef) parameters = { Action: 'Announcement', DtmfResponse: opt.dtmf, Prompt: promptRef };
  } else if (opt.action === 'TransferCallToOperator') {
    parameters = { Action: 'TransferCallToOperator', DtmfResponse: opt.dtmf };
  }
  const voice = opt.dtmf === 'Automatic' ? undefined : opt.voiceResponse?.trim();
  if (voice) parameters.VoiceResponses = [voice];
  const varName = nextAaVar(ctx, 'opt');
  ctx.steps.push({ assignTo: varName, cmdlet: 'New-CsAutoAttendantMenuOption', parameters });
  return { $var: varName };
}

/**
 * New-CsAutoAttendantMenu itself rejects an empty menu ("must have either
 * menu options, dial-by-name or dial-by-extension") - confirmed live: this
 * is the real shape of a "just play the greeting" after-hours flow (no
 * caller interaction at all, e.g. "we're closed, please leave a
 * voicemail"). Microsoft's own documented way to model that is a single
 * option with DtmfResponse Automatic ("executed without user response"),
 * so the caller never sees a menu at all - synthesize one rather than
 * reject a row that has always been a legitimate, common AA shape. Shared
 * between buildMenu (what actually gets sent) and sortedMenuOptions (what a
 * saved row is compared against once live) so they never disagree - a
 * deployed row whose comparison didn't know about this synthesized option
 * saw a permanent, unfixable mismatch against its own live state, even
 * though nothing had actually changed - confirmed live right after this
 * exact fix first shipped.
 */
const SYNTHESIZED_DISCONNECT_OPTION: AutoAttendantMenuOption = { dtmf: 'Automatic', action: 'DisconnectCall' };
export function effectiveMenuOptions(menu: AutoAttendantMenu): AutoAttendantMenuOption[] {
  return menu.options.length || menu.enableDialByName || menu.directorySearchMethod ? menu.options : [SYNTHESIZED_DISCONNECT_OPTION];
}

/** Keys to press or a directory to search: what Teams calls a menu that accepts user input. A lone Automatic option takes none. */
function menuTakesInput(menu: AutoAttendantMenu): boolean {
  return !!menu.enableDialByName || !!menu.directorySearchMethod || menu.options.some((o) => o.dtmf !== 'Automatic');
}
const isSpoken = (p: AutoAttendantPrompt): boolean => p.type === 'Text' && !!p.text;
const spokenTexts = (prompts: AutoAttendantPrompt[]): string => prompts.filter(isSpoken).map((p) => p.text).join(' ');

/**
 * The call flow as it is sent to Teams. New-CsAutoAttendantMenu is refused with "Menu prompts cannot be null or empty for menus that accept
 * user input", though Microsoft Learn doesn't mark -Prompts mandatory, so a menu with keys and no prompt of its own needs one found for it:
 * - Teams already has a prompt and the greeting is unchanged: the design simply never held the prompt (attendants read through the wizard
 *   used to lose it). Keep it, so the customer's "press 1" wording isn't overwritten.
 * - Otherwise the greeting becomes the menu prompt and stops being a greeting, so callers hear it once. Learn: the flow plays the greeting,
 *   then renders the menu, whose prompts play when it is activated. The setup wizard's one message box is the usual source of this shape.
 * Idempotent, and applied before comparing as well as before sending, so a deployed attendant doesn't read as different afterwards.
 */
function withMenuPrompt(cf: AutoAttendantCallFlow, live?: AutoAttendantCallFlow | null): AutoAttendantCallFlow {
  if (!menuTakesInput(cf.menu) || cf.menu.prompts?.length) return cf;
  const livePrompts = live?.menu.prompts ?? [];
  if (live && livePrompts.length && spokenTexts(live.greetings) === spokenTexts(cf.greetings)) {
    return { ...cf, menu: { ...cf.menu, prompts: livePrompts } };
  }
  const spoken = cf.greetings.filter(isSpoken);
  if (!spoken.length) return cf;
  return { greetings: cf.greetings.filter((g) => !isSpoken(g)), menu: { ...cf.menu, prompts: spoken } };
}
/**
 * A menu is always rebuilt whole when it is sent, so a voice command the design has never held would be deleted from Teams (rows saved
 * before voice commands existed here, and anything read through the old parser). Keep the live one when the option still does the same
 * thing: same key, same action, same target. A changed option doesn't inherit it, because "Sales" mustn't follow a key to another queue.
 */
function withLiveVoiceCommands(cf: AutoAttendantCallFlow, live: AutoAttendantCallFlow | null | undefined, crossRef: AutoAttendantCrossRef): AutoAttendantCallFlow {
  if (!live) return cf;
  const options = cf.menu.options.map((o) => {
    if (o.voiceResponse !== undefined || o.dtmf === 'Automatic') return o;
    const same = live.menu.options.find((l) => l.dtmf === o.dtmf && l.action === o.action);
    if (!same?.voiceResponse || !structurallyEqual(normalizeTarget(same.target, crossRef) ?? null, normalizeTarget(o.target, crossRef) ?? null)) return o;
    return { ...o, voiceResponse: same.voiceResponse };
  });
  return { ...cf, menu: { ...cf.menu, options } };
}
/** The saved row as it is compared with Teams and sent to it. */
function asSentToTeams<R extends Pick<BuildAutoAttendantRow, 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows'>>(row: R, live: AutoAttendantLiveState | undefined, crossRef: AutoAttendantCrossRef): R {
  const s = live?.structured;
  const flow = (cf: AutoAttendantCallFlow, liveFlow?: AutoAttendantCallFlow | null) => withMenuPrompt(withLiveVoiceCommands(cf, liveFlow, crossRef), liveFlow);
  return {
    ...row,
    default_call_flow: row.default_call_flow && flow(row.default_call_flow, s?.defaultCallFlow),
    after_hours_call_flow: row.after_hours_call_flow && flow(row.after_hours_call_flow, s?.afterHoursCallFlow),
    holiday_call_flows: row.holiday_call_flows.map((h) => ({ ...h, callFlow: flow(h.callFlow, s?.holidayCallFlows.find((l) => l.name === h.name)?.callFlow) })),
  };
}

/** New-CsAutoAttendantPrompt. Only a text-to-speech prompt is deployable today - an AudioFile prompt needs Import-CsOnlineAudioFile run first (not modeled), so it's silently skipped rather than emitted broken. */
function buildPrompt(ctx: AaBuildCtx, p: AutoAttendantPrompt): VarRef | undefined {
  if (p.type !== 'Text' || !p.text) return undefined;
  const varName = nextAaVar(ctx, 'prompt');
  ctx.steps.push({ assignTo: varName, cmdlet: 'New-CsAutoAttendantPrompt', parameters: { TextToSpeechPrompt: p.text } });
  return { $var: varName };
}

/**
 * New-CsAutoAttendantMenu. `-Name` is mandatory (Microsoft Learn) - omitting
 * it doesn't error, it makes the cmdlet fall back to PowerShell's own
 * "Supply values for the following parameters: Name:" interactive prompt,
 * which then blocks forever since nothing is listening on stdin to answer
 * it. Confirmed live in production: this exact prompt, caught in a raw pwsh
 * session log, was the real cause behind three consecutive 15-minute
 * "hangs" that looked network- or module-related but had nothing to do with
 * either.
 */
function buildMenu(ctx: AaBuildCtx, menu: AutoAttendantMenu, name: string, crossRef: AutoAttendantCrossRef, userObjectIds: Map<string, string>): VarRef {
  const optionRefs = effectiveMenuOptions(menu).map((o) => buildMenuOption(ctx, o, crossRef, userObjectIds));
  const promptRefs = (menu.prompts ?? []).map((p) => buildPrompt(ctx, p)).filter((v): v is VarRef => !!v);
  const varName = nextAaVar(ctx, 'menu');
  ctx.steps.push({
    assignTo: varName,
    cmdlet: 'New-CsAutoAttendantMenu',
    parameters: {
      Name: `${name} Menu`,
      MenuOptions: optionRefs,
      ...(promptRefs.length ? { Prompts: promptRefs } : {}),
      ...(menu.enableDialByName ? { EnableDialByName: true } : {}),
      ...(menu.directorySearchMethod ? { DirectorySearchMethod: menu.directorySearchMethod } : {}),
    },
  });
  return { $var: varName };
}

/** New-CsAutoAttendantCallFlow. */
function buildCallFlow(ctx: AaBuildCtx, cf: AutoAttendantCallFlow, name: string, crossRef: AutoAttendantCrossRef, userObjectIds: Map<string, string>): VarRef {
  const greetingRefs = cf.greetings.map((g) => buildPrompt(ctx, g)).filter((v): v is VarRef => !!v);
  const menuRef = buildMenu(ctx, cf.menu, name, crossRef, userObjectIds);
  const varName = nextAaVar(ctx, 'flow');
  ctx.steps.push({
    assignTo: varName,
    cmdlet: 'New-CsAutoAttendantCallFlow',
    parameters: { Name: name, ...(greetingRefs.length ? { Greetings: greetingRefs } : {}), Menu: menuRef },
  });
  return { $var: varName };
}

const ISO_BOUND_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const DMY_BOUND_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?: (\d{1,2}):(\d{2}))?$/;

interface DateTimeBound {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  /** 'iso-date' = a bare YYYY-MM-DD (the AA wizard's date picker), whose END bound means "through that day" rather than midnight at its start. */
  form: 'iso-date' | 'iso-datetime' | 'dmy';
}

function parseDateTimeBound(raw: string): DateTimeBound | undefined {
  const v = raw.trim();
  let m = ISO_BOUND_RE.exec(v);
  if (m) {
    const timed = m[4] !== undefined;
    return { y: +m[1]!, m: +m[2]!, d: +m[3]!, hh: timed ? +m[4]! : 0, mm: timed ? +m[5]! : 0, form: timed ? 'iso-datetime' : 'iso-date' };
  }
  m = DMY_BOUND_RE.exec(v);
  if (m) return { y: +m[3]!, m: +m[2]!, d: +m[1]!, hh: m[4] !== undefined ? +m[4] : 0, mm: m[5] !== undefined ? +m[5] : 0, form: 'dmy' };
  return undefined;
}

function boundMs(b: DateTimeBound): number {
  return Date.UTC(b.y, b.m - 1, b.d, b.hh, b.mm);
}

function canonicalBound(ms: number): string {
  const t = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}T${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:00`;
}

/**
 * One holiday date range in the canonical stored form: ISO local date-times,
 * END EXCLUSIVE - the same shape Discovery reads back from a live
 * Get-CsOnlineSchedule (e.g. 2026-12-25T00:00:00 .. 2026-12-26T00:00:00 for
 * Christmas Day). Accepts what else gets saved: the AA wizard's bare
 * YYYY-MM-DD date-picker values (END inclusive - "To 25 Dec" means through
 * the 25th), an empty end (one day, matching New-CsOnlineDateTimeRange's own
 * default), and Microsoft's own d/m/yyyy [H:mm] form. Undefined = unparseable.
 */
export function normalizeFixedRange(r: { start: string; end: string }): { start: string; end: string } | undefined {
  const start = parseDateTimeBound(r.start ?? '');
  if (!start) return undefined;
  const startMs = boundMs(start);
  const DAY = 86_400_000;
  let endMs: number;
  if (!r.end?.trim()) {
    endMs = Date.UTC(start.y, start.m - 1, start.d) + DAY;
  } else {
    const end = parseDateTimeBound(r.end);
    if (!end) return undefined;
    endMs = end.form === 'iso-date' ? boundMs(end) + DAY : boundMs(end);
  }
  return { start: canonicalBound(startMs), end: canonicalBound(endMs) };
}

/** Canonical ISO bound -> New-CsOnlineDateTimeRange's only accepted input form, "d/m/yyyy H:mm" (Microsoft Learn). */
function renderDmyBound(canonical: string): string {
  const b = parseDateTimeBound(canonical)!;
  return `${b.d}/${b.m}/${b.y} ${b.hh}:${String(b.mm).padStart(2, '0')}`;
}

/** New-CsOnlineTimeRange takes a TimeSpan - an end-of-day bound must be 1.00:00 (Microsoft Learn's own 24-hour example), not 24:00, which TimeSpan can't parse. */
function renderTimeOfDay(hhmm: string): string {
  return hhmm === '24:00' ? '1.00:00' : hhmm;
}

function minutesOfDay(hhmm: string): number | undefined {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  return m ? +m[1]! * 60 + +m[2]! : undefined;
}

/** Everything about a schedule that would make New-CsOnlineTimeRange/-DateTimeRange/-Schedule reject it - surfaced as preview warnings instead of a failed run. */
function scheduleProblems(sched: AutoAttendantSchedule, where: string): string[] {
  const out: string[] = [];
  if (sched.type === 'fixed') {
    const ranges = sched.fixed?.ranges ?? [];
    ranges.forEach((r, i) => {
      const n = normalizeFixedRange(r);
      const label = ranges.length > 1 ? `${where} date range ${i + 1}` : `${where} dates`;
      if (!n) {
        out.push(`${label} aren't a recognisable date ("${r.start}" - "${r.end}").`);
        return;
      }
      if (n.end <= n.start) out.push(`${label} end on or before they start.`);
      if (!/:(00|30):00$/.test(n.start) || !/:(00|30):00$/.test(n.end)) out.push(`${label} must start and end on the hour or half hour.`);
    });
    return out;
  }
  const weekly = sched.weekly;
  const days = weekly ? WEEKLY_SCHEDULE_PARAMS.flatMap(([day]) => weekly[day].map((r) => ({ day, r }))) : [];
  if (days.length === 0) out.push(`${where} has no hours set on any day - Teams needs at least one.`);
  for (const { day, r } of days) {
    const s = minutesOfDay(r.start);
    const e = minutesOfDay(r.end);
    if (s === undefined || e === undefined || e <= s) out.push(`${where}: ${day} ${r.start}-${r.end} isn't a valid time range.`);
    else if (s % 15 || e % 15) out.push(`${where}: ${day} ${r.start}-${r.end} must use 15-minute steps.`);
  }
  return out;
}

/** Schedules compared after normalizing holiday ranges and -Complement, so a wizard-typed date and the live round-trip of the same range compare equal. */
function scheduleEqual(a: AutoAttendantSchedule | null, b: AutoAttendantSchedule | null): boolean {
  const canon = (s: AutoAttendantSchedule | null) => {
    if (!s) return null;
    if (s.type === 'fixed') {
      return { type: 'fixed', ranges: (s.fixed?.ranges ?? []).map((r) => normalizeFixedRange(r) ?? r).sort((x, y) => x.start.localeCompare(y.start)) };
    }
    const w = s.weekly;
    return { type: 'weekly', weekly: w ? { ...w, complement: !!w.complement } : undefined };
  };
  return structurallyEqual(canon(a), canon(b));
}

const WEEKLY_SCHEDULE_PARAMS = [
  ['monday', 'MondayHours'],
  ['tuesday', 'TuesdayHours'],
  ['wednesday', 'WednesdayHours'],
  ['thursday', 'ThursdayHours'],
  ['friday', 'FridayHours'],
  ['saturday', 'SaturdayHours'],
  ['sunday', 'SundayHours'],
] as const;

/** New-CsOnlineSchedule - -WeeklyRecurrentSchedule with per-day New-CsOnlineTimeRange objects, or -FixedSchedule with New-CsOnlineDateTimeRange objects (a distinct cmdlet from TimeRange - real dates, not times of day). */
function buildSchedule(ctx: AaBuildCtx, sched: AutoAttendantSchedule, name: string): VarRef {
  const varName = nextAaVar(ctx, 'sched');
  if (sched.type === 'fixed' && sched.fixed) {
    // An unparseable range is skipped rather than sent - scheduleProblems
    // already surfaces it as a preview warning.
    const rangeRefs = sched.fixed.ranges.flatMap((r) => {
      const n = normalizeFixedRange(r);
      if (!n) return [];
      const rv = nextAaVar(ctx, 'dtr');
      ctx.steps.push({ assignTo: rv, cmdlet: 'New-CsOnlineDateTimeRange', parameters: { Start: renderDmyBound(n.start), End: renderDmyBound(n.end) } });
      return [{ $var: rv }];
    });
    ctx.steps.push({ assignTo: varName, cmdlet: 'New-CsOnlineSchedule', parameters: { Name: name, FixedSchedule: true, DateTimeRanges: rangeRefs } });
  } else {
    const params: Record<string, unknown> = { Name: name, WeeklyRecurrentSchedule: true };
    for (const [day, param] of WEEKLY_SCHEDULE_PARAMS) {
      const ranges = sched.weekly?.[day] ?? [];
      if (ranges.length) {
        params[param] = ranges.map((r) => {
          const rv = nextAaVar(ctx, 'tr');
          ctx.steps.push({ assignTo: rv, cmdlet: 'New-CsOnlineTimeRange', parameters: { Start: renderTimeOfDay(r.start), End: renderTimeOfDay(r.end) } });
          return { $var: rv };
        });
      }
    }
    if (sched.weekly?.complement) params.Complement = true;
    ctx.steps.push({ assignTo: varName, cmdlet: 'New-CsOnlineSchedule', parameters: params });
  }
  return { $var: varName };
}

/** New-CsAutoAttendantCallHandlingAssociation - -ScheduleId/-CallFlowId are the *string* Id a locally-constructed schedule/call-flow object generates, not the object itself (see VarRef's `prop`). */
function buildCallHandlingAssociation(ctx: AaBuildCtx, type: 'AfterHours' | 'Holiday', scheduleRef: VarRef, callFlowRef: VarRef): VarRef {
  const varName = nextAaVar(ctx, 'cha');
  ctx.steps.push({
    assignTo: varName,
    cmdlet: 'New-CsAutoAttendantCallHandlingAssociation',
    parameters: { Type: type, ScheduleId: { ...scheduleRef, prop: 'Id' }, CallFlowId: { ...callFlowRef, prop: 'Id' } },
  });
  return { $var: varName };
}

/** Deep-equal with object keys sorted and `undefined` values dropped, so key order and an omitted-vs-undefined field never register as a difference. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out;
  }
  return value;
}
function structurallyEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

/** Menu options compared by DTMF key rather than array position - a harmless reordering shouldn't read as a change. */
function sortedMenuOptions(cf: AutoAttendantCallFlow | null): AutoAttendantMenuOption[] {
  return cf ? [...effectiveMenuOptions(cf.menu)].sort((a, b) => a.dtmf.localeCompare(b.dtmf)) : [];
}
function callFlowEqual(a: AutoAttendantCallFlow | null, b: AutoAttendantCallFlow | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (!structurallyEqual(a.greetings, b.greetings)) return false;
  if (!structurallyEqual(a.menu.prompts ?? [], b.menu.prompts ?? [])) return false;
  if (!!a.menu.enableDialByName !== !!b.menu.enableDialByName) return false;
  if ((a.menu.directorySearchMethod ?? undefined) !== (b.menu.directorySearchMethod ?? undefined)) return false;
  return structurallyEqual(sortedMenuOptions(a), sortedMenuOptions(b));
}
/** A call flow's pieces in a few words each, for saying what differs between the design and the live one. */
function describeCallFlow(cf: AutoAttendantCallFlow | null): string {
  if (!cf) return 'none';
  const text = (v: unknown) => JSON.stringify(v).slice(0, 90);
  const option = (o: AutoAttendantMenuOption) => `${o.dtmf} ${o.action}${o.target ? ` to ${text(o.target)}` : ''}${o.prompt ? ` ${text(o.prompt)}` : ''}${o.voiceResponse ? ` say "${o.voiceResponse}"` : ''}`;
  return [
    `greeting ${text(cf.greetings)}`,
    cf.menu.prompts?.length ? `menu prompt ${text(cf.menu.prompts)}` : null,
    cf.menu.enableDialByName ? 'dial by name' : null,
    cf.menu.directorySearchMethod ? `search ${cf.menu.directorySearchMethod}` : null,
    `options [${sortedMenuOptions(cf).map(option).join('; ')}]`,
  ].filter(Boolean).join(', ');
}

const keyName = (dtmf: string) => (dtmf === 'Automatic' ? 'no key pressed' : `key ${dtmf.replace(/^Tone/, '')}`);
const saidText = (prompts: AutoAttendantPrompt[] | undefined): string => {
  const said = (prompts ?? []).filter((p) => p.type === 'AudioFile' || isSpoken(p)).map((p) => (p.type === 'AudioFile' ? 'Audio file' : (p.text as string)));
  return said.length ? said.join(' ') : 'None';
};
/** A menu target in words. Takes a saved target or a normalised one, and names a voice app when this site knows it. */
function describeTarget(t: unknown, voiceAppNames: Map<string, string>): string {
  const e = t as { kind?: string; identity?: string; unresolved?: string | null; upn?: string; number?: string; groupId?: string; liveId?: string } | null | undefined;
  if (!e) return 'None';
  switch (e.kind) {
    case 'voice_app':
      return e.identity ? (voiceAppNames.get(e.identity.toLowerCase()) ?? e.identity) : 'A voice app not in Teams yet';
    case 'user':
      return e.upn ?? e.liveId ?? 'A person';
    case 'external':
      return e.number ?? 'An outside number';
    case 'voicemail':
      return `Voicemail${e.upn ? ` of ${e.upn}` : ''}`;
    case 'shared_voicemail':
      return `Shared voicemail${e.groupId ?? e.liveId ? ` (${e.groupId ?? e.liveId})` : ''}`;
    default:
      return JSON.stringify(e);
  }
}
function describeOption(o: AutoAttendantMenuOption | undefined, voiceAppNames: Map<string, string>): string {
  if (!o) return 'No option';
  const does =
    o.action === 'TransferCallToTarget' ? `Transfer to ${describeTarget(o.target, voiceAppNames)}` :
    o.action === 'TransferCallToOperator' ? 'Transfer to the operator' :
    o.action === 'Announcement' ? `Announcement: ${saidText(o.prompt ? [o.prompt] : [])}` : 'Disconnect';
  return `${does}${o.voiceResponse ? `, or say "${o.voiceResponse}"` : ''}`;
}
/** Each piece of a call flow that differs. Takes normalised flows, and always agrees with callFlowEqual. */
function callFlowSettingDifferences(label: string, design: AutoAttendantCallFlow | null, live: AutoAttendantCallFlow | null, voiceAppNames: Map<string, string>): SettingDifference[] {
  if (callFlowEqual(design, live)) return [];
  if (!design || !live) return [{ setting: label, design: design ? describeCallFlow(design) : 'None', teams: live ? describeCallFlow(live) : 'None' }];
  const out: SettingDifference[] = [];
  if (!structurallyEqual(design.greetings, live.greetings)) out.push({ setting: `${label}: greeting`, design: saidText(design.greetings), teams: saidText(live.greetings) });
  if (!structurallyEqual(design.menu.prompts ?? [], live.menu.prompts ?? [])) out.push({ setting: `${label}: menu prompt`, design: saidText(design.menu.prompts), teams: saidText(live.menu.prompts) });
  if (!!design.menu.enableDialByName !== !!live.menu.enableDialByName) out.push({ setting: `${label}: dial by name`, design: shown(!!design.menu.enableDialByName), teams: shown(!!live.menu.enableDialByName) });
  if ((design.menu.directorySearchMethod ?? undefined) !== (live.menu.directorySearchMethod ?? undefined)) out.push({ setting: `${label}: directory search`, design: shown(design.menu.directorySearchMethod), teams: shown(live.menu.directorySearchMethod) });
  const designOptions = sortedMenuOptions(design);
  const liveOptions = sortedMenuOptions(live);
  for (const dtmf of [...new Set([...designOptions, ...liveOptions].map((o) => o.dtmf))].sort()) {
    const a = designOptions.find((o) => o.dtmf === dtmf);
    const b = liveOptions.find((o) => o.dtmf === dtmf);
    if (!structurallyEqual(a ?? null, b ?? null)) out.push({ setting: `${label}: ${keyName(dtmf)}`, design: describeOption(a, voiceAppNames), teams: describeOption(b, voiceAppNames) });
  }
  return out.length ? out : [{ setting: label, design: describeCallFlow(design), teams: describeCallFlow(live) }];
}
const WEEK_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
function describeSchedule(sc: AutoAttendantSchedule | null | undefined): string {
  if (!sc) return 'None';
  if (sc.type === 'fixed') return shownList((sc.fixed?.ranges ?? []).map((r) => `${r.start} to ${r.end}`));
  const days = WEEK_DAYS.flatMap((d) => {
    const ranges = sc.weekly?.[d] ?? [];
    return ranges.length ? [`${d.charAt(0).toUpperCase()}${d.slice(1, 3)} ${ranges.map((r) => `${r.start}-${r.end}`).join(', ')}`] : [];
  });
  return shownList(days);
}

/** Holidays compared by name rather than array position, for the same reason. */
function sortedHolidays(list: AutoAttendantHolidayCallFlow[]): AutoAttendantHolidayCallFlow[] {
  return [...list].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * True when a saved row already matches what's live, field for field -
 * decides whether planAutoAttendantRow needs to send Set-CsAutoAttendant at
 * all. Compares against `live.structured` (aa-live-parse.ts's
 * liveAutoAttendantToStructured, run fresh by the caller against the same
 * live object) rather than the raw columns directly, because after-hours
 * only actually deploys when both the call flow AND its schedule are set
 * (see planAutoAttendantRow's own preamble-building below) - a half-filled
 * after-hours config that wouldn't be sent live yet must not register as a
 * "change" just because the column itself is non-null.
 */
function autoAttendantMatchesLive(row: BuildAutoAttendantRow, live: AutoAttendantLiveState, crossRef: AutoAttendantCrossRef, userObjectIds: Map<string, string>): boolean {
  return autoAttendantDifferences(row, live, crossRef, userObjectIds).length === 0;
}

/**
 * A transfer to another auto attendant / call queue is compared by the Teams id it reaches, however the design names it: a row of this
 * site (resolved through `crossRef`) and the id of one outside it are the same target when they are the same voice app. Without this a
 * target that became part of the site after the row was made would read as a change.
 */
function normalizeTarget(t: AutoAttendantCallableEntity | undefined, crossRef: AutoAttendantCrossRef): unknown {
  if (!t) return undefined;
  // Sent as a TEL URI (buildCallableEntity) and read back with its 'tel:' (aa-live-parse.ts), so compared in that form.
  if (t.kind === 'external') return { ...t, ...(t.number ? { number: normalizePstnTarget(t.number).toLowerCase() } : {}) };
  if (t.kind !== 'auto_attendant' && t.kind !== 'call_queue') return t;
  const id = t.buildId ? crossRef.get(crossRefKey(t.kind, t.buildId)) : t.liveId;
  return id ? { kind: 'voice_app', identity: id.toLowerCase() } : { kind: 'voice_app', unresolved: t.buildId ?? null };
}
function normalizeFlow(cf: AutoAttendantCallFlow | null, crossRef: AutoAttendantCrossRef): AutoAttendantCallFlow | null {
  if (!cf) return cf;
  const options = cf.menu.options.map(({ voiceResponse, ...o }) => {
    // Teams keeps the case it was given (live: "SALES", "One"), and what a caller says has no case. An empty one means none.
    const voice = o.dtmf === 'Automatic' ? undefined : voiceResponse?.trim().toLowerCase();
    return { ...o, ...(o.target ? { target: normalizeTarget(o.target, crossRef) as AutoAttendantCallableEntity } : {}), ...(voice ? { voiceResponse: voice } : {}) };
  });
  return { ...cf, menu: { ...cf.menu, options } };
}

/**
 * What differs between a saved row and the live auto attendant, in words, so the preview can say why a change is planned. Empty when
 * they match (or when nothing was read from the live one, in which case it says so: there is nothing to compare against).
 */
export function autoAttendantDifferences(
  savedRow: BuildAutoAttendantRow,
  live: AutoAttendantLiveState,
  crossRef: AutoAttendantCrossRef = new Map(),
  userObjectIds: Map<string, string> = new Map(),
  targetNames: AutoAttendantTargetNames = new Map(),
): string[] {
  if (!live.structured) return ['the live settings could not be read'];
  return autoAttendantSettingDifferences(savedRow, live, crossRef, userObjectIds, targetNames).map(formatDifference);
}

/** The same comparison, each setting with both values. */
export function autoAttendantSettingDifferences(
  savedRow: BuildAutoAttendantRow,
  live: AutoAttendantLiveState,
  crossRef: AutoAttendantCrossRef = new Map(),
  userObjectIds: Map<string, string> = new Map(),
  targetNames: AutoAttendantTargetNames = new Map(),
): SettingDifference[] {
  const s = live.structured;
  if (!s) return [{ setting: 'Live settings', design: 'Saved', teams: 'Could not be read' }];
  const row = asSentToTeams(savedRow, live, crossRef);
  const diffs: SettingDifference[] = [];
  const upnOf = new Map([...userObjectIds].map(([upn, id]) => [id.toLowerCase(), upn]));
  const named = (ids: string[] | undefined) => shownList((ids ?? []).map((id) => upnOf.get(id.toLowerCase()) ?? id));
  const voiceAppNames = new Map<string, string>();
  for (const [key, id] of crossRef) {
    const name = targetNames.get(key);
    if (name) voiceAppNames.set(id.toLowerCase(), name);
  }
  if (row.authorized_users != null && !sameIds(resolveUpnIds(row.authorized_users, userObjectIds), s.authorizedUsers)) diffs.push({ setting: 'Authorised users', design: shownList(row.authorized_users), teams: named(s.authorizedUsers) });
  if (row.hide_authorized_users != null && !sameIds(resolveUpnIds(row.hide_authorized_users, userObjectIds), s.hideAuthorizedUsers)) diffs.push({ setting: 'Hidden authorised users', design: shownList(row.hide_authorized_users), teams: named(s.hideAuthorizedUsers) });
  if (row.user_name_extension && row.user_name_extension !== (s.userNameExtension ?? 'None')) diffs.push({ setting: 'Dial-by-name extension', design: row.user_name_extension, teams: s.userNameExtension ?? 'None' });
  if ((row.language_id ?? undefined) !== (s.languageId ?? undefined)) diffs.push({ setting: 'Language', design: row.language_id ?? 'none', teams: s.languageId ?? 'none' });
  if ((row.time_zone_id ?? undefined) !== (s.timeZoneId ?? undefined)) diffs.push({ setting: 'Time zone', design: row.time_zone_id ?? 'none', teams: s.timeZoneId ?? 'none' });
  // A design with no voice sends none (planAutoAttendantRow), so Teams picks its default (Female): only a chosen voice is compared.
  if (row.voice_id && row.voice_id !== (s.voiceId ?? undefined)) diffs.push({ setting: 'Voice', design: row.voice_id ?? 'none', teams: s.voiceId ?? 'none' });
  if (!!row.voice_response_enabled !== !!s.enableVoiceResponse) diffs.push({ setting: 'Voice response', design: shown(!!row.voice_response_enabled), teams: shown(!!s.enableVoiceResponse) });
  const designOperator = normalizeTarget(row.operator ?? undefined, crossRef) ?? null;
  const liveOperator = normalizeTarget(s.operator ?? undefined, crossRef) ?? null;
  if (!structurallyEqual(designOperator, liveOperator)) diffs.push({ setting: 'Operator', design: describeTarget(designOperator, voiceAppNames), teams: describeTarget(liveOperator, voiceAppNames) });
  diffs.push(...callFlowSettingDifferences('Business hours', normalizeFlow(row.default_call_flow, crossRef), normalizeFlow(s.defaultCallFlow, crossRef), voiceAppNames));

  const effectiveAfterHours = row.after_hours_call_flow && row.schedule ? row.after_hours_call_flow : null;
  const effectiveAfterHoursSchedule = row.after_hours_call_flow && row.schedule ? row.schedule : null;
  diffs.push(...callFlowSettingDifferences('After hours', normalizeFlow(effectiveAfterHours, crossRef), normalizeFlow(s.afterHoursCallFlow, crossRef), voiceAppNames));
  if (!scheduleEqual(effectiveAfterHoursSchedule, s.schedule)) diffs.push({ setting: 'After hours: schedule', design: describeSchedule(effectiveAfterHoursSchedule), teams: describeSchedule(s.schedule) });

  const rowHolidays = sortedHolidays(row.holiday_call_flows);
  const liveHolidays = sortedHolidays(s.holidayCallFlows);
  if (rowHolidays.length !== liveHolidays.length) diffs.push({ setting: 'Holidays', design: shownList(rowHolidays.map((h) => h.name)), teams: shownList(liveHolidays.map((h) => h.name)) });
  else {
    for (let i = 0; i < rowHolidays.length; i++) {
      const a = rowHolidays[i]!;
      const b = liveHolidays[i]!;
      if (a.name !== b.name) diffs.push({ setting: 'Holiday name', design: a.name, teams: b.name });
      else {
        const flow = callFlowSettingDifferences(`Holiday "${a.name}"`, normalizeFlow(a.callFlow, crossRef), normalizeFlow(b.callFlow, crossRef), voiceAppNames);
        if (flow.length) diffs.push(...flow);
        else if (!scheduleEqual(a.schedule, b.schedule)) diffs.push({ setting: `Holiday "${a.name}": dates`, design: describeSchedule(a.schedule), teams: describeSchedule(b.schedule) });
      }
    }
  }
  return diffs;
}

/**
 * Turn a build_auto_attendants row into its cmdlet chain: the real
 * New-CsAutoAttendant construction chain (CallableEntity -> Prompt ->
 * MenuOption -> Menu -> CallFlow -> TimeRange/DateTimeRange -> Schedule ->
 * CallHandlingAssociation), run as one `preamble` before the single
 * mutating New-CsAutoAttendant/Set-CsAutoAttendant call, then a resource-
 * account association. Plans nothing when there's no default_call_flow yet -
 * see autoAttendantRowWarnings, which is what surfaces that (and any
 * unresolved target) to the preview.
 *
 * A live AA is only re-Set when autoAttendantMatchesLive finds an actual
 * difference - the preamble/parameters are only built at all in that case,
 * so a row that already matches the tenant plans nothing and disappears
 * from the preview, the same as every other object type. The resource-
 * account association is similarly only re-sent when `live`'s own
 * ApplicationInstances array (Get-CsAutoAttendant reliably exposes this,
 * confirmed against OVP012's real data - see the "front door" badge in the
 * call-flow diagram, which relies on the same field) doesn't already list
 * the target.
 */
export function planAutoAttendantRow(
  savedRow: BuildAutoAttendantRow,
  crossRef: AutoAttendantCrossRef,
  raObjectIds: Map<string, string>,
  userObjectIds: Map<string, string>,
  live?: AutoAttendantLiveState,
  targetNames: AutoAttendantTargetNames = new Map(),
): CmdletInvocation[] {
  const calls: CmdletInvocation[] = [];
  const row = asSentToTeams(savedRow, live, crossRef);
  if (!row.default_call_flow) return calls;
  // New-CsAutoAttendant requires -LanguageId/-TimeZoneId (Microsoft Learn:
  // both Mandatory: True). Unlike the update path below (Set-CsAutoAttendant
  // via an existing $aa object), there's no live object to inherit a value
  // from when creating brand new, so a row missing either can't be created
  // at all - skip rather than send an incomplete mandatory-param call that
  // hangs on PowerShell's own interactive prompt (the same failure mode as
  // the already-fixed New-CsAutoAttendantMenu -Name bug). Surfaced to the
  // user ahead of time via autoAttendantRowWarnings.
  if (!live && (!row.language_id || !row.time_zone_id)) return calls;

  if (!live || !autoAttendantMatchesLive(row, live, crossRef, userObjectIds)) {
    const ctx: AaBuildCtx = { steps: [], counters: {}, targetNames };

    const defaultFlowRef = buildCallFlow(ctx, row.default_call_flow, `${row.name} - Business hours`, crossRef, userObjectIds);
    const otherFlowRefs: VarRef[] = [];
    const chaRefs: VarRef[] = [];

    if (row.after_hours_call_flow && row.schedule) {
      const afRef = buildCallFlow(ctx, row.after_hours_call_flow, `${row.name} - After hours`, crossRef, userObjectIds);
      const schedRef = buildSchedule(ctx, row.schedule, `${row.name} - After hours schedule`);
      otherFlowRefs.push(afRef);
      chaRefs.push(buildCallHandlingAssociation(ctx, 'AfterHours', schedRef, afRef));
    }
    for (const holiday of row.holiday_call_flows) {
      const hfRef = buildCallFlow(ctx, holiday.callFlow, `${row.name} - ${holiday.name}`, crossRef, userObjectIds);
      const schedRef = buildSchedule(ctx, holiday.schedule, holiday.name);
      otherFlowRefs.push(hfRef);
      chaRefs.push(buildCallHandlingAssociation(ctx, 'Holiday', schedRef, hfRef));
    }

    const operatorRef = row.operator ? buildCallableEntity(ctx, row.operator, crossRef, userObjectIds) : undefined;

    if (!live) {
      // New-CsAutoAttendant takes every property directly as a parameter -
      // confirmed against Microsoft Learn.
      const parameters: Record<string, unknown> = {
        Name: row.name,
        ...(row.language_id ? { LanguageId: row.language_id } : {}),
        ...(row.time_zone_id ? { TimeZoneId: row.time_zone_id } : {}),
        ...(row.voice_id ? { VoiceId: row.voice_id } : {}),
        ...(row.voice_response_enabled ? { EnableVoiceResponse: true } : {}),
        DefaultCallFlow: defaultFlowRef,
        ...(otherFlowRefs.length ? { CallFlows: otherFlowRefs } : {}),
        ...(chaRefs.length ? { CallHandlingAssociations: chaRefs } : {}),
        ...(operatorRef ? { Operator: operatorRef } : {}),
        ...(row.authorized_users?.length ? { AuthorizedUsers: resolveUpnIds(row.authorized_users, userObjectIds) } : {}),
        ...(row.hide_authorized_users?.length ? { HideAuthorizedUsers: resolveUpnIds(row.hide_authorized_users, userObjectIds) } : {}),
        ...(row.user_name_extension ? { UserNameExtension: row.user_name_extension } : {}),
      };
      calls.push({ cmdlet: 'New-CsAutoAttendant', parameters, objectType: 'auto_attendant', objectId: row.id, preamble: ctx.steps });
    } else {
      // Unlike New-CsAutoAttendant, Set-CsAutoAttendant has no -Identity/
      // -Name/-LanguageId/... parameters at all - confirmed against
      // Microsoft Learn, its entire parameter surface is -Instance/-Tenant.
      // The only supported pattern is Get-CsAutoAttendant into a variable,
      // set each property on that object, then Set-CsAutoAttendant -Instance
      // $that - an earlier version of this function passed every parameter
      // directly the same way New-CsAutoAttendant does, which Teams would
      // have rejected outright the first time this ever actually ran live.
      ctx.steps.push({ assignTo: 'aa', cmdlet: 'Get-CsAutoAttendant', parameters: { Identity: live.identity } });
      const assign = (property: string, value: unknown) => ctx.steps.push({ kind: 'assign', target: 'aa', property, value });
      assign('Name', row.name);
      if (row.language_id) assign('LanguageId', row.language_id);
      if (row.time_zone_id) assign('TimeZoneId', row.time_zone_id);
      if (row.voice_id) assign('VoiceId', row.voice_id);
      // The object's property is VoiceResponseEnabled; EnableVoiceResponse is only
      // New-CsAutoAttendant's parameter name. Assigning the parameter name throws
      // (the property doesn't exist on the model), failing every update.
      assign('VoiceResponseEnabled', !!row.voice_response_enabled);
      assign('DefaultCallFlow', defaultFlowRef);
      assign('CallFlows', otherFlowRefs);
      assign('CallHandlingAssociations', chaRefs);
      // Removing the operator in Design & Build must clear it live too -
      // otherwise the live diff never converges. An operator that's set but
      // didn't resolve leaves the live one untouched (don't guess).
      if (operatorRef) assign('Operator', operatorRef);
      else if (!row.operator) assign('Operator', null);
      // PowerShell-only access settings (voice-app-access.ts): only a managed (non-null) list is set; an empty one clears it.
      if (row.authorized_users != null) assign('AuthorizedUsers', resolveUpnIds(row.authorized_users, userObjectIds).length ? resolveUpnIds(row.authorized_users, userObjectIds) : PS_EMPTY_ARRAY);
      if (row.hide_authorized_users != null) assign('HideAuthorizedUsers', resolveUpnIds(row.hide_authorized_users, userObjectIds).length ? resolveUpnIds(row.hide_authorized_users, userObjectIds) : PS_EMPTY_ARRAY);
      if (row.user_name_extension) assign('UserNameExtension', row.user_name_extension);
      calls.push({
        cmdlet: 'Set-CsAutoAttendant',
        parameters: { Instance: { $var: 'aa' } },
        objectType: 'auto_attendant',
        objectId: row.id,
        differences: autoAttendantSettingDifferences(row, live, crossRef, userObjectIds, targetNames),
        preamble: ctx.steps,
      });
    }
  }

  // Mirrors planCallQueueRow's own association-diff block exactly - only
  // emits instance ids not already associated live, instead of re-emitting
  // every pass regardless.
  const linkedInstanceIds = row.resource_accounts.map((id) => raObjectIds.get(id)).filter((id): id is string => !!id);
  // Every still-linked resource account resolving is what makes the removal
  // diff below trustworthy - see the comment there.
  const allLinkedResolved = linkedInstanceIds.length === row.resource_accounts.length;
  const alreadyAssociated = new Set((live?.applicationInstanceIds ?? []).map((id) => id.toLowerCase()));
  const unassociatedInstanceIds = linkedInstanceIds.filter((id) => !alreadyAssociated.has(id.toLowerCase()));
  if (live?.identity && unassociatedInstanceIds.length > 0) {
    calls.push({
      cmdlet: 'New-CsOnlineApplicationInstanceAssociation',
      parameters: { Identities: unassociatedInstanceIds, ConfigurationId: live.identity, ConfigurationType: 'AutoAttendant' },
      objectType: 'auto_attendant',
      objectId: row.id,
      differences: [{ setting: 'Linked resource accounts', design: shownList(linkedInstanceIds), teams: shownList(live.applicationInstanceIds ?? []) }],
    });
  } else if (!live && linkedInstanceIds.length > 0 && calls.some((c) => c.cmdlet === 'New-CsAutoAttendant')) {
    calls.push(linkNewVoiceApp('AutoAttendant', 'Get-CsAutoAttendant', 'auto_attendant', row, linkedInstanceIds));
  }
  // A resource account unlinked in Design & Build keeps its live
  // association forever otherwise (confirmed bug: the diff above only ever
  // adds). Only emitted when every still-linked resource account resolved
  // this pass - see planCallQueueRow's identical block for why.
  if (allLinkedResolved) {
    const linkedInstanceIdSet = new Set(linkedInstanceIds.map((id) => id.toLowerCase()));
    const removedInstanceIds = (live?.applicationInstanceIds ?? []).filter((id) => !linkedInstanceIdSet.has(id.toLowerCase()));
    if (removedInstanceIds.length > 0) {
      calls.push({
        cmdlet: 'Remove-CsOnlineApplicationInstanceAssociation',
        parameters: { Identities: removedInstanceIds },
        objectType: 'auto_attendant',
        objectId: row.id,
        differences: [{ setting: 'Linked resource accounts', design: shownList(linkedInstanceIds), teams: shownList(live?.applicationInstanceIds ?? []) }],
      });
    }
  }

  return calls;
}
