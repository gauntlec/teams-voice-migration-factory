/**
 * Design & Build's "Export to Excel" on the Users and Common area phones tabs: one row per user (or phone) with everything the
 * design holds about it, in readable columns. The browser fetches the rows and writes the workbook; this file only decides the
 * columns and the words in them, so it can be tested without a browser.
 */
import type { BuildRowValidation } from './index';
import type { CallDelegate, CallForwardingSettings, PickupGroupSettings } from './deployment';
import { NUMBER_TYPES, POLICY_KINDS, VOICEMAIL_PROMPT_LANGUAGES } from './domain';
import { validationIssues } from './validation-issues';

export type BuildExportKind = 'users' | 'caps';

/** A Design & Build row as the Users or Common area phones list returns it. Only the fields read here are named. */
export type BuildExportRow = Record<string, unknown>;

export interface BuildExportOptions {
  kind: BuildExportKind;
  /** While E911 is on for the site: the row's emergency location in words. Left out, there is no Emergency location column. */
  emergencyPlace?: (row: BuildExportRow) => string;
}

interface Column {
  header: string;
  value: (r: BuildExportRow) => string;
}

const NUMBER_TYPE_LABELS: Record<(typeof NUMBER_TYPES)[number], string> = {
  DirectRouting: 'Direct Routing',
  CallingPlan: 'Calling Plan',
  OperatorConnect: 'Operator Connect',
};

const TARGET_WORDS: Record<string, string> = {
  Voicemail: 'voicemail',
  MyDelegates: 'delegates',
  Group: 'call group',
};

const BUSY_WORDS: Record<NonNullable<CallForwardingSettings['busyOnBusy']>, string> = {
  PlayBusySignal: 'Play a busy signal',
  RedirectAsUnansweredCall: 'Treat as unanswered',
  RingUser: 'Ring as normal',
};

