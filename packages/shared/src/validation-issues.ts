import type { BuildRowValidation } from './index';

/**
 * One thing wrong (or worth knowing) about a Design & Build row, in the words
 * an engineer reads. The single list behind the row's badge, the Validation
 * issues tab and the count on the site card, so they can never disagree.
 *
 * - `blocking`: a deployment cannot apply this row correctly, so it is left out of the run
 *   (and listed in the change document under "Not deployed") until it is fixed in Design & Build.
 * - `warning`: the row still deploys, but something about the account is likely to cause trouble.
 * - `info`: nothing is wrong; only a record of an engineer's decision: an accepted or rejected number change (kept so it can be
 *   undone), or a number given in Design & Build instead of the one the customer requested.
 *
 * What deployment will change (a policy that differs from live, a renamed policy) is not a validation issue: the Deployment module
 * shows it in its preview. The one exception is a policy where Site Data and Teams disagree (`policy_differs_from_teams`): the design
 * takes Site Data's, and the engineer is told so they can check it is what the customer wants.
 */
export type ValidationSeverity = 'blocking' | 'warning' | 'info';

export type ValidationIssueCode =
  | 'not_in_tenant'
  | 'number_conflict'
  | 'unknown_policy'
  | 'requested_number_mismatch'
  | 'number_change'
  | 'account_disabled'
  | 'no_phone_licence'
  | 'usage_location'
  | 'number_type_missing'
  /** Site Data asks for one policy and Teams has another for the user; the design uses Site Data's (BuildRowValidation.siteDataPolicyDiffers) */
  | 'policy_differs_from_teams'
  /** an auto attendant or call queue sends calls to shared voicemail with no Microsoft 365 group chosen (voicemail-groups.ts) */
  | 'voicemail_group_missing'
  /** a call queue with no language: Teams makes it without one (callQueueLanguageIssue) */
  | 'call_queue_language_missing'
  /** a call queue's agent group that isn't in the customer's Discovery group list (callQueueGroupIssue) */
  | 'call_queue_group_unknown'
  /** an auto attendant whose business hours only hang up, so every caller is cut off (voice-app-issues.ts) */
  | 'auto_attendant_hangs_up'
  /** an auto attendant with business hours but nowhere to send calls after hours (voice-app-issues.ts) */
  | 'auto_attendant_after_hours_missing'
  /** a call queue with no agents and no agent group, so nobody can answer it (voice-app-issues.ts) */
  | 'call_queue_no_agents'
  /** a call queue with no agents and no agent group whose overflow, time-out or no-agent setting hangs up (voice-app-issues.ts) */
  | 'call_queue_hangs_up'
  /** an outside number on an auto attendant or call queue written without '+' and the country code (voice-app-issues.ts) */
  | 'outside_number_format'
  /** E911 (docs/E911-LOCATIONS.md, C1b): a value Site Data collected that won't deploy as typed, or looks wrong (e911-process.ts) */
  | 'e911_value'
  /** E911: a civic address that isn't ready for Teams (not split, missing fields, a choice to make, not validated) */
  | 'e911_address'
  /** E911 (C2): a user, common area phone or resource account whose number needs an emergency location and has none */
  | 'e911_location'
  /** E911 (C2): an emergency policy that won't deploy as designed (a PSTN usage not in Teams, too many people to notify) */
  | 'e911_policy';

export interface ValidationIssue {
  code: ValidationIssueCode;
  severity: ValidationSeverity;
  /** short name of the problem, for a column or a filter */
  label: string;
  /** the full sentence */
  detail: string;
  /** number_change only: where the engineer's accept/reject stands */
  decision?: 'pending' | 'accepted' | 'rejected';
}

/**
 * A call queue with no language chosen. It still deploys, but Teams makes it with no language: a spoken message or shared voicemail
 * added later fails ("Language ID must be present"), so it is flagged before that happens. Null when a language is set.
 */
