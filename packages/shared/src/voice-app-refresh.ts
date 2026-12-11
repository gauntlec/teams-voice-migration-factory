import { formatWeeklyHours } from './call-flow-graph';
import type {
  AutoAttendantCallableEntity,
  AutoAttendantCallFlow,
  AutoAttendantHolidayCallFlow,
  AutoAttendantMenuOption,
  AutoAttendantPrompt,
  AutoAttendantSchedule,
  BuildAutoAttendantRow,
  BuildCallQueueRow,
  CallQueueActionSettings,
} from './deployment';

/**
 * What "Refresh from Teams" changed on a Design & Build auto attendant or call queue: each setting whose saved value is different
 * after the refresh, with the value before and after in plain words. Shown in a dialog after the refresh and kept in the audit
 * entry (build.voice_app_refreshed), so a refresh is never a silent overwrite. docs/DEPLOYMENT.md ("Voice apps: what they need, and Refresh from Teams").
 */
export interface VoiceAppFieldChange {
  field: string;
  before: string;
  after: string;
}

/** Names for the things a setting points at by id, so a change reads "Sales queue", not an id. */
export interface VoiceAppRefreshNames {
  /** Design & Build auto attendant / call queue row id -> its name */
  voiceApps?: Map<string, string>;
  /** Microsoft 365 group id (lower case) -> its name */
  groups?: Map<string, string>;
}

export type AutoAttendantRefreshFields = Pick<
  BuildAutoAttendantRow,
  | 'language_id'
  | 'time_zone_id'
  | 'voice_id'
  | 'voice_response_enabled'
  | 'operator'
  | 'default_call_flow'
  | 'after_hours_call_flow'
  | 'holiday_call_flows'
  | 'schedule'
  | 'authorized_users'
  | 'hide_authorized_users'
  | 'user_name_extension'
>;

export type CallQueueRefreshFields = Pick<
  BuildCallQueueRow,
  | 'language_id'
  | 'routing_method'
  | 'agent_alert_time'
  | 'presence_based_routing'
  | 'agents'
  | 'distribution_lists'
  | 'overflow'
  | 'timeout'
  | 'no_agent_action'
  | 'no_agent_apply_to'
  | 'authorized_users'
  | 'hide_authorized_users'
  | 'voicemail_triage_template_id'
>;

