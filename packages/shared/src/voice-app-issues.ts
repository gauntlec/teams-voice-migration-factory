import { externalNumberProblem, suggestInternationalNumber } from './deployment';
import type { AutoAttendantCallableEntity, AutoAttendantCallFlow, BuildAutoAttendantRow, BuildCallQueueRow, CallQueueActionSettings } from './deployment';
import { callQueueGroupIssue, callQueueLanguageIssue, type ValidationIssue } from './validation-issues';
import { autoAttendantVoicemailGaps, callQueueVoicemailGaps, voicemailGroupIssue } from './voicemail-groups';

/**
 * Validation issues on auto attendants and call queues, worked out from the design alone (nothing in Teams is read). These are the
 * voice app problems the deployment preview already knew about, listed in Design & Build so they are seen before deploying.
 *
 * `autoAttendantIssues` and `callQueueIssues` are the one list: the Validation issues tab (siteIssues) shows each issue they return,
 * and the site list counts a voice app with any of them (siteRollup), so the two can never disagree.
 *
 * Every issue here is a `warning`: the voice app still deploys (a `blocking` issue means a deployment leaves the row out, and these
 * are not left out). Like every warning, each one counts on the site list, so the site is not shown as Validated until it is fixed.
 */

type AaRow = Pick<BuildAutoAttendantRow, 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows' | 'schedule'>;
type CqRow = Pick<BuildCallQueueRow, 'overflow' | 'timeout' | 'no_agent_action' | 'language_id' | 'distribution_lists'> & { agents?: unknown };

/** The call queue's three "what happens when" settings, named as the Site Data wizard asks them (as voicemail-groups.ts does). */
const CQ_ACTIONS = [
  ['overflow', 'When too many calls are waiting'],
  ['timeout', 'When someone waits too long'],
  ['no_agent_action', 'When nobody is available'],
] as const;

const quoteList = (items: string[]) => (items.length === 1 ? `"${items[0]}" is` : `${items.slice(0, -1).map((i) => `"${i}"`).join(', ')} and "${items[items.length - 1]}" are`);

/** True when a call flow can only end the call: no key does anything else, and there is no name search. An empty menu hangs up too. */
function onlyHangsUp(cf: AutoAttendantCallFlow | null | undefined): boolean {
  if (!cf) return false;
  const menu = cf.menu;
  if (menu?.enableDialByName || menu?.directorySearchMethod) return false;
  // Teams refuses an empty menu, so deployment sends "hang up straight away" in its place (effectiveMenuOptions in deployment.ts)
  return (menu?.options ?? []).every((o) => o.action === 'DisconnectCall');
}

/**
 * An auto attendant whose business hours only hang up: every caller is cut off, at most after hearing the greeting. Null when business
 * hours send calls somewhere (or are not designed yet: then nothing deploys at all, which the deployment preview says).
 */
export function autoAttendantHangsUpIssue(row: Pick<AaRow, 'default_call_flow'>): ValidationIssue | null {
  if (!onlyHangsUp(row.default_call_flow)) return null;
  const greeting = (row.default_call_flow?.greetings ?? []).length > 0;
  return {
    code: 'auto_attendant_hangs_up',
    severity: 'warning',
    label: 'Every call hangs up',
    detail: `In business hours this auto attendant only hangs up, so every caller is cut off${greeting ? ' after the greeting' : ''}. Choose where business-hours calls go: a person, a call queue, the operator or a menu.`,
  };
}

/** True when a menu option has nowhere to send the call. A shared voicemail with no group is voicemail_group_missing's issue, not this one. */
function goesNowhere(target: AutoAttendantCallableEntity | undefined): boolean {
  if (!target) return true;
  if (target.kind === 'external') return !target.number?.trim();
  if (target.kind === 'user') return !target.upn?.trim();
  if (target.kind === 'auto_attendant' || target.kind === 'call_queue') return !target.buildId && !target.liveId;
  return false;
}

/**
 * An auto attendant with business hours but no after-hours destination: the hours are set and there is no after-hours call flow (so
 * Teams is not given the hours and treats every call as business hours), or the after-hours flow hangs up without a word, or one of its
 * keys has nowhere to send the call. Null when after hours is fine, or the attendant is open all the time (no hours set).
 */