const text = (v: unknown): string => (v == null ? '' : String(v).trim());
const yesNo = (v: unknown): string => (v === true ? 'Yes' : v === false ? 'No' : '');
const obj = <T>(v: unknown): T | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as T) : null);
const day = (v: unknown): string => {
  const s = text(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s;
};

export function numberTypeLabel(v: unknown): string {
  const s = text(v);
  return NUMBER_TYPE_LABELS[s as keyof typeof NUMBER_TYPE_LABELS] ?? s;
}

export function voicemailLanguageLabel(v: unknown): string {
  const s = text(v);
  if (!s) return '';
  return VOICEMAIL_PROMPT_LANGUAGES.find((l) => l.code.toLowerCase() === s.toLowerCase())?.label ?? s;
}

const targetWords = (targetType: string | undefined, target: string | null | undefined): string =>
  targetType === 'SingleTarget' ? text(target) || 'a person or number (not given)' : (TARGET_WORDS[targetType ?? 'Voicemail'] ?? text(targetType));

/** Call forwarding as a person would say it: "Off", "Forward all calls to voicemail", "Also ring alex@contoso.test". Empty when not designed. */
export function forwardingText(cf: CallForwardingSettings | null | undefined): string {
  const f = cf?.forwarding;
  if (!f) return '';
  if (!f.enabled) return 'Off';
  const to = targetWords(f.targetType, f.target);
  return f.type === 'Simultaneous' ? `Also ring ${to}` : `Forward all calls to ${to}`;
}

/**
 * What happens to an unanswered call. With nothing chosen, a user with voicemail on goes to voicemail after 20 seconds (Voxshift's
 * default, see calling-settings.ts); otherwise Teams is left as it is, shown as empty.
 */
export function unansweredText(cf: CallForwardingSettings | null | undefined, voicemailOn: boolean): string {
  const u = cf?.unanswered;
  if (!u) return voicemailOn ? 'Go to voicemail after 20 seconds (the default)' : '';
  if (!u.enabled) return 'Do nothing (keep ringing)';
  const after = `after ${u.delaySeconds ?? 20} seconds`;
  if ((u.targetType ?? 'Voicemail') === 'Voicemail') return `Go to voicemail ${after}`;
  return `Forward to ${targetWords(u.targetType, u.target)} ${after}`;
}

export function pickupGroupText(pg: PickupGroupSettings | null | undefined): string {
  if (!pg?.targets?.length) return '';
  return `${pg.order === 'InOrder' ? 'In order' : 'All at once'}: ${pg.targets.join(', ')}`;
}

const DELEGATE_RIGHTS: [keyof CallDelegate, string][] = [
  ['makeCalls', 'make calls'],
  ['receiveCalls', 'receive calls'],
  ['manageSettings', 'change settings'],
  ['pickUpHeldCalls', 'pick up held calls'],
  ['joinActiveCalls', 'join active calls'],
];

/** Each delegate with what they may do, one per line. */
export function delegatesText(delegates: unknown): string {
  if (!Array.isArray(delegates)) return '';
  return (delegates as CallDelegate[])
    .filter((d) => d && text(d.delegateUpn))
    .map((d) => {
      const rights = DELEGATE_RIGHTS.filter(([k]) => d[k] === true).map(([, w]) => w);
      return `${d.delegateUpn} (${rights.length ? rights.join(', ') : 'no permissions'})`;
    })
    .join('\n');
}

/** The validation in one short phrase: not checked, no issues, or how many of each kind. */
export function validationSummary(v: BuildRowValidation | null | undefined): string {
  if (!v || typeof v.existsInTenant !== 'boolean') return 'Not checked yet';
  const list = validationIssues(v);
  const blocking = list.filter((i) => i.severity === 'blocking').length;
  const warnings = list.filter((i) => i.severity === 'warning').length;
  const bits: string[] = [];
  if (blocking) bits.push(`${blocking} blocking`);
  if (warnings) bits.push(`${warnings} warning${warnings === 1 ? '' : 's'}`);
  return bits.length ? bits.join(', ') : 'No issues';
}

const validationOf = (r: BuildExportRow): BuildRowValidation | null => {
  const v = obj<BuildRowValidation>(r.validation);
  return v && typeof v.existsInTenant === 'boolean' ? v : null;
};

/** The columns for one tab, in the order they appear in the workbook. */
export function buildExportColumns(opts: BuildExportOptions): Column[] {
  const users = opts.kind === 'users';
  const cf = (r: BuildExportRow) => obj<CallForwardingSettings>(r.call_forwarding);
  const vm = (r: BuildExportRow) => obj<{ enabled?: boolean | null; language?: string | null }>(r.voicemail);
  const cols: Column[] = [
    { header: 'UPN', value: (r) => text(r.upn) },
    { header: 'Name', value: (r) => text(r.display_name) },
  ];
  if (!users) {
    cols.push(
      { header: 'Phone model', value: (r) => text(r.phone_model) },
      { header: 'Function', value: (r) => text(r.function) },
      { header: 'Device config profile', value: (r) => text(r.device_config_profile) },
      { header: 'MAC address', value: (r) => text(r.mac_address) },
      { header: 'Serial number', value: (r) => text(r.serial_number) },
      { header: 'Location in office', value: (r) => text(r.phone_location) },
      { header: 'LAN jack socket ID', value: (r) => text(r.lan_jack) },
    );
  }
  cols.push(
    { header: 'Phone number', value: (r) => text(r.e164) },
    { header: 'DID (not yet in inventory)', value: (r) => text(r.did) },
    { header: 'Extension', value: (r) => text(r.ext) },
    { header: 'Number type', value: (r) => numberTypeLabel(r.number_type) },
    { header: 'Revoke Enterprise Voice', value: (r) => (r.revoke_ev === true ? 'Yes' : 'No') },
    { header: 'Migration wave', value: (r) => text(r.migration_wave) },
  );
  if (opts.emergencyPlace) {
    const place = opts.emergencyPlace;
    cols.push({ header: 'Emergency location', value: (r) => place(r) });
  }
  for (const k of POLICY_KINDS) {
    cols.push({ header: k.label, value: (r) => text(obj<Record<string, unknown>>(r.policies)?.[k.key]) });
  }
  cols.push(
    { header: 'Voicemail', value: (r) => (vm(r)?.enabled === true ? 'On' : vm(r)?.enabled === false ? 'Off' : '') },
    { header: 'Voicemail language', value: (r) => voicemailLanguageLabel(vm(r)?.language) },
    { header: 'Call forwarding', value: (r) => forwardingText(cf(r)) },
    { header: 'If a call is unanswered', value: (r) => unansweredText(cf(r), vm(r)?.enabled === true) },
    { header: 'Busy on busy', value: (r) => BUSY_WORDS[cf(r)?.busyOnBusy as keyof typeof BUSY_WORDS] ?? '' },
    { header: 'Call group', value: (r) => pickupGroupText(obj<PickupGroupSettings>(r.pickup_group)) },
    { header: 'Delegates', value: (r) => delegatesText(r.delegates) },
  );
  if (users) {
    cols.push(
      { header: 'Handset needed', value: (r) => yesNo(r.requested_handset) },
      { header: 'Handset model', value: (r) => text(r.requested_handset_model) },
      { header: 'Handset installed', value: (r) => day(r.handset_installed_at) },
      { header: 'Linked to Site Data', value: (r) => (r.discovery_user_id ? 'Yes' : 'No') },
      { header: 'Site Data: requested number', value: (r) => text(r.requested_number) },
      { header: 'Site Data: caller ID', value: (r) => text(r.requested_caller_id) },
      { header: 'Site Data: voicemail', value: (r) => (r.requested_voicemail_enabled === true ? 'On' : r.requested_voicemail_enabled === false ? 'Off' : '') },
      { header: 'Site Data: voicemail language', value: (r) => voicemailLanguageLabel(r.requested_voicemail_language) },
    );
  } else {
    cols.push({ header: 'Linked to Site Data', value: (r) => (r.discovery_cap_id ? 'Yes' : 'No') });
  }
  cols.push(
    { header: 'Service requests', value: (r) => (Array.isArray(r.service_requests) ? r.service_requests.map(text).join(', ') : '') },
    { header: 'Comments', value: (r) => text(r.comments) },
    { header: 'In Teams', value: (r) => yesNo(validationOf(r)?.existsInTenant) },
    { header: 'Enterprise Voice in Teams', value: (r) => yesNo(validationOf(r)?.enterpriseVoiceEnabled) },
    { header: 'Number in Teams', value: (r) => text(validationOf(r)?.liveLineUri) },
    {
      header: 'Policies that will change',
      value: (r) =>
        (validationOf(r)?.policyMismatches ?? []).map((p) => `${p.label}: ${p.live ?? '(none)'} → ${p.target}`).join('\n'),
    },
    { header: 'Validation', value: (r) => validationSummary(validationOf(r)) },
    { header: 'Validation issues', value: (r) => validationIssues(validationOf(r)).map((i) => `${i.label}: ${i.detail}`).join('\n') },
  );
  return cols;
}

/**
 * The sheet as rows of cells, headings first. Every cell is text, so a phone number keeps its + and never turns into a
 * number in scientific notation.
 */
export function buildExportSheet(rows: BuildExportRow[], opts: BuildExportOptions): string[][] {
  const cols = buildExportColumns(opts);
  return [cols.map((c) => c.header), ...rows.map((r) => cols.map((c) => c.value(r)))];
}

/** A width for each column (in characters) that fits its heading and its longest line, within reason. */
export function buildExportColumnWidths(sheet: string[][]): number[] {
  const widths = (sheet[0] ?? []).map((h) => h.length);
  for (const row of sheet) {
    row.forEach((cell, i) => {
      const longest = Math.max(...cell.split('\n').map((l) => l.length));
      widths[i] = Math.max(widths[i] ?? 0, longest);
    });
  }
  return widths.map((w) => Math.min(60, Math.max(8, w + 2)));
}

/** `<sitecode>-design-users-YYYY-MM-DD.xlsx` (or `-design-common-area-phones-`), in local time. */
export function buildExportFileName(sitecode: string, kind: BuildExportKind, when: Date = new Date()): string {
  // Dashes are trimmed by index, not with /-+$/: that pattern is slow on a long run of dashes (CodeQL js/polynomial-redos).
  const dashed = sitecode.slice(0, 100).replace(/[^A-Za-z0-9_-]+/g, '-');
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === '-') start++;
  while (end > start && dashed[end - 1] === '-') end--;
  const safe = dashed.slice(start, end) || 'site';
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
  return `${safe}-design-${kind === 'users' ? 'users' : 'common-area-phones'}-${date}.xlsx`;
}