const NOT_SET = 'Not set';
/** Long values are cut so a dialog or an audit entry stays readable. */
const MAX_TEXT = 300;
const cut = (v: string) => (v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT - 1)}…` : v);
const blank = (v: unknown) => v === null || v === undefined || v === '';
const shown = (v: string | number | boolean | null | undefined): string => (blank(v) ? NOT_SET : typeof v === 'boolean' ? (v ? 'On' : 'Off') : String(v));

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      // inside a setting, an unset flag or an empty list is the same as one left out
      if (!blank(v) && v !== false && !(Array.isArray(v) && v.length === 0)) out[key] = canonical(v);
    }
    return out;
  }
  return value;
}
const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));

/** A list compared as a set (Teams returns people and groups in its own order), shown as names. */
function listChange(field: string, before: string[] | null | undefined, after: string[] | null | undefined, name: (v: string) => string = (v) => v): VoiceAppFieldChange | null {
  const norm = (l: string[] | null | undefined) => (l == null ? null : [...new Set(l.map((v) => v.trim().toLowerCase()))].sort());
  if (same(norm(before), norm(after))) return null;
  const text = (l: string[] | null | undefined) => (l == null ? NOT_SET : l.length ? l.map(name).join(', ') : 'None');
  return { field, before: text(before), after: text(after) };
}

const said = (prompts: AutoAttendantPrompt[] | undefined): string => {
  const parts = (prompts ?? []).map((p) => (p.type === 'AudioFile' ? 'An audio file' : p.text?.trim() ? `"${p.text.trim()}"` : null)).filter((v): v is string => !!v);
  return parts.length ? parts.join(' ') : 'None';
};
const keyName = (dtmf: string) => (dtmf === 'Automatic' ? 'no key pressed' : `key ${dtmf.replace(/^Tone/, '')}`);

function targetText(t: AutoAttendantCallableEntity | null | undefined, names: VoiceAppRefreshNames): string {
  if (!t) return 'None';
  switch (t.kind) {
    case 'auto_attendant':
    case 'call_queue': {
      const what = t.kind === 'call_queue' ? 'call queue' : 'auto attendant';
      const name = t.buildId ? names.voiceApps?.get(t.buildId) : undefined;
      if (name) return `${name} (${what})`;
      return t.liveId ? `A ${what} not on this site (${t.liveId})` : `A ${what}`;
    }
    case 'user':
      return t.upn ?? 'A person';
    case 'external':
      return (t.number ?? 'An outside number').replace(/^tel:/i, '');
    case 'voicemail':
      return `Voicemail of ${t.upn ?? 'a person'}`;
    case 'shared_voicemail': {
      const id = t.groupId?.trim();
      if (id) return `Shared voicemail (${names.groups?.get(id.toLowerCase()) ?? id})`;
      return t.groupName?.trim() ? `Shared voicemail (group to make: ${t.groupName.trim()})` : 'Shared voicemail (no group chosen)';
    }
    default:
      return 'Another destination';
  }
}

function optionText(o: AutoAttendantMenuOption | undefined, names: VoiceAppRefreshNames): string {
  if (!o) return 'No option';
  const does =
    o.action === 'TransferCallToTarget' ? `Transfer to ${targetText(o.target, names)}` :
    o.action === 'TransferCallToOperator' ? 'Transfer to the operator' :
    o.action === 'Announcement' ? `Announcement: ${said(o.prompt ? [o.prompt] : [])}` : 'Disconnect';
  return `${does}${o.voiceResponse?.trim() ? `, or say "${o.voiceResponse.trim()}"` : ''}`;
}

function flowSummary(cf: AutoAttendantCallFlow | null | undefined, names: VoiceAppRefreshNames): string {
  if (!cf) return 'None';
  const options = [...cf.menu.options].sort((a, b) => a.dtmf.localeCompare(b.dtmf)).map((o) => `${keyName(o.dtmf)}: ${optionText(o, names)}`);
  return [`Greeting ${said(cf.greetings)}`, options.length ? options.join('; ') : 'No menu options'].join('. ');
}

/** Each part of a call flow that changed: greeting, menu prompt, dial by name, and each key. */
function flowChanges(label: string, a: AutoAttendantCallFlow | null | undefined, b: AutoAttendantCallFlow | null | undefined, names: VoiceAppRefreshNames): VoiceAppFieldChange[] {
  if (same(a, b)) return [];
  if (!a || !b) return [{ field: label, before: flowSummary(a, names), after: flowSummary(b, names) }];
  const out: VoiceAppFieldChange[] = [];
  if (!same(a.greetings, b.greetings)) out.push({ field: `${label}: greeting`, before: said(a.greetings), after: said(b.greetings) });
  if (!same(a.menu.prompts ?? [], b.menu.prompts ?? [])) out.push({ field: `${label}: menu prompt`, before: said(a.menu.prompts), after: said(b.menu.prompts) });
  if (!!a.menu.enableDialByName !== !!b.menu.enableDialByName) out.push({ field: `${label}: dial by name`, before: shown(!!a.menu.enableDialByName), after: shown(!!b.menu.enableDialByName) });
  if ((a.menu.directorySearchMethod ?? null) !== (b.menu.directorySearchMethod ?? null)) out.push({ field: `${label}: directory search`, before: shown(a.menu.directorySearchMethod), after: shown(b.menu.directorySearchMethod) });
  for (const dtmf of [...new Set([...a.menu.options, ...b.menu.options].map((o) => o.dtmf))].sort()) {
    const x = a.menu.options.find((o) => o.dtmf === dtmf);
    const y = b.menu.options.find((o) => o.dtmf === dtmf);
    if (!same(x, y)) out.push({ field: `${label}: ${keyName(dtmf)}`, before: optionText(x, names), after: optionText(y, names) });
  }
  // Something changed that has no words of its own (an audio file swapped, say): say the flow changed.
  return out.length ? out : [{ field: label, before: flowSummary(a, names), after: flowSummary(b, names) }];
}

function scheduleText(s: AutoAttendantSchedule | null | undefined): string {
  if (!s) return 'None';
  if (s.type === 'fixed' || !s.weekly) {
    const ranges = s.fixed?.ranges ?? [];
    return ranges.length ? ranges.map((r) => (r.end && r.end !== r.start ? `${r.start} to ${r.end}` : r.start)).join(', ') : 'No dates';
  }
  return formatWeeklyHours(s.weekly).join('; ').replace('Closed during:;', 'Closed during:');
}

function holidayChanges(a: AutoAttendantHolidayCallFlow[] | null | undefined, b: AutoAttendantHolidayCallFlow[] | null | undefined, names: VoiceAppRefreshNames): VoiceAppFieldChange[] {
  const before = a ?? [];
  const after = b ?? [];
  if (same(before, after)) return [];
  const byName = (l: AutoAttendantHolidayCallFlow[]) => new Map(l.map((h) => [h.name.trim().toLowerCase(), h]));
  const x = byName(before);
  const y = byName(after);
  const out: VoiceAppFieldChange[] = [];
  const beforeNames = before.map((h) => h.name).sort();
  const afterNames = after.map((h) => h.name).sort();
  if (!same(beforeNames.map((n) => n.toLowerCase()), afterNames.map((n) => n.toLowerCase()))) {
    out.push({ field: 'Holidays', before: beforeNames.length ? beforeNames.join(', ') : 'None', after: afterNames.length ? afterNames.join(', ') : 'None' });
  }
  for (const [key, h] of x) {
    const other = y.get(key);
    if (!other) continue;
    out.push(...flowChanges(`Holiday "${h.name}"`, h.callFlow, other.callFlow, names));
    if (!same(h.schedule, other.schedule)) out.push({ field: `Holiday "${h.name}": dates`, before: scheduleText(h.schedule), after: scheduleText(other.schedule) });
  }
  return out;
}

function push(out: VoiceAppFieldChange[], field: string, a: unknown, b: unknown, text: (v: never) => string = (v) => shown(v as never)) {
  if (!same(a, b)) out.push({ field, before: text(a as never), after: text(b as never) });
}

/** What changed on an auto attendant: the row's settings before and after the refresh. */
export function autoAttendantRefreshChanges(before: AutoAttendantRefreshFields, after: AutoAttendantRefreshFields, names: VoiceAppRefreshNames = {}): VoiceAppFieldChange[] {
  const out: VoiceAppFieldChange[] = [];
  push(out, 'Language', before.language_id, after.language_id);
  push(out, 'Time zone', before.time_zone_id, after.time_zone_id);
  push(out, 'Voice', before.voice_id, after.voice_id);
  if (!!before.voice_response_enabled !== !!after.voice_response_enabled) out.push({ field: 'Voice response', before: shown(!!before.voice_response_enabled), after: shown(!!after.voice_response_enabled) });
  push(out, 'Operator', before.operator, after.operator, (v: AutoAttendantCallableEntity | null) => targetText(v, names));
  push(out, 'Business hours', before.schedule, after.schedule, (v: AutoAttendantSchedule | null) => scheduleText(v));
  out.push(...flowChanges('Business hours call flow', before.default_call_flow, after.default_call_flow, names));
  out.push(...flowChanges('After hours call flow', before.after_hours_call_flow, after.after_hours_call_flow, names));
  out.push(...holidayChanges(before.holiday_call_flows, after.holiday_call_flows, names));
  const c1 = listChange('Authorised users', before.authorized_users, after.authorized_users);
  if (c1) out.push(c1);
  const c2 = listChange('Hidden authorised users', before.hide_authorized_users, after.hide_authorized_users);
  if (c2) out.push(c2);
  push(out, 'Dial-by-name extension', before.user_name_extension, after.user_name_extension);
  return out.map((c) => ({ field: c.field, before: cut(c.before), after: cut(c.after) }));
}

const ACTION_WORDS: Record<string, string> = {
  Disconnect: 'Disconnect',
  DisconnectWithBusy: 'Disconnect with a busy tone',
  Forward: 'Redirect',
  Voicemail: 'Voicemail of a person',
  SharedVoicemail: 'Shared voicemail',
  Queue: 'Keep the call in the queue',
};

function actionText(a: CallQueueActionSettings | null | undefined, unit: 'calls' | 'seconds' | null, names: VoiceAppRefreshNames): string {
  if (!a?.action) return NOT_SET;
  const parts: string[] = [ACTION_WORDS[a.action] ?? a.action];
  const target = a.target?.trim();
  if (a.action === 'SharedVoicemail') {
    parts[0] = targetText({ kind: 'shared_voicemail', ...(target ? { groupId: target } : {}), ...(a.groupName ? { groupName: a.groupName } : {}) }, names);
  } else if (target) {
    parts.push(`to ${target.replace(/^tel:/i, '')}`);
  }
  if (unit && a.threshold != null) parts.push(`after ${a.threshold} ${unit}`);
  if (a.priority != null) parts.push(`priority ${a.priority}`);
  if (a.redirectPrompt?.trim()) parts.push(`saying "${a.redirectPrompt.trim()}"`);
  if (a.redirectAudio) parts.push(`playing ${a.redirectAudio.filename}`);
  return parts.join(' ');
}

/** What changed on a call queue: the row's settings before and after the refresh. */
export function callQueueRefreshChanges(before: CallQueueRefreshFields, after: CallQueueRefreshFields, names: VoiceAppRefreshNames = {}): VoiceAppFieldChange[] {
  const out: VoiceAppFieldChange[] = [];
  push(out, 'Language', before.language_id, after.language_id);
  push(out, 'Routing method', before.routing_method, after.routing_method);
  push(out, 'Agent alert time', before.agent_alert_time, after.agent_alert_time, (v: number | null) => (v == null ? NOT_SET : `${v} seconds`));
  if (!!before.presence_based_routing !== !!after.presence_based_routing) out.push({ field: 'Presence-based routing', before: shown(!!before.presence_based_routing), after: shown(!!after.presence_based_routing) });
  const agents = listChange('Agents', before.agents ?? [], after.agents ?? []);
  if (agents) out.push(agents);
  const groups = listChange('Agent groups', before.distribution_lists, after.distribution_lists, (id) => names.groups?.get(id.toLowerCase()) ?? id);
  if (groups) out.push(groups);
  push(out, 'When too many calls are waiting', before.overflow, after.overflow, (v: CallQueueActionSettings | null) => actionText(v, 'calls', names));
  push(out, 'When someone waits too long', before.timeout, after.timeout, (v: CallQueueActionSettings | null) => actionText(v, 'seconds', names));
  push(out, 'When nobody is available', before.no_agent_action, after.no_agent_action, (v: CallQueueActionSettings | null) => actionText(v, null, names));
  push(out, 'Nobody available applies to', before.no_agent_apply_to, after.no_agent_apply_to, (v: string | null) => (v === 'AllCalls' ? 'All calls' : v === 'NewCalls' ? 'New calls' : NOT_SET));
  const c1 = listChange('Authorised users', before.authorized_users, after.authorized_users);
  if (c1) out.push(c1);
  const c2 = listChange('Hidden authorised users', before.hide_authorized_users, after.hide_authorized_users);
  if (c2) out.push(c2);
  push(out, 'Voicemail triage template', before.voicemail_triage_template_id, after.voicemail_triage_template_id);
  return out.map((c) => ({ field: c.field, before: cut(c.before), after: cut(c.after) }));
}

/** One voice app's refresh: what changed, or why it was not refreshed. */
export interface VoiceAppRefreshResult {
  kind: 'auto_attendant' | 'call_queue';
  rowId: string;
  name: string;
  refreshed: boolean;
  /** why it was not refreshed */
  reason?: string;
  changes: VoiceAppFieldChange[];
}
