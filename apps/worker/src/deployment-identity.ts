import {
  isNumberHeldByAnotherError,
  numberAssignmentCall,
  numberMatchKey,
  numberRefusedReason,
  type CmdletInvocation,
  type NumberHandoffPlan,
} from '@tvmf/shared';
import type { PlannedIdentityRow } from '@tvmf/db';
import type { CmdletResult, TeamsExecutor } from './teams/executor';

/*
 * The users, common area phones and resource accounts of one deployment run (docs/DEPLOYMENT.md, "A number still held by someone
 * else"). Kept apart from handleDeploymentRun so it can be tested without Teams or a database.
 *
 * - Rows run in the hand-off order: a row that gives up a number goes before the row that takes it.
 * - A row whose number is still held by someone the run doesn't move is held back (Not deployed, with why) and nothing is sent for it.
 *   Discovery's data can be out of date, so Teams is asked first who has the number now; if nobody else does, the row goes ahead.
 * - A row whose number is freed by another row in this run is held back if that row's number change didn't go through.
 * - If Teams still refuses a number as "assigned to another target", the row stops there as before, and its Not deployed reason
 *   names the number.
 * A held-back row is left out whole, the same as a row whose number assignment fails: its later commands (policies, voicemail,
 * call forwarding) usually depend on the number and Enterprise Voice it brings.
 */

export interface IdentityRunDeps {
  runCall: (call: CmdletInvocation, before?: Record<string, unknown>) => Promise<Pick<CmdletResult, 'result' | 'message'>>;
  beforeOf: (row: PlannedIdentityRow, call: CmdletInvocation) => Record<string, unknown>;
  recordNotDeployed: (row: { objectType: string; id: string; upn: string }, reason: string) => Promise<void>;
  /** Asks Teams who has a number now. Absent (or failing) = go by the plan. */
  query?: TeamsExecutor['query'];
}

const thing = (objectType: string) => (objectType === 'cap' ? 'common area phone' : objectType === 'resource_account' ? 'resource account' : 'user');

/**
 * Who Teams has this number on right now: 'free', 'self' (this row already has it) or 'other'. Undefined when it can't be told,
 * and then the plan's answer stands.
 */
export async function numberHolderNow(query: TeamsExecutor['query'] | undefined, number: string, ownObjectId: string | undefined): Promise<'free' | 'self' | 'other' | undefined> {
  if (!query) return undefined;
  try {
    const recs = (await query('Get-CsPhoneNumberAssignment', { TelephoneNumber: number }, { select: ['TelephoneNumber', 'AssignedPstnTargetId', 'PstnAssignmentStatus'] })) as Record<string, unknown>[];
    const key = numberMatchKey(number);
    const rec = recs.find((r) => r && numberMatchKey(String(r.TelephoneNumber ?? '')) === key);
    if (!rec) return undefined; // not a number Teams knows: let the plan decide
    const status = String(rec.PstnAssignmentStatus ?? '');
    const target = typeof rec.AssignedPstnTargetId === 'string' ? rec.AssignedPstnTargetId.trim() : '';
    if (!target || /^unassigned$/i.test(status)) return 'free';
    if (ownObjectId && target.toLowerCase() === ownObjectId.toLowerCase()) return 'self';
    return 'other';
  } catch {
    return undefined;
  }
}

export async function runIdentityRows(rows: PlannedIdentityRow[], handoffs: NumberHandoffPlan, deps: IdentityRunDeps): Promise<void> {
  const position = new Map(handoffs.order.map((id, i) => [id, i]));
  const ordered = [...rows].sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0));
  // whether each row's number change went through (applied, or worked out in a What-If)
  const numberDone = new Map<string, boolean>();

  for (const row of ordered) {
    // Errors are triaged in Design & Build, not here: a row with a blocking problem is left out and the
    // run carries on with the rest. The reasons go on the record and into the change document.
    if (row.skipReasons.length) {
      await deps.recordNotDeployed(row, row.skipReasons.join(' '));
      numberDone.set(row.id, false);
      continue;
    }

    const assign = numberAssignmentCall(row.calls);
    const held = handoffs.held.get(row.id);
    if (held && assign) {
      // Discovery may be out of date: ask Teams. If the number is free now (or already this row's), go ahead.
      const now = await numberHolderNow(deps.query, String(assign.parameters.PhoneNumber), row.live?.objectId);
      if (now !== 'free' && now !== 'self') {
        await deps.recordNotDeployed(row, held);
        numberDone.set(row.id, false);
        continue;
      }
    }
    const waits = handoffs.waitsFor.get(row.id);
    if (!held && waits && numberDone.get(waits.rowId) === false) {
      await deps.recordNotDeployed(row, `${waits.number} is still held in Teams by ${waits.holder}, whose own number change did not go through in this run, so this number can't be given yet.`);
      numberDone.set(row.id, false);
      continue;
    }

    for (const [i, call] of row.calls.entries()) {
      const res = await deps.runCall(call, deps.beforeOf(row, call));
      const isNumberCall = call === assign || (call.cmdlet === 'Remove-CsPhoneNumberAssignment' && !!call.parameters.Identity);
      if (isNumberCall) numberDone.set(row.id, res.result === 'applied' || res.result === 'whatif');
      if (res.result !== 'failed') continue;
      const left = row.calls.length - 1 - i;
      // Teams refused the number because someone else still has it: say so plainly, naming the number.
      if (call === assign && isNumberHeldByAnotherError(res.message)) {
        await deps.recordNotDeployed(row, numberRefusedReason(String(call.parameters.PhoneNumber), left, row.objectType));
        break;
      }
      // One failed command stops that user (later commands usually depend on it); the others still deploy.
      if (left > 0) {
        await deps.recordNotDeployed(row, `Stopped after ${call.cmdlet} failed. ${left} later command${left === 1 ? ' was' : 's were'} not run for this ${thing(row.objectType)}.`);
        break;
      }
    }
    if (!numberDone.has(row.id)) numberDone.set(row.id, true);
  }
}
