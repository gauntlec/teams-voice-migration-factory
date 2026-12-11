import type { AutoAttendantCallableEntity, AutoAttendantCallFlow, BuildAutoAttendantRow, BuildCallQueueRow, CallQueueActionSettings } from './deployment';
import type { ValidationIssue } from './validation-issues';

/**
 * Shared voicemail destinations in Design & Build that have no Microsoft 365 group chosen yet. Site Data can name a group that
 * doesn't exist (Voxshift never makes groups), and without a group the call can't be sent anywhere: a live deployment leaves the
 * auto attendant out, and a call queue's action won't deploy correctly. Each gap becomes a Validation issue (see siteIssues).
 */
export interface VoicemailGroupGap {
  /** where the destination is, in words: "After hours", "Business hours, key 2", "When nobody is available" */
  where: string;
  /** the group Site Data asked for, when it gave a name */
  groupName?: string;
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function entityGap(entity: AutoAttendantCallableEntity | null | undefined, where: string): VoicemailGroupGap | null {
  if (entity?.kind !== 'shared_voicemail' || (entity.groupId && GUID_RE.test(entity.groupId))) return null;
  const groupName = entity.groupName?.trim();
  return { where, ...(groupName ? { groupName } : {}) };
}

function flowGaps(cf: AutoAttendantCallFlow | null | undefined, label: string): VoicemailGroupGap[] {
  const out: VoicemailGroupGap[] = [];
  for (const opt of cf?.menu.options ?? []) {
    if (opt.action !== 'TransferCallToTarget') continue;
    // 'Automatic' is a flow that sends every call straight on, with no menu: name it by the flow alone.
    const gap = entityGap(opt.target, opt.dtmf === 'Automatic' ? label : `${label}, key ${opt.dtmf.replace(/^Tone/, '')}`);
    if (gap) out.push(gap);
  }
  return out;
}

/** Every shared voicemail destination on an auto attendant with no group chosen: the operator, then each call flow in order. */
export function autoAttendantVoicemailGaps(row: Pick<BuildAutoAttendantRow, 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows'>): VoicemailGroupGap[] {
  const out: VoicemailGroupGap[] = [];
  const operator = entityGap(row.operator, 'The operator');
  if (operator) out.push(operator);
  out.push(...flowGaps(row.default_call_flow, 'Business hours'));
  out.push(...flowGaps(row.after_hours_call_flow, 'After hours'));
  for (const h of row.holiday_call_flows ?? []) out.push(...flowGaps(h.callFlow, `Holiday "${h.name}"`));
  return out;
}

/** Every call queue action that sends calls to shared voicemail with no group chosen. Names match the Site Data wizard's questions. */
export function callQueueVoicemailGaps(row: Pick<BuildCallQueueRow, 'overflow' | 'timeout' | 'no_agent_action'>): VoicemailGroupGap[] {
  const out: VoicemailGroupGap[] = [];
  const check = (a: CallQueueActionSettings | null | undefined, where: string) => {
    if (a?.action !== 'SharedVoicemail') return;
    const target = a.target?.trim();
    if (target && GUID_RE.test(target)) return;
    const groupName = a.groupName?.trim();
    out.push({ where, ...(groupName ? { groupName } : {}) });
  };
  check(row.overflow, 'When too many calls are waiting');
  check(row.timeout, 'When someone waits too long');
  check(row.no_agent_action, 'When nobody is available');
  return out;
}

/** The Validation issue for one gap, in the words the Validation issues tab, the issues email and the handover pack use. */
export function voicemailGroupIssue(gap: VoicemailGroupGap, on: 'auto-attendant' | 'call-queue'): ValidationIssue {
  const ask = gap.groupName
    ? `Site Data asked for the group "${gap.groupName}": make it in Microsoft 365 if it doesn't exist yet, then choose it here.`
    : 'Choose the Microsoft 365 group here.';
  const effect = on === 'auto-attendant' ? 'A live deployment leaves this auto attendant out until then.' : "This queue won't deploy correctly until then.";
  return {
    code: 'voicemail_group_missing',
    severity: 'warning',
    label: gap.groupName ? 'Voicemail group to make' : 'No voicemail group',
    detail: `${gap.where} sends calls to shared voicemail, but no Microsoft 365 group is chosen. ${ask} ${effect}`,
  };
}

/** One place a voice app sends calls to a shared voicemail group: by the group's id when one is chosen, else the name Site Data asked for. */
export interface VoicemailGroupUse {
  /** the group's object id (lower case), when a group is chosen */
  groupId?: string;
  /** the group Site Data asked for, when none is chosen yet */
  groupName?: string;
  /** the voice app and where in it: "Main number: after hours" */
  usedBy: string;
}

function entityUse(entity: AutoAttendantCallableEntity | null | undefined, usedBy: string): VoicemailGroupUse | null {
  if (entity?.kind !== 'shared_voicemail') return null;
  if (entity.groupId && GUID_RE.test(entity.groupId)) return { groupId: entity.groupId.toLowerCase(), usedBy };
  const groupName = entity.groupName?.trim();
  return groupName ? { groupName, usedBy } : null;
}

/**
 * Every shared voicemail group the voice apps use, one entry per place: an auto attendant's operator and menu options in each call flow, and a
 * call queue's overflow, timeout and no-agent actions. The handover pack lists the groups from this, so a group shows up because a voice app
 * really sends calls to it.
 */
export function voicemailGroupUses(
  autoAttendants: (Pick<BuildAutoAttendantRow, 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows'> & { name: string })[],
  callQueues: (Pick<BuildCallQueueRow, 'overflow' | 'timeout' | 'no_agent_action'> & { name: string })[],
): VoicemailGroupUse[] {
  const out: VoicemailGroupUse[] = [];
  const push = (u: VoicemailGroupUse | null) => {
    if (u) out.push(u);
  };
  for (const aa of autoAttendants) {
    push(entityUse(aa.operator, `${aa.name}: the operator`));
    const flow = (cf: AutoAttendantCallFlow | null | undefined, label: string) => {
      for (const opt of cf?.menu.options ?? []) {
        if (opt.action !== 'TransferCallToTarget') continue;
        push(entityUse(opt.target, opt.dtmf === 'Automatic' ? `${aa.name}: ${label}` : `${aa.name}: ${label}, key ${opt.dtmf.replace(/^Tone/, '')}`));
      }
    };
    flow(aa.default_call_flow, 'business hours');
    flow(aa.after_hours_call_flow, 'after hours');
    for (const h of aa.holiday_call_flows ?? []) flow(h.callFlow, `holiday "${h.name}"`);
  }
  for (const cq of callQueues) {
    const action = (a: CallQueueActionSettings | null | undefined, label: string) => {
      if (a?.action !== 'SharedVoicemail') return;
      const target = a.target?.trim();
      if (target && GUID_RE.test(target)) out.push({ groupId: target.toLowerCase(), usedBy: `${cq.name}: ${label}` });
      else if (a.groupName?.trim()) out.push({ groupName: a.groupName.trim(), usedBy: `${cq.name}: ${label}` });
    };
    action(cq.overflow, 'too many calls waiting');
    action(cq.timeout, 'waited too long');
    action(cq.no_agent_action, 'nobody available');
  }
  return out;
}
