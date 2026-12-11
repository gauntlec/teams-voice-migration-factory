import type { AutoAttendantCallableEntity, BuildAutoAttendantRow, BuildCallQueueRow, CallQueueActionSettings } from './deployment';
import { collectAutoAttendantVoiceAppRefs } from './deployment';

/**
 * What an auto attendant or call queue in Design & Build needs before it works, and whether each piece is ready: the call queues and
 * auto attendants it sends calls to, the Microsoft 365 groups its shared voicemail goes to, and its resource accounts. Shown in the
 * "Needs" column of the Auto attendants and Call queues tabs, and used to deploy a voice app together with what it needs
 * (Deploy with what it needs, and the deployment's own "included automatically" rows). docs/DEPLOYMENT.md ("Voice apps: what they need, and Refresh from Teams").
 *
 * "Ready" for a voice app or a resource account means it exists in Teams, decided exactly as the deployment decides it (the caller
 * passes the same live matches the deployment preview uses). A voicemail group is ready once a group is chosen; Voxshift never makes
 * groups, so one still to be made, or none chosen, is not ready.
 */

export type VoiceAppNeedKind = 'auto_attendant' | 'call_queue' | 'resource_account' | 'voicemail_group';

export type VoiceAppNeedState =
  /** in Teams */
  | 'live'
  /** designed here but not in Teams yet */
  | 'not_created'
  /** the row it points at is no longer on this site */
  | 'missing'
  /** a voicemail group is chosen */
  | 'chosen'
  /** Site Data named a voicemail group that is still to be made */
  | 'to_make'
  /** shared voicemail with no group chosen at all */
  | 'none_chosen';

export interface VoiceAppNeed {
  kind: VoiceAppNeedKind;
  /** the Design & Build row (auto attendant, call queue or resource account); absent for a voicemail group */
  rowId?: string;
  /** its name: the voice app's or resource account's name, or the group's name (or id) */
  name: string;
  state: VoiceAppNeedState;
  ready: boolean;
  /** one line in plain words, e.g. "Sales queue (call queue): in Teams" */
  text: string;
}

export interface VoiceAppNeeds {
  kind: 'auto_attendant' | 'call_queue';
  rowId: string;
  /** the voice app itself is in Teams */
  live: boolean;
  needs: VoiceAppNeed[];
  /** every need is ready */
  ready: boolean;
  /**
   * This voice app and every Design & Build row it needs that is not in Teams yet, directly or through another voice app that is
   * not in Teams yet either: what "Deploy with what it needs" selects. A need that is already in Teams is not followed further,
   * because what it needs in turn is already in place for it.
   */
  deployRowIds: string[];
}

type AaRow = Pick<BuildAutoAttendantRow, 'id' | 'name' | 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows' | 'resource_accounts'>;
type CqRow = Pick<BuildCallQueueRow, 'id' | 'name' | 'overflow' | 'timeout' | 'no_agent_action' | 'resource_accounts'>;