export function autoAttendantAfterHoursIssue(row: Pick<AaRow, 'operator' | 'after_hours_call_flow' | 'schedule'>): ValidationIssue | null {
  if (!row.schedule) return null;
  const issue = (detail: string): ValidationIssue => ({ code: 'auto_attendant_after_hours_missing', severity: 'warning', label: 'No after-hours destination', detail });
  const cf = row.after_hours_call_flow;
  if (!cf) {
    return issue('Business hours are set, but nothing says what happens after hours, so the hours are not sent to Teams and calls are handled the same way day and night. Choose where after-hours calls go.');
  }
  if (onlyHangsUp(cf) && !(cf.greetings ?? []).length) {
    return issue('After hours, callers are cut off without hearing anything: there is no message and nowhere to send the call. Choose where after-hours calls go, or add a message to play before hanging up.');
  }
  const nowhere: string[] = [];
  let toMissingOperator = false;
  for (const opt of cf.menu?.options ?? []) {
    const where = opt.dtmf === 'Automatic' ? 'After hours' : `After hours, key ${opt.dtmf.replace(/^Tone/, '')}`;
    if (opt.action === 'TransferCallToTarget' && goesNowhere(opt.target)) nowhere.push(where);
    if (opt.action === 'TransferCallToOperator' && !row.operator) {
      nowhere.push(where);
      toMissingOperator = true;
    }
  }
  if (!nowhere.length) return null;
  const list = nowhere.length === 1 ? `${nowhere[0]} has` : `${nowhere.slice(0, -1).join('; ')} and ${nowhere[nowhere.length - 1]} have`;
  return issue(`${list} nowhere to send the call${toMissingOperator ? ' (calls to the operator need an operator, and none is set)' : ''}. Choose where those calls go.`);
}

/** The phrase every outside-number issue uses, with the '+' form when it can only be that number. */
function outsideNumberIssue(where: string, number: string): ValidationIssue | null {
  const problem = externalNumberProblem(number);
  if (!problem) return null;
  const suggestion = suggestInternationalNumber(number);
  return {
    code: 'outside_number_format',
    severity: 'warning',
    label: "Number without '+'",
    detail: `${where} sends calls to an outside number, but ${problem}, or Teams may not reach it.${suggestion ? ` It is probably ${suggestion}.` : ''}`,
  };
}

/** Every outside number on an auto attendant that is not in international form: the operator, then each call flow's keys in order. */
export function autoAttendantOutsideNumberIssues(row: Pick<AaRow, 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows'>): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const check = (entity: AutoAttendantCallableEntity | null | undefined, where: string) => {
    if (entity?.kind !== 'external' || !entity.number?.trim()) return;
    const issue = outsideNumberIssue(where, entity.number);
    if (issue) out.push(issue);
  };
  const checkFlow = (cf: AutoAttendantCallFlow | null | undefined, label: string) => {
    for (const opt of cf?.menu?.options ?? []) if (opt.action === 'TransferCallToTarget') check(opt.target, opt.dtmf === 'Automatic' ? label : `${label}, key ${opt.dtmf.replace(/^Tone/, '')}`);
  };
  check(row.operator, 'The operator');
  checkFlow(row.default_call_flow, 'Business hours');
  checkFlow(row.after_hours_call_flow, 'After hours');
  for (const h of row.holiday_call_flows ?? []) checkFlow(h.callFlow, `Holiday "${h.name}"`);
  return out;
}

/**
 * True when the queue has nobody to answer it: no people as agents and an empty agent group list. Groups that Voxshift doesn't manage
 * (`distribution_lists` null: never read from Teams or chosen here) are unknown, not none, so such a queue is never flagged.
 */
function hasNoAgents(row: Pick<CqRow, 'agents' | 'distribution_lists'>): boolean {
  if (!Array.isArray(row.distribution_lists)) return false;
  const people = Array.isArray(row.agents) ? row.agents.filter((a) => typeof a === 'string' && a.trim()) : [];
  const groups = row.distribution_lists.filter((g) => typeof g === 'string' && g.trim());
  return !people.length && !groups.length;
}

