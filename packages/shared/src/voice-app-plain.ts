import { formatWeeklyHours } from './call-flow-graph';
import {
  effectiveMenuOptions,
  type AutoAttendantCallableEntity,
  type AutoAttendantCallFlow,
  type AutoAttendantMenuOption,
  type BuildAutoAttendantRow,
  type BuildCallQueueRow,
  type CallQueueActionSettings,
} from './deployment';

/**
 * Plain-language lines for the deployment preview: what callers will meet once a designed auto attendant or call queue is deployed,
 * such as "Every call: hang up" or "Business hours: menu — 1: transfer to call queue Sales". Built from the design row (the same data
 * the PowerShell is planned from), so an engineer can check where calls go without reading the script. See docs/DEPLOYMENT.md.
 */

/** Names the lines use in place of ids. Anything not found is described without its name. */
export interface VoiceAppPlainNames {
  /** `call_queue:<build id>` / `auto_attendant:<build id>` -> name (AutoAttendantTargetNames) */
  voiceApps?: ReadonlyMap<string, string>;
  /** Microsoft 365 group object id (lower case) -> display name, from Discovery's group list */
  groups?: ReadonlyMap<string, string>;
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function groupText(id: string | null | undefined, pendingName: string | null | undefined, names: VoiceAppPlainNames): string {
  const name = id ? names.groups?.get(id.trim().toLowerCase()) : undefined;
  if (name) return `group ${name}`;
  if (!id && pendingName?.trim()) return `group ${pendingName.trim()} (still to be made)`;
  return id ? 'a Microsoft 365 group' : 'a group not chosen yet';
}

/** Where a transfer goes, as an action: "transfer to call queue Sales", "forward to +44 20 7946 0001". */
function entityText(e: AutoAttendantCallableEntity | undefined, names: VoiceAppPlainNames): string {
  if (!e) return 'hang up (no transfer target set)';
  switch (e.kind) {
    case 'external':
      return e.number ? `forward to ${e.number.replace(/^tel:/i, '')}` : 'hang up (no phone number set)';
    case 'user':
      return e.upn ? `forward to ${e.upn}` : 'hang up (no person set)';
    case 'shared_voicemail':
      return `voicemail to ${groupText(e.groupId, e.groupName, names)}`;
    case 'voicemail':
      return 'plain voicemail, which Teams has no command for (choose Shared Voicemail)';
    case 'call_queue':
    case 'auto_attendant': {
      const label = e.kind === 'call_queue' ? 'call queue' : 'auto attendant';
      const name = e.buildId ? names.voiceApps?.get(`${e.kind}:${e.buildId}`) : undefined;
      if (name) return `transfer to ${label} ${name}`;
      return e.liveId && !e.buildId ? `transfer to a ${label} already in Teams` : `transfer to a ${label}`;
    }
  }
}

/** What one menu option does, as it is sent to Teams (a transfer with no target, or an announcement with no text, hangs up). */
function optionText(o: AutoAttendantMenuOption, operator: AutoAttendantCallableEntity | null | undefined, names: VoiceAppPlainNames): string {
  if (o.action === 'TransferCallToTarget') return entityText(o.target, names);
  if (o.action === 'TransferCallToOperator') return operator ? `transfer to the operator (${entityText(operator, names).replace(/^(transfer|forward) to /, '')})` : 'transfer to the operator (none set)';
  if (o.action === 'Announcement') return o.prompt?.type === 'Text' && o.prompt.text ? 'play an announcement' : 'hang up (announcement has no text)';
  return 'hang up';
}

/** True when an option ends the call: hang up, or a transfer or announcement that is sent as a hang-up because it is incomplete. */
function optionHangsUp(o: AutoAttendantMenuOption): boolean {
  if (o.action === 'DisconnectCall') return true;
  if (o.action === 'TransferCallToTarget') return !o.target;
  if (o.action === 'Announcement') return !(o.prompt?.type === 'Text' && o.prompt.text);
  return false;
}

/** The caller is never asked anything: one option, taken straight away (Teams' "Automatic", "Redirect call" in the admin centre). */
const takesNoInput = (cf: AutoAttendantCallFlow) => {
  const options = effectiveMenuOptions(cf.menu);
  return options.length === 1 && options[0]!.dtmf === 'Automatic' && !cf.menu.enableDialByName && !cf.menu.directorySearchMethod;
};

/** True when every call through this flow is ended: no menu, and the one thing it does is hang up. */
export function callFlowHangsUpOnEveryCall(cf: AutoAttendantCallFlow | null | undefined): boolean {
  if (!cf || !takesNoInput(cf)) return false;
  return optionHangsUp(effectiveMenuOptions(cf.menu)[0]!);
}

const hasGreeting = (cf: AutoAttendantCallFlow) => cf.greetings.some((g) => (g.type === 'Text' && !!g.text?.trim()) || g.type === 'AudioFile');

function flowText(cf: AutoAttendantCallFlow, operator: AutoAttendantCallableEntity | null | undefined, names: VoiceAppPlainNames): string {
  const options = effectiveMenuOptions(cf.menu);
  if (takesNoInput(cf)) {
    const what = optionText(options[0]!, operator, names);
    return hasGreeting(cf) ? `play the greeting, then ${what}` : what;
  }
  const items = options.map((o) => `${o.dtmf === 'Automatic' ? 'no key' : o.dtmf.replace(/^Tone/, '')}: ${optionText(o, operator, names)}`);
  if (cf.menu.enableDialByName) items.push('dial by name');
  else if (cf.menu.directorySearchMethod === 'ByExtension') items.push('dial by extension');
  return `menu — ${items.join(', ')}`;
}

function hoursText(row: Pick<BuildAutoAttendantRow, 'schedule'>): string | null {
  const weekly = row.schedule?.weekly;
  if (!weekly) return null;
  const lines = formatWeeklyHours(weekly);
  return lines[0] === 'Closed during:' ? `Closed during ${lines.slice(1).join('; ')}` : lines.join('; ');
}

/** Teams only uses the after-hours flow when the attendant has both it and a schedule (planAutoAttendantRow). */
const hasAfterHours = (row: Pick<BuildAutoAttendantRow, 'after_hours_call_flow' | 'schedule'>) => !!row.after_hours_call_flow && !!row.schedule;

/** True when the attendant would hang up on every call in business hours (or at every hour, when it has no after-hours flow). */
export function autoAttendantHangsUpOnEveryCall(row: Pick<BuildAutoAttendantRow, 'default_call_flow'>): boolean {
  return callFlowHangsUpOnEveryCall(row.default_call_flow);
}

/** One line per call flow: "Every call: hang up", or "Hours: Mon–Fri 09:00–17:00", "Business hours: menu — …", "After hours: …". */
export function autoAttendantPlainSummary(
  row: Pick<BuildAutoAttendantRow, 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows' | 'schedule'>,
  names: VoiceAppPlainNames = {},
): string[] {
  if (!row.default_call_flow) return ['No business-hours call flow yet, so nothing is deployed'];
  const out: string[] = [];
  if (hasAfterHours(row)) {
    const hours = hoursText(row);
    if (hours) out.push(`Hours: ${hours}`);
    out.push(`Business hours: ${flowText(row.default_call_flow, row.operator, names)}`);
    out.push(`After hours: ${flowText(row.after_hours_call_flow!, row.operator, names)}`);
  } else {
    out.push(`${row.holiday_call_flows.length ? 'All other times' : 'Every call'}: ${flowText(row.default_call_flow, row.operator, names)}`);
  }
  for (const h of row.holiday_call_flows) out.push(`Holiday "${h.name}": ${flowText(h.callFlow, row.operator, names)}`);
  return out;
}

const ROUTING_TEXT: Record<string, string> = {
  Attendant: 'all at once',
  Serial: 'in order',
  RoundRobin: 'in turn',
  LongestIdle: 'longest idle first',
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a queue exception does with the call: "voicemail to group Sales", "forward to +44 20 7946 0001", "hang up". */
function queueActionText(a: CallQueueActionSettings, names: VoiceAppPlainNames): string {
  const target = a.target?.trim();
  switch (a.action) {
    case 'Disconnect':
      return 'hang up';
    case 'DisconnectWithBusy':
      return 'hang up with a busy tone';
    case 'Forward':
      if (!target) return 'forward (no target set)';
      return GUID_RE.test(target) ? 'forward to a person or voice app chosen by its Teams id' : `forward to ${target.replace(/^tel:/i, '')}`;
    case 'Voicemail':
      return target && !GUID_RE.test(target) ? `voicemail of ${target}` : 'personal voicemail';
    case 'SharedVoicemail':
      return `voicemail to ${groupText(target && GUID_RE.test(target) ? target : null, a.groupName, names)}`;
    case 'Queue':
      return 'keep waiting in the queue';
    default:
      return a.action ?? 'not set';
  }
}

/** One line for who answers, then one per exception that is set: too many waiting, waiting too long, no agents. */
export function callQueuePlainSummary(
  row: Pick<BuildCallQueueRow, 'agents' | 'distribution_lists' | 'routing_method' | 'overflow' | 'timeout' | 'no_agent_action'>,
  names: VoiceAppPlainNames = {},
): string[] {
  const agents = row.agents?.length ?? 0;
  const groups = row.distribution_lists?.length ?? 0;
  const who = [agents ? plural(agents, 'agent') : '', groups ? plural(groups, 'group') : ''].filter(Boolean).join(' and ');
  const how = ROUTING_TEXT[row.routing_method] ?? row.routing_method;
  const out = [who ? `Rings ${who}, ${how}` : row.distribution_lists == null ? `No agents set here (groups already in Teams are kept), ${how}` : 'No agents or groups: nobody answers'];
  if (row.overflow?.action) out.push(`Too many waiting${row.overflow.threshold != null ? ` (${row.overflow.threshold})` : ''}: ${queueActionText(row.overflow, names)}`);
  if (row.timeout?.action) out.push(`Waits longer than ${row.timeout.threshold != null ? `${row.timeout.threshold} seconds` : 'the set time'}: ${queueActionText(row.timeout, names)}`);
  if (row.no_agent_action?.action && row.no_agent_action.action !== 'Queue') out.push(`No agents signed in: ${queueActionText(row.no_agent_action, names)}`);
  return out;
}

/** Every Microsoft 365 group id the lines might name, so the caller can look their names up in one go. */
export function voiceAppPlainGroupIds(
  aas: Pick<BuildAutoAttendantRow, 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows'>[],
  cqs: Pick<BuildCallQueueRow, 'overflow' | 'timeout' | 'no_agent_action'>[],
): string[] {
  const out = new Set<string>();
  const add = (e: AutoAttendantCallableEntity | null | undefined) => {
    if (e?.kind === 'shared_voicemail' && e.groupId) out.add(e.groupId.trim().toLowerCase());
  };
  for (const aa of aas) {
    add(aa.operator);
    for (const cf of [aa.default_call_flow, aa.after_hours_call_flow, ...aa.holiday_call_flows.map((h) => h.callFlow)]) for (const o of cf?.menu.options ?? []) add(o.target);
  }
  for (const cq of cqs) {
    for (const a of [cq.overflow, cq.timeout, cq.no_agent_action]) if (a?.action === 'SharedVoicemail' && a.target && GUID_RE.test(a.target.trim())) out.add(a.target.trim().toLowerCase());
  }
  return [...out];
}