export function callQueueLanguageIssue(row: { language_id?: string | null }): ValidationIssue | null {
  if (row.language_id?.trim()) return null;
  return {
    code: 'call_queue_language_missing',
    severity: 'warning',
    label: 'No language',
    detail: 'No language is chosen for this call queue, so it is made in Teams without one. Choose its language here.',
  };
}

const GROUP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A call queue whose agent groups (-DistributionLists) include one the customer's Discovery group list doesn't have: removed, newer
 * than the last sync, or mistyped - Teams refuses a group that doesn't exist. `knownGroupIds` (lower-case) is undefined when there is no
 * group list to check against (Microsoft Graph never connected), and then nothing is flagged. Null when every group is known.
 */
export function callQueueGroupIssue(row: { distribution_lists?: unknown }, knownGroupIds: Set<string> | undefined): ValidationIssue | null {
  const groups = Array.isArray(row.distribution_lists) ? row.distribution_lists.filter((g): g is string => typeof g === 'string' && !!g.trim()) : [];
  const unknown = groups.filter((g) => !GROUP_ID.test(g.trim()) || (knownGroupIds !== undefined && !knownGroupIds.has(g.trim().toLowerCase())));
  if (!unknown.length) return null;
  return {
    code: 'call_queue_group_unknown',
    severity: 'warning',
    label: 'Agent group not found',
    detail: `${unknown.length === 1 ? 'An agent group of this call queue is' : `${unknown.length} agent groups of this call queue are`} not in the customer's group list from Discovery (${unknown.join(', ')}), so Teams may refuse ${unknown.length === 1 ? 'it' : 'them'}. Choose each group again from the list, or sync Discovery.`,
  };
}