export interface VoiceAppNeedsInput {
  autoAttendants: AaRow[];
  callQueues: CqRow[];
  resourceAccounts: { id: string; name: string; upn?: string | null }[];
  /** row ids that are in Teams, matched the way the deployment preview matches them */
  live: { autoAttendants: Set<string>; callQueues: Set<string>; resourceAccounts: Set<string> };
  /** Microsoft 365 group id (lower case) -> its name, when Discovery has read the customer's groups */
  groupNames?: Map<string, string>;
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KIND_WORD: Record<VoiceAppNeedKind, string> = {
  auto_attendant: 'auto attendant',
  call_queue: 'call queue',
  resource_account: 'resource account',
  voicemail_group: 'voicemail group',
};
const STATE_WORDS: Record<VoiceAppNeedState, string> = {
  live: 'in Teams',
  not_created: 'not in Teams yet',
  missing: 'not on this site any more',
  chosen: 'chosen',
  to_make: 'still to be made in Microsoft 365',
  none_chosen: 'none chosen',
};
const READY: Record<VoiceAppNeedState, boolean> = { live: true, chosen: true, not_created: false, missing: false, to_make: false, none_chosen: false };

function need(kind: VoiceAppNeedKind, name: string, state: VoiceAppNeedState, rowId?: string): VoiceAppNeed {
  const text =
    state === 'none_chosen' ? `Voicemail group: ${STATE_WORDS[state]}` : state === 'missing' ? `A ${KIND_WORD[kind]}: ${STATE_WORDS[state]}` : `${name} (${KIND_WORD[kind]}): ${STATE_WORDS[state]}`;
  return { kind, ...(rowId ? { rowId } : {}), name, state, ready: READY[state], text };
}

/** The shared voicemail destinations of an auto attendant: its operator and every option of every call flow. */
function autoAttendantVoicemailTargets(row: AaRow): AutoAttendantCallableEntity[] {
  const out: AutoAttendantCallableEntity[] = [];
  if (row.operator?.kind === 'shared_voicemail') out.push(row.operator);
  const flows = [row.default_call_flow, row.after_hours_call_flow, ...(row.holiday_call_flows ?? []).map((h) => h.callFlow)];
  for (const cf of flows) {
    for (const opt of cf?.menu.options ?? []) {
      if (opt.action === 'TransferCallToTarget' && opt.target?.kind === 'shared_voicemail') out.push(opt.target);
    }
  }
  return out;
}

/** The same for a call queue's three exception actions, in the auto attendant's form. */
function callQueueVoicemailTargets(row: CqRow): AutoAttendantCallableEntity[] {
  const out: AutoAttendantCallableEntity[] = [];
  for (const a of [row.overflow, row.timeout, row.no_agent_action] as (CallQueueActionSettings | null | undefined)[]) {
    if (a?.action !== 'SharedVoicemail') continue;
    const target = a.target?.trim();
    out.push({ kind: 'shared_voicemail', ...(target ? { groupId: target } : {}), ...(a.groupName?.trim() ? { groupName: a.groupName.trim() } : {}) });
  }
  return out;
}

function voicemailNeeds(targets: AutoAttendantCallableEntity[], groupNames: Map<string, string>): VoiceAppNeed[] {
  const seen = new Set<string>();
  const out: VoiceAppNeed[] = [];
  for (const t of targets) {
    const id = t.groupId?.trim();
    let item: VoiceAppNeed;
    if (id && GUID_RE.test(id)) item = need('voicemail_group', groupNames.get(id.toLowerCase()) ?? id, 'chosen');
    else if (t.groupName?.trim()) item = need('voicemail_group', t.groupName.trim(), 'to_make');
    else item = need('voicemail_group', '', 'none_chosen');
    const key = `${item.state}:${item.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Each auto attendant's and call queue's needs, auto attendants first, in the order given. Pure: the caller reads the rows and what
 * is in Teams (see siteVoiceAppNeeds in packages/db).
 */
export function voiceAppNeeds(input: VoiceAppNeedsInput): VoiceAppNeeds[] {
  const groupNames = input.groupNames ?? new Map<string, string>();
  const aaById = new Map(input.autoAttendants.map((r) => [r.id, r]));
  const cqById = new Map(input.callQueues.map((r) => [r.id, r]));
  const raById = new Map(input.resourceAccounts.map((r) => [r.id, r]));
  const raByUpn = new Map(input.resourceAccounts.filter((r) => r.upn).map((r) => [r.upn!.toLowerCase(), r]));
  const isLive = (kind: VoiceAppNeedKind, id: string) =>
    kind === 'auto_attendant' ? input.live.autoAttendants.has(id) : kind === 'call_queue' ? input.live.callQueues.has(id) : kind === 'resource_account' ? input.live.resourceAccounts.has(id) : false;

  /** The rows a voice app points at directly: voice apps first (in the order it uses them), then resource accounts. */
  const directRefs = (kind: 'auto_attendant' | 'call_queue', id: string): { kind: VoiceAppNeedKind; id: string }[] => {
    const refs: { kind: VoiceAppNeedKind; id: string }[] = [];
    const seen = new Set<string>();
    const add = (k: VoiceAppNeedKind, rid: string) => {
      const key = `${k}:${rid}`;
      if (rid === id || seen.has(key)) return;
      seen.add(key);
      refs.push({ kind: k, id: rid });
    };
    if (kind === 'auto_attendant') {
      const row = aaById.get(id);
      if (!row) return refs;
      for (const ref of collectAutoAttendantVoiceAppRefs(row)) add(ref.kind, ref.buildId);
      for (const ra of row.resource_accounts ?? []) add('resource_account', ra);
    } else {
      const row = cqById.get(id);
      if (!row) return refs;
      // A queue that forwards to a resource account of this site (another voice app's front door) needs that account.
      for (const a of [row.overflow, row.timeout, row.no_agent_action]) {
        if (a?.action !== 'Forward' || !a.target) continue;
        const ra = raByUpn.get(a.target.trim().toLowerCase());
        if (ra) add('resource_account', ra.id);
      }
      for (const ra of row.resource_accounts ?? []) add('resource_account', ra);
    }
    return refs;
  };

  const nameOf = (kind: VoiceAppNeedKind, id: string): string | undefined =>
    kind === 'auto_attendant' ? aaById.get(id)?.name : kind === 'call_queue' ? cqById.get(id)?.name : kind === 'resource_account' ? raById.get(id)?.name : undefined;

  const result = (kind: 'auto_attendant' | 'call_queue', row: { id: string }, voicemail: AutoAttendantCallableEntity[]): VoiceAppNeeds => {
    const needs: VoiceAppNeed[] = [];
    for (const ref of directRefs(kind, row.id)) {
      const name = nameOf(ref.kind, ref.id);
      if (name === undefined) needs.push(need(ref.kind, '', 'missing', ref.id));
      else needs.push(need(ref.kind, name, isLive(ref.kind, ref.id) ? 'live' : 'not_created', ref.id));
    }
    needs.push(...voicemailNeeds(voicemail, groupNames));
    // Order: voice apps, voicemail groups, resource accounts - the order a person reads a call's path in.
    const rank = (n: VoiceAppNeed) => (n.kind === 'resource_account' ? 2 : n.kind === 'voicemail_group' ? 1 : 0);
    needs.sort((a, b) => rank(a) - rank(b));

    // This row, then everything not in Teams it reaches through rows that are not in Teams either.
    const deploy: string[] = [row.id];
    const visited = new Set<string>([`${kind}:${row.id}`]);
    const walk = (k: 'auto_attendant' | 'call_queue', id: string) => {
      for (const ref of directRefs(k, id)) {
        const key = `${ref.kind}:${ref.id}`;
        if (visited.has(key)) continue;
        visited.add(key);
        if (nameOf(ref.kind, ref.id) === undefined || isLive(ref.kind, ref.id)) continue;
        deploy.push(ref.id);
        if (ref.kind === 'auto_attendant' || ref.kind === 'call_queue') walk(ref.kind, ref.id);
      }
    };
    walk(kind, row.id);
    return { kind, rowId: row.id, live: isLive(kind, row.id), needs, ready: needs.every((n) => n.ready), deployRowIds: deploy };
  };

  return [
    ...input.autoAttendants.map((row) => result('auto_attendant', row, autoAttendantVoicemailTargets(row))),
    ...input.callQueues.map((row) => result('call_queue', row, callQueueVoicemailTargets(row))),
  ];
}
