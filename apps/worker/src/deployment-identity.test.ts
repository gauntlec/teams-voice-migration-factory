import { describe, expect, it } from 'vitest';
import { numberMatchKey, planNumberHandoffs, type CmdletInvocation, type LiveNumberHolder } from '@tvmf/shared';
import type { PlannedIdentityRow } from '@tvmf/db';
import { numberHolderNow, runIdentityRows } from './deployment-identity';
import type { CmdletResult } from './teams/executor';

const N = '+442079460101';
const M = '+442079460102';

const assign = (upn: string, number: string): CmdletInvocation => ({
  cmdlet: 'Set-CsPhoneNumberAssignment',
  parameters: { Identity: upn, PhoneNumber: number, PhoneNumberType: 'DirectRouting' },
  objectType: 'user',
});
const grant = (upn: string): CmdletInvocation => ({ cmdlet: 'Grant-CsOnlineVoiceRoutingPolicy', parameters: { Identity: upn, PolicyName: 'UK' }, objectType: 'user' });
const planned = (id: string, upn: string, calls: CmdletInvocation[]): PlannedIdentityRow => ({ objectType: 'user', id, upn, calls, live: undefined, skipReasons: [] });
const holderOf = (entries: [string, LiveNumberHolder][]) => new Map(entries.map(([n, h]) => [numberMatchKey(n), h]));

/** Runs the rows the way handleDeploymentRun does, recording what was sent and what was held back. */
async function run(rows: PlannedIdentityRow[], holders: Map<string, LiveNumberHolder>, opts: { fail?: (c: CmdletInvocation) => string | undefined; teamsSays?: Record<string, unknown>[] } = {}) {
  const sent: string[] = [];
  const results: { cmdlet: string; upn: string; result: string }[] = [];
  const notDeployed: { upn: string; reason: string }[] = [];
  const handoffs = planNumberHandoffs(
    rows.map((r) => ({ id: r.id, objectType: r.objectType, upn: r.upn, calls: r.calls, inRun: true, sameSite: true, skipped: r.skipReasons.length > 0 })),
    holders,
  );
  await runIdentityRows(rows, handoffs, {
    runCall: async (call): Promise<Pick<CmdletResult, 'result' | 'message'>> => {
      sent.push(`${call.cmdlet} ${String(call.parameters.Identity)}`);
      const message = opts.fail?.(call);
      const result = message ? 'failed' : 'applied';
      results.push({ cmdlet: call.cmdlet, upn: String(call.parameters.Identity), result });
      return { result, message };
    },
    beforeOf: () => ({}),
    recordNotDeployed: async (row, reason) => void notDeployed.push({ upn: row.upn, reason }),
    query: opts.teamsSays ? async () => opts.teamsSays! : undefined,
  });
  return { sent, results, notDeployed };
}

const blairHasN = holderOf([[N, { upn: 'blair@contoso.test', name: 'Blair Example', kind: 'user' }]]);

describe('a deployment run with a number still held by someone else', () => {
  it('records the row as Not deployed, and sends nothing for it, when the holder is not moving', async () => {
    const r = await run([planned('a', 'alex@contoso.test', [assign('alex@contoso.test', N), grant('alex@contoso.test')])], blairHasN);
    expect(r.sent).toEqual([]);
    expect(r.results.some((x) => x.result === 'failed')).toBe(false);
    expect(r.notDeployed).toEqual([{ upn: 'alex@contoso.test', reason: expect.stringContaining(`${N} is still held in Teams by Blair Example`) }]);
  });

  it('goes ahead when Teams says the number is free now (Discovery was out of date)', async () => {
    const r = await run([planned('a', 'alex@contoso.test', [assign('alex@contoso.test', N)])], blairHasN, {
      teamsSays: [{ TelephoneNumber: N, PstnAssignmentStatus: 'Unassigned', AssignedPstnTargetId: null }],
    });
    expect(r.sent).toEqual(['Set-CsPhoneNumberAssignment alex@contoso.test']);
    expect(r.notDeployed).toEqual([]);
  });

  it('still holds it back when Teams confirms someone else has it', async () => {
    const r = await run([planned('a', 'alex@contoso.test', [assign('alex@contoso.test', N)])], blairHasN, {
      teamsSays: [{ TelephoneNumber: N, PstnAssignmentStatus: 'UserAssigned', AssignedPstnTargetId: 'blair-object-id' }],
    });
    expect(r.sent).toEqual([]);
    expect(r.notDeployed).toHaveLength(1);
  });

  it('runs the holder that moves first, then the row taking its number', async () => {
    const alex = planned('a', 'alex@contoso.test', [assign('alex@contoso.test', N), grant('alex@contoso.test')]);
    const blair = planned('b', 'blair@contoso.test', [assign('blair@contoso.test', M)]);
    const r = await run([alex, blair], blairHasN);
    expect(r.sent).toEqual(['Set-CsPhoneNumberAssignment blair@contoso.test', 'Set-CsPhoneNumberAssignment alex@contoso.test', 'Grant-CsOnlineVoiceRoutingPolicy alex@contoso.test']);
    expect(r.notDeployed).toEqual([]);
  });

  it("holds back the row taking the number when the holder's own move fails", async () => {
    const alex = planned('a', 'alex@contoso.test', [assign('alex@contoso.test', N)]);
    const blair = planned('b', 'blair@contoso.test', [assign('blair@contoso.test', M)]);
    const r = await run([alex, blair], blairHasN, { fail: (c) => (c.parameters.Identity === 'blair@contoso.test' ? 'Some Teams error' : undefined) });
    expect(r.sent).toEqual(['Set-CsPhoneNumberAssignment blair@contoso.test']);
    expect(r.notDeployed).toEqual([{ upn: 'alex@contoso.test', reason: expect.stringContaining('whose own number change did not go through') }]);
  });

  it("names the number when Teams refuses it as assigned to another target", async () => {
    const alex = planned('a', 'alex@contoso.test', [assign('alex@contoso.test', N), grant('alex@contoso.test')]);
    const r = await run([alex], new Map(), { fail: () => `[BadRequest] : Telephone Number '${N}' has already been assigned to another target` });
    expect(r.sent).toEqual(['Set-CsPhoneNumberAssignment alex@contoso.test']);
    expect(r.notDeployed).toEqual([{ upn: 'alex@contoso.test', reason: expect.stringMatching(new RegExp(`^\\${N} is still held in Teams by another user or resource account, so Teams refused it. 1 later command was not run`)) }]);
  });
});

describe('asking Teams who has a number now', () => {
  it('reads free, self and other, and gives up quietly on an error', async () => {
    const says = (rec: Record<string, unknown>) => async () => [rec];
    expect(await numberHolderNow(says({ TelephoneNumber: N, PstnAssignmentStatus: 'Unassigned' }), N, 'me')).toBe('free');
    expect(await numberHolderNow(says({ TelephoneNumber: N, PstnAssignmentStatus: 'UserAssigned', AssignedPstnTargetId: 'ME' }), N, 'me')).toBe('self');
    expect(await numberHolderNow(says({ TelephoneNumber: N, PstnAssignmentStatus: 'UserAssigned', AssignedPstnTargetId: 'you' }), N, 'me')).toBe('other');
    expect(await numberHolderNow(says({ TelephoneNumber: M, PstnAssignmentStatus: 'Unassigned' }), N, 'me')).toBeUndefined();
    expect(await numberHolderNow(async () => { throw new Error('not connected'); }, N, 'me')).toBeUndefined();
    expect(await numberHolderNow(undefined, N, 'me')).toBeUndefined();
  });
});