/** The "what happens when" settings that hang up. */
function hangUpSettings(row: Pick<CqRow, 'overflow' | 'timeout' | 'no_agent_action'>): string[] {
  return CQ_ACTIONS.filter(([key]) => {
    const action = (row[key] as CallQueueActionSettings | null | undefined)?.action;
    return action === 'Disconnect' || action === 'DisconnectWithBusy';
  }).map(([, where]) => where);
}

/**
 * A call queue with no agents and no agent group, where one of its "what happens when" settings hangs up: callers are cut off. Null
 * otherwise. When this applies, callQueueNoAgentsIssue says nothing, so the queue gets one line, not two.
 */
export function callQueueHangsUpIssue(row: Pick<CqRow, 'agents' | 'distribution_lists' | 'overflow' | 'timeout' | 'no_agent_action'>): ValidationIssue | null {
  if (!hasNoAgents(row)) return null;
  const hangUps = hangUpSettings(row);
  if (!hangUps.length) return null;
  return {
    code: 'call_queue_hangs_up',
    severity: 'warning',
    label: 'Callers hung up',
    detail: `This call queue has no agents and no agent group, and ${quoteList(hangUps)} set to hang up, so callers are cut off. Add agents or an agent group, or send those calls somewhere else.`,
  };
}

/** A call queue with no agents and no agent group: nobody can answer it. Null when it has either (or when callQueueHangsUpIssue applies). */
export function callQueueNoAgentsIssue(row: Pick<CqRow, 'agents' | 'distribution_lists' | 'overflow' | 'timeout' | 'no_agent_action'>): ValidationIssue | null {
  if (!hasNoAgents(row) || hangUpSettings(row).length) return null;
  return {
    code: 'call_queue_no_agents',
    severity: 'warning',
    label: 'No agents',
    detail: 'This call queue has no agents and no agent group, so nobody can answer it: every call goes to what happens when nobody is available, or waits until it times out. Add agents or an agent group.',
  };
}

/** Every call queue "Forward" to an outside number that is not in international form. A person or a voice app is not checked here. */
export function callQueueOutsideNumberIssues(row: Pick<CqRow, 'overflow' | 'timeout' | 'no_agent_action'>): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  for (const [key, where] of CQ_ACTIONS) {
    const a = row[key] as CallQueueActionSettings | null | undefined;
    const target = a?.target?.trim();
    // only a phone number: a UPN or an id is a person or a voice app (the same test callQueueRowWarnings uses)
    if (a?.action !== 'Forward' || !target || !(/^tel:/i.test(target) || /^\+?[\d\s().-]+$/.test(target))) continue;
    const issue = outsideNumberIssue(where, target);
    if (issue) out.push(issue);
  }
  return out;
}

/** Every validation issue on one auto attendant, from its design. The one list siteIssues shows and the site list counts. */
export function autoAttendantIssues(row: AaRow): ValidationIssue[] {
  return [
    autoAttendantHangsUpIssue(row),
    autoAttendantAfterHoursIssue(row),
    ...autoAttendantVoicemailGaps(row).map((gap) => voicemailGroupIssue(gap, 'auto-attendant')),
    ...autoAttendantOutsideNumberIssues(row),
  ].filter((i): i is ValidationIssue => !!i);
}

/**
 * Every validation issue on one call queue, from its design. `knownGroupIds` as callQueueGroupIssue takes it. The one list siteIssues
 * shows and the site list counts.
 */
export function callQueueIssues(row: CqRow, knownGroupIds: Set<string> | undefined): ValidationIssue[] {
  return [
    callQueueHangsUpIssue(row),
    callQueueNoAgentsIssue(row),
    ...callQueueVoicemailGaps(row).map((gap) => voicemailGroupIssue(gap, 'call-queue')),
    callQueueLanguageIssue(row),
    callQueueGroupIssue(row, knownGroupIds),
    ...callQueueOutsideNumberIssues(row),
  ].filter((i): i is ValidationIssue => !!i);
}
