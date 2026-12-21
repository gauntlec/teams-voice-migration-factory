/*
 * A Design & Build user or common area phone side by side with what Teams has for that sign-in address now ("Compare with Teams"), or with
 * another person in the tenant ("set this person up like that colleague").
 *
 * Compared with Teams, whether a setting differs is the deployment planner's answer: the commands planIdentityRow plans for the row
 * (planIdentityRows in @tvmf/db - what a deployment sends and what Planned changes lists). So this view can never say "differs" where
 * Planned changes plans nothing, or the other way round. Rows the planner never looks at (the account, the number type on its own) are
 * shown for information and marked as not changed by a deployment.
 *
 * Compared with another person there is no plan: the designed values are compared with theirs as written.
 */
import { POLICY_KINDS, POLICY_KIND_TO_TENANT_TYPE, type PolicyKey } from './domain';
import { isGlobalPolicyName, policyMatchesLive, type BuildIdentityRow, type CmdletInvocation } from './deployment';
import { VOICEMAIL_UNANSWERED_DEFAULT } from './calling-settings';
import {
  callGroupPhrase,
  delegatesPhrase,
  forwardingPhrase,
  policySettingDifferences,
  unansweredPhrase,
  type VoiceCompareRow,
  type VoiceCompareSection,
  type VoiceProfile,
} from './voice-compare';

export type DesignCompareAgainst = 'teams' | 'person';

export interface DesignCompareRow extends VoiceCompareRow {
  /**
   * Compared with Teams: true when a deployment would send a command for this setting (the planner's answer), false when it would not.
   * Absent when compared with another person.
   */
  planned?: boolean;
  /** For a row that differs, in plain words: "Voice Routing Policy - Design: UK-International - Teams: Global". */
  plain?: string;
  /** A short explanation, e.g. why a deployment leaves a difference alone. */
  note?: string;
}

export interface DesignCompareInput {
  /** Exactly what the planner was given for the row (policy names resolved, a rejected number change already taken out). */
  row: BuildIdentityRow;
  objectType: 'user' | 'cap';
  against: DesignCompareAgainst;
  /** Teams for this sign-in address, or the other person. null = the address is not in Teams (only with `against: 'teams'`). */
  other: VoiceProfile | null;
  /** The other side's name in the plain words: "Teams", or the colleague's name. */
  otherName: string;
  /** Compared with Teams: the commands the planner plans for the row. */
  calls?: CmdletInvocation[];
  /** The number the design asked for when the engineer rejected that change (the person keeps the number Teams has). */
  rejectedNumber?: string | null;
  /** The other side's number type as Discovery read it (Get-CsPhoneNumberAssignment's NumberType); null/undefined = not known. */
  otherNumberType?: string | null;
  /** The settings Discovery holds for each designed policy, to explain a different policy. */
  designPolicySettings?: Partial<Record<PolicyKey, Record<string, unknown> | null>>;
}

export interface DesignCompareResult {
  rows: DesignCompareRow[];
  /** Every row that differs, as its plain line, in table order. */
  differences: string[];
  /** Things to know before reading the table (not in Teams, switched off, settings not read yet). */
  notes: string[];
}

export const NOT_DESIGNED = 'Not designed';
export const NOT_IN_TEAMS = 'Not in Teams';
const NOT_READ = 'Not read yet';
const onOff = (v: boolean | null | undefined) => (v == null ? NOT_READ : v ? 'On' : 'Off');

type SettingKey = 'number' | 'ev' | 'location' | 'voicemail' | 'voicemailLanguage' | 'forwarding' | 'unanswered' | 'busy' | 'callGroup' | 'delegates' | `policy:${string}`;

const POLICY_KEY_BY_CMDLET = new Map<string, string>(POLICY_KINDS.map((k) => [k.cmdlet, k.key]));