/** Every issue on one row, most serious first. A row with no stored validation has none. */
export function validationIssues(v: BuildRowValidation | null | undefined): ValidationIssue[] {
  if (!v) return [];
  const out: ValidationIssue[] = [];
  if (!v.existsInTenant) {
    out.push({
      code: 'not_in_tenant',
      severity: 'blocking',
      label: 'Not in tenant',
      detail:
        'Not found in the synced tenant data. The account may not exist or its UPN may be spelled differently, or the sync left it out because it has no Teams licence. (A disabled account is not a reason: it is kept and shows as Disabled.)',
    });
  }
  if (v.numberConflict) {
    out.push({
      code: 'number_conflict',
      severity: 'blocking',
      label: 'Number used twice',
      detail: 'This number is also assigned to another user, common area phone or resource account in this tenant.',
    });
  }
  for (const p of v.unknownPolicies) {
    out.push({
      code: 'unknown_policy',
      severity: 'blocking',
      label: 'Unknown policy',
      detail: `${p.label}: "${p.value}" doesn't exist in the tenant.`,
    });
  }
  const rn = v.requestedNumberMismatch;
  if (rn?.chosenInDesign) {
    out.push({
      code: 'requested_number_mismatch',
      severity: 'info',
      label: 'Requested number not used',
      detail: `The customer asked for ${rn.requested}; the design gives ${rn.assigned} instead.`,
    });
  } else if (rn) {
    out.push({
      code: 'requested_number_mismatch',
      severity: 'blocking',
      label: 'Requested number differs',
      detail: rn.assigned
        ? `The customer asked for ${rn.requested} but ${rn.assigned} is assigned. Give them the requested number, or pick another number for them in Site Data or Design & Build.`
        : `The customer asked for ${rn.requested} but no number is assigned. Give them it, or pick another number for them in Site Data or Design & Build.`,
    });
  }
  const nc = v.numberChange;
  if (nc) {
    const bits: string[] = [];
    if (nc.live) bits.push(`the user already has ${nc.live} in the tenant`);
    if (nc.dataCollection) bits.push(`Site Data has ${nc.dataCollection} assigned`);
    // what Reject means: the designed number is not deployed
    const keepText = nc.live ? `deployment leaves the user's number as it is in Teams (${nc.live}).` : `deployment does not assign ${nc.designed}.`;
    out.push({
      code: 'number_change',
      // an undecided change needs the engineer; once decided it is just a record
      severity: nc.decision === 'pending' ? 'warning' : 'info',
      label: nc.decision === 'pending' ? 'Number will change' : nc.decision === 'accepted' ? 'Number change accepted' : 'Number change rejected',
      detail:
        nc.decision === 'pending'
          ? `The design assigns ${nc.designed}, but ${bits.join(' and ')}. Accept: deployment changes the user's number to ${nc.designed}. Reject: ${keepText}`
          : nc.decision === 'accepted'
            ? `The design assigns ${nc.designed}; ${bits.join(' and ')}. Accepted: deployment will change the user's number to ${nc.designed}.`
            : `The design assigns ${nc.designed}; ${bits.join(' and ')}. Rejected: ${keepText} The design still says ${nc.designed}: edit the number on the row if the design should match.`,
      decision: nc.decision,
    });
  }
  if (v.accountDisabled) {
    out.push({
      code: 'account_disabled',
      severity: 'warning',
      label: 'Account disabled',
      detail: 'The account is disabled in the tenant: it cannot sign in or take calls.',
    });
  }
  if (v.noPhoneLicence) {
    out.push({
      code: 'no_phone_licence',
      severity: 'warning',
      label: 'No phone licence',
      detail: 'No Teams Phone licence on the account: a number cannot be assigned until it has one.',
    });
  }
  if (v.usageLocationMismatch) {
    out.push({
      code: 'usage_location',
      severity: 'warning',
      label: 'Usage location',
      detail: `Usage location is ${v.usageLocationMismatch.live ?? 'not set'} in the tenant, but this site is in ${v.usageLocationMismatch.country} (${v.usageLocationMismatch.expected}). They should match.`,
    });
  }
  if (v.numberTypeMissing) {
    out.push({
      code: 'number_type_missing',
      severity: 'warning',
      label: 'No number type',
      detail: "A phone number is set but no number type: the number won't be assigned (and Enterprise Voice won't be enabled) on deployment.",
    });
  }
  for (const p of v.siteDataPolicyDiffers ?? []) {
    out.push({
      code: 'policy_differs_from_teams',
      severity: 'warning',
      label: 'Policy differs from Teams',
      detail: `${p.label}: Site Data asks for "${p.siteData}"; Teams has "${p.live}". Site Data's is used. To keep the one in Teams, change it on the row.`,
    });
  }
  return out;
}

/** The issues that keep a row out of a deployment. */
export function blockingIssues(v: BuildRowValidation | null | undefined): ValidationIssue[] {
  return validationIssues(v).filter((i) => i.severity === 'blocking');
}

/** True when the row needs an engineer's attention: a blocking issue or a warning. A number change that has been decided does not. */
export function hasValidationIssue(v: BuildRowValidation | null | undefined): boolean {
  // an info item is only a record of a decision already made
  return validationIssues(v).some((i) => i.severity !== 'info');
}

/**
 * The Validation column's filter on Design & Build's Users and Common area phones lists. Validation is worked out in code on every
 * read, not stored, so it can't be sorted; the list endpoint validates the site's matching rows and keeps those the filter asks for.
 */
export const BUILD_VALIDATION_FILTERS = [
  { value: 'issues', label: 'Has issues' },
  { value: 'blocking', label: 'Blocking issues' },
  { value: 'not_in_tenant', label: 'Not in tenant' },
  { value: 'disabled', label: 'Disabled account' },
  { value: 'ok', label: 'No issues' },
] as const;
export type BuildValidationFilter = (typeof BUILD_VALIDATION_FILTERS)[number]['value'];