/** Which settings the planned commands change, and the command that changes each. */
export function plannedSettings(calls: CmdletInvocation[]): Map<SettingKey, CmdletInvocation> {
  const out = new Map<SettingKey, CmdletInvocation>();
  for (const c of calls) {
    const p = c.parameters;
    switch (c.cmdlet) {
      case 'Remove-CsPhoneNumberAssignment':
        out.set('number', c);
        out.set('ev', c);
        break;
      case 'Set-CsPhoneNumberAssignment':
        if ('PhoneNumber' in p) {
          out.set('number', c);
          if ('LocationId' in p) out.set('location', c);
        } else if ('EnterpriseVoiceEnabled' in p) out.set('ev', c);
        else if ('LocationId' in p) out.set('location', c);
        break;
      case 'Set-CsOnlineVoicemailUserSettings':
        out.set('voicemail', c);
        break;
      case 'Set-CsUserCallingSettings':
        if ('IsForwardingEnabled' in p) out.set('forwarding', c);
        if ('IsUnansweredEnabled' in p) out.set('unanswered', c);
        if ('BusyOnBusyOption' in p) out.set('busy', c);
        if ('CallGroupOrder' in p) out.set('callGroup', c);
        break;
      case 'New-CsUserCallingDelegate':
        out.set('delegates', c);
        break;
      default: {
        const key = POLICY_KEY_BY_CMDLET.get(c.cmdlet);
        if (key) out.set(`policy:${key}`, c);
      }
    }
  }
  return out;
}

const mentions = (c: CmdletInvocation | undefined, setting: string) => !!c && (!c.differences || c.differences.some((d) => d.setting === setting));

export function compareDesignWithProfile(input: DesignCompareInput): DesignCompareResult {
  const { row, objectType, against, other, otherName } = input;
  const teams = against === 'teams';
  const planned = teams ? plannedSettings(input.calls ?? []) : new Map<SettingKey, CmdletInvocation>();
  const missing = teams && !other ? NOT_IN_TEAMS : null;
  const rows: DesignCompareRow[] = [];

  /**
   * One row. Compared with Teams, `isPlanned` decides whether it differs (unless `informational`, a row the planner never looks at).
   * Compared with a person, a designed value differs when it is not the same as theirs; a value not designed differs only when theirs is
   * not the untouched default (`fallback`), since the design then leaves whatever the person has.
   */
  const add = (
    section: VoiceCompareSection,
    label: string,
    a: string,
    b: string,
    opts: { isPlanned?: boolean; informational?: boolean; same?: boolean; fallback?: string; note?: string; detail?: VoiceCompareRow['detail'] } = {},
  ) => {
    const sameText = opts.same ?? a === b;
    let differs: boolean;
    if (teams) differs = opts.informational ? !sameText : !!opts.isPlanned;
    else if (a === NOT_DESIGNED) differs = opts.fallback !== undefined && b !== opts.fallback;
    else differs = !sameText;
    const out: DesignCompareRow = { section, label, a, b, differs };
    if (teams) out.planned = !!opts.isPlanned;
    if (differs) out.plain = `${label} - Design: ${a} - ${otherName}: ${b}`;
    if (opts.note && differs) out.note = opts.note;
    if (differs && opts.detail?.length) out.detail = opts.detail;
    rows.push(out);
  };

  /* ------------------------------- account ------------------------------- */
  if (teams) {
    const state = !other ? NOT_IN_TEAMS : other.accountEnabled === false ? 'Switched off' : 'Switched on';
    add('Account', 'Account', 'Switched on', state, {
      informational: true,
      note: !other ? 'A deployment does not create accounts: add the person in Microsoft 365 first.' : 'A deployment does not switch accounts on: do it in Microsoft 365 first.',
    });
  }

  const sharedCalling = !!row.policies?.shared_calling_policy;
  const designEv = row.revoke_ev ? 'Off' : sharedCalling || (row.e164 && row.number_type) ? 'On' : NOT_DESIGNED;
  const otherEv = missing ?? (other!.enterpriseVoice ? 'On' : 'Off');
  const numberCall = planned.get('number');
  // Assigning a number switches Enterprise Voice on too, but that is only a change when Teams has it off.
  const evPlanned = planned.has('ev') || (!!numberCall && otherEv !== 'On');
  add('Account', 'Enterprise Voice', designEv, otherEv, { isPlanned: evPlanned, fallback: 'Off' });

  const otherNumber = missing ?? (other!.number ?? 'None');
  const designNumber = row.revoke_ev
    ? 'None (removed)'
    : sharedCalling
      ? 'None (Shared Calling)'
      : input.rejectedNumber
        ? `Keeps the number in Teams (the change to ${input.rejectedNumber} was rejected)`
        : row.e164 && row.number_type
          ? row.e164
          : NOT_DESIGNED;
  if (teams) {
    add('Account', 'Phone number', designNumber, otherNumber, { isPlanned: !!numberCall, same: !numberCall });
  } else {
    // Two people never share a number: shown, never counted as a difference.
    rows.push({ section: 'Account', label: 'Phone number', a: designNumber, b: otherNumber, differs: false, note: 'Each person has their own number.' });
  }

  const designType = row.revoke_ev || sharedCalling ? 'None' : row.e164 ? (row.number_type ?? NOT_DESIGNED) : NOT_DESIGNED;
  const otherType = missing ?? (other!.number ? (input.otherNumberType ?? 'Not known') : 'None');
  if (teams) {
    // The planner sets the type with the number. The same number with another type is shown but not changed by a deployment.
    const known = designType !== NOT_DESIGNED && otherType !== 'Not known' && !input.rejectedNumber;
    add('Account', 'Number type', designType, otherType, {
      isPlanned: !!numberCall,
      informational: !numberCall,
      same: !numberCall && (!known || designType === otherType),
      note: numberCall ? undefined : 'A deployment changes the number type only together with the number.',
    });
  } else {
    add('Account', 'Number type', designType, otherType, { fallback: otherType, same: otherType === 'Not known' || designType === otherType });
  }

  if (teams && (row.emergency_location_id || planned.has('location'))) {
    add('Account', 'Emergency location', row.emergency_location_id ?? NOT_DESIGNED, missing ?? (row.live_location_id ?? 'None'), { isPlanned: planned.has('location') });
  }

  /* ------------------------------- policies ------------------------------ */
  for (const kind of POLICY_KINDS) {
    const tenantType = POLICY_KIND_TO_TENANT_TYPE[kind.key];
    if (!tenantType) continue;
    const designName = row.revoke_ev ? null : row.policies?.[kind.key] || null;
    const otherPolicy = other?.policies[tenantType];
    const otherName_ = missing ?? (otherPolicy?.name || 'Global');
    const a = designName ? (isGlobalPolicyName(designName) ? 'Global' : designName) : NOT_DESIGNED;
    const detail =
      designName && otherPolicy && !policyMatchesLive(designName, isGlobalPolicyName(otherPolicy.name) ? null : otherPolicy.name)
        ? policySettingDifferences(input.designPolicySettings?.[kind.key] ?? null, otherPolicy.settings)
        : [];
    add('Policies', kind.label, a, otherName_, {
      isPlanned: planned.has(`policy:${kind.key}`),
      same: designName ? policyMatchesLive(designName, isGlobalPolicyName(otherName_) ? null : otherName_) : false,
      fallback: 'Global',
      detail,
    });
  }

  /* --------------------------- calling settings -------------------------- */
  const cs = other?.callingSettings ?? null;
  const notRead = missing ?? (cs ? null : NOT_READ);
  const cf = row.call_forwarding ?? null;

  add('Calling settings', 'Call forwarding', cf?.forwarding ? forwardingPhrase(cf.forwarding) : NOT_DESIGNED, notRead ?? forwardingPhrase(cs!.callForwarding.forwarding), {
    isPlanned: planned.has('forwarding'),
    fallback: 'Off',
  });

  // planIdentityRow's default: a user with voicemail on and nothing chosen gets voicemail after 20 seconds, unless Teams already has a rule.
  const liveUnanswered = cs?.callForwarding.unanswered;
  const unansweredByDefault = !cf?.unanswered && objectType === 'user' && row.voicemail?.enabled === true && !liveUnanswered?.enabled;
  const designUnanswered = cf?.unanswered
    ? unansweredPhrase(cf.unanswered)
    : unansweredByDefault
      ? `${unansweredPhrase(VOICEMAIL_UNANSWERED_DEFAULT)} (Voxshift default)`
      : NOT_DESIGNED;
  const otherUnanswered = notRead ?? (liveUnanswered ? unansweredPhrase(liveUnanswered) : 'Not set');
  add('Calling settings', 'Unanswered calls', designUnanswered, otherUnanswered, {
    isPlanned: planned.has('unanswered'),
    same: designUnanswered.startsWith(otherUnanswered) && otherUnanswered !== 'Not set',
  });

  add('Calling settings', 'When busy', cf?.busyOnBusy ?? NOT_DESIGNED, notRead ?? (cs!.callForwarding.busyOnBusy ?? 'Default'), {
    isPlanned: planned.has('busy'),
    fallback: 'Default',
  });

  // Call group and delegates only when either side has one: "None - None" for everyone is noise.
  const designGroup = row.pickup_group?.order ? callGroupPhrase(row.pickup_group) : NOT_DESIGNED;
  const otherGroup = notRead ?? callGroupPhrase(cs!.pickupGroup);
  if (designGroup !== NOT_DESIGNED || (otherGroup !== 'None' && !notRead)) {
    add('Calling settings', 'Call group', designGroup, otherGroup, { isPlanned: planned.has('callGroup'), fallback: 'None' });
  }
  // the stored value can be {} rather than an empty list on older rows
  const named = (Array.isArray(row.delegates) ? row.delegates : []).filter((d) => d.delegateUpn?.trim());
  const designDelegates = named.length ? delegatesPhrase(named) : NOT_DESIGNED;
  const otherDelegates = notRead ?? delegatesPhrase(cs!.delegates);
  if (designDelegates !== NOT_DESIGNED || (otherDelegates !== 'None' && !notRead)) {
    add('Calling settings', 'Delegates', designDelegates, otherDelegates, {
      isPlanned: planned.has('delegates'),
      fallback: 'None',
      note: teams && designDelegates !== NOT_DESIGNED ? 'A deployment adds designed delegates and never removes one.' : undefined,
    });
  }

  /* ------------------------------- voicemail ----------------------------- */
  const vm = row.revoke_ev ? null : row.voicemail;
  const vmCall = planned.get('voicemail');
  const designVm = vm?.enabled == null ? NOT_DESIGNED : onOff(vm.enabled);
  const otherVm = missing ?? onOff(other!.voicemail.enabled);
  add('Voicemail', 'Voicemail', designVm, otherVm, { isPlanned: mentions(vmCall, 'Voicemail'), fallback: otherVm });
  const designLang = vm?.enabled && vm.language ? vm.language : NOT_DESIGNED;
  const otherLang = missing ?? (other!.voicemail.enabled == null ? NOT_READ : (other!.voicemail.language ?? 'Not set'));
  const langPlanned = !!vmCall && 'PromptLanguage' in vmCall.parameters && (!vmCall.differences || mentions(vmCall, 'Voicemail language') || designLang.toLowerCase() !== otherLang.toLowerCase());
  add('Voicemail', 'Prompt language', designLang, otherLang, { isPlanned: langPlanned, same: designLang.toLowerCase() === otherLang.toLowerCase(), fallback: otherLang });

  /* --------------------------------- notes ------------------------------- */
  const notes: string[] = [];
  if (teams && !other) notes.push('This sign-in address is not in Teams (as of the last Discovery sync). A deployment would set every designed setting.');
  if (other?.accountEnabled === false) notes.push(`${teams ? 'This' : "The other person's"} account is switched off in Teams.`);
  if (teams && other && !cs) notes.push("Discovery has not read this person's call forwarding, call group and delegates yet, so a deployment sends every designed one.");
  if (teams && other && other.voicemail.enabled == null && vm?.enabled != null) notes.push("Discovery has not read this person's voicemail yet, so a deployment sends the designed voicemail setting.");

  return { rows, differences: rows.filter((r) => r.differs && r.plain).map((r) => r.plain!), notes };
}

/** GET tenant-discovery/compare/design */
export interface DesignCompareResponse extends DesignCompareResult {
  design: { rowId: string; sheet: 'users' | 'caps'; upn: string; displayName: string | null; siteId: string };
  against: DesignCompareAgainst;
  /** Teams for the row's own address, or the other person; null when the address is not in Teams. */
  other: VoiceProfile | null;
  /** Where "differs" comes from, in plain words. */
  source: string;
  /** Compared with Teams: the commands a deployment would send for this row now (the same as Planned changes). */
  plannedCommands: string[];
  /** Why a deployment would leave the row out, and other warnings Planned changes shows for it. */
  warnings: string[];
  /** When Discovery last finished a sync; null = never. */
  dataAsOf: string | null;
}

/** One person the "Compare with..." action can start from or pick (tenant_users). */
export interface ComparePerson {
  /** tenant_users.id; null when the address is not in Discovery */
  id: string | null;
  upn: string;
  displayName: string | null;
  accountEnabled: boolean | null;
  /** on an incident: an affected person linked to it, or whoever reported it */
  source?: 'affected' | 'reporter';
}