/** Whether a row's validation matches one of the Validation filter's values. */
export function matchesValidationFilter(v: BuildRowValidation | null | undefined, value: string): boolean {
  const all = validationIssues(v);
  switch (value as BuildValidationFilter) {
    case 'issues':
      return all.some((i) => i.severity !== 'info');
    case 'blocking':
      return all.some((i) => i.severity === 'blocking');
    case 'not_in_tenant':
      return !!v && !v.existsInTenant;
    case 'disabled':
      return all.some((i) => i.code === 'account_disabled');
    case 'ok':
      return !all.some((i) => i.severity !== 'info');
    default:
      return false;
  }
}

/** One line of the Validation issues tab: an issue and the row it is on. */
/** The Design & Build tabs an issue can be on - each is also the tab's own name, so "Open" goes straight to it. */
export const BUILD_ISSUE_SHEETS = ['users', 'caps', 'resource-accounts', 'auto-attendants', 'call-queues', 'e911', 'emergency-calling'] as const;

export interface BuildIssueRow {
  sheet: (typeof BUILD_ISSUE_SHEETS)[number];
  rowId: string;
  /** blank for an auto attendant or call queue, which have a name but no account of their own */
  upn: string;
  displayName: string | null;
  issue: ValidationIssue;
}

/** Issues a resource account that has not been created yet can have: it can't exist in the tenant or match live policy yet. */
export const DESIGN_ONLY_ISSUE_CODES: readonly ValidationIssueCode[] = ['number_conflict', 'number_type_missing', 'unknown_policy'];

/* ------------------------------- exports ------------------------------- */

const SEVERITY_EXPORT_LABEL: Record<ValidationSeverity, string> = { blocking: 'Blocks deployment', warning: 'Warning', info: 'Decided' };
const SHEET_EXPORT_LABEL: Record<BuildIssueRow['sheet'], string> = {
  users: 'Users',
  caps: 'Common area phones',
  'resource-accounts': 'Resource accounts',
  'auto-attendants': 'Auto attendants',
  'call-queues': 'Call queues',
  e911: 'Emergency locations',
  'emergency-calling': 'Emergency calling',
};

/** The one column the Microsoft 365 / Entra bulk member upload reads: UPNs under this exact title. */
export const LICENCE_REQUEST_HEADER = 'Member object ID or user principal name [memberObjectIdOrUpn] Required';

/** One CSV cell: quoted when it needs to be, and a leading = + - @ is neutralised so a spreadsheet never runs it as a formula. */
function csvCell(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
const csvLine = (cells: string[]) => cells.map(csvCell).join(',');

/** Every UPN with a "No phone licence" issue, once each (any case), in order: the people who need a Teams Phone licence. */
export function licenceRequestUpns(issues: readonly BuildIssueRow[]): string[] {
  const seen = new Map<string, string>();
  for (const i of issues) if (i.issue.code === 'no_phone_licence' && i.upn.trim() && !seen.has(i.upn.trim().toLowerCase())) seen.set(i.upn.trim().toLowerCase(), i.upn.trim());
  return [...seen.values()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}

/** The licence request file: the title, then one UPN per line. */
export function licenceRequestCsv(issues: readonly BuildIssueRow[]): string {
  return [LICENCE_REQUEST_HEADER, ...licenceRequestUpns(issues).map(csvCell)].join('\r\n') + '\r\n';
}

/** Every issue on the site as a spreadsheet: one line per issue. */
export function issuesCsv(issues: readonly BuildIssueRow[]): string {
  const lines = [csvLine(['Severity', 'Sheet', 'Name', 'UPN', 'Issue', 'Detail'])];
  for (const i of issues) lines.push(csvLine([SEVERITY_EXPORT_LABEL[i.issue.severity], SHEET_EXPORT_LABEL[i.sheet], i.displayName ?? '', i.upn, i.issue.label, i.issue.detail]));
  return lines.join('\r\n') + '\r\n';
}
