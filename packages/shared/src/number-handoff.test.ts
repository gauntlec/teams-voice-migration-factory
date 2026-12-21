import { describe, expect, it } from 'vitest';
import type { CmdletInvocation } from './deployment';
import { holderLabel, isNumberHeldByAnotherError, movesOffNumber, numberMatchKey, numberRefusedReason, planNumberHandoffs, type LiveNumberHolder, type NumberHandoffRow } from './number-handoff';

const N = '+442079460101';
const M = '+442079460102';
const P = '+442079460103';

const assign = (upn: string, number: string): CmdletInvocation => ({
  cmdlet: 'Set-CsPhoneNumberAssignment',
  parameters: { Identity: upn, PhoneNumber: number, PhoneNumberType: 'DirectRouting' },
  objectType: 'user',
});
const grant = (upn: string): CmdletInvocation => ({ cmdlet: 'Grant-CsOnlineVoiceRoutingPolicy', parameters: { Identity: upn, PolicyName: 'UK' }, objectType: 'user' });
const row = (id: string, upn: string, calls: CmdletInvocation[], extra: Partial<NumberHandoffRow> = {}): NumberHandoffRow => ({ id, objectType: 'user', upn, calls, inRun: true, sameSite: true, ...extra });
const holder = (upn: string, name = 'Blair Example'): LiveNumberHolder => ({ upn, name, kind: 'user' });
const holders = (entries: [string, LiveNumberHolder][]) => new Map(entries.map(([n, h]) => [numberMatchKey(n), h]));

// Alex is designed to take N. Blair has N in Teams.
const alex = row('a', 'alex@contoso.test', [assign('alex@contoso.test', N), grant('alex@contoso.test')]);

describe('a number still held in Teams by someone else', () => {
  it('goes ahead after the holder when the holder moves to another number in the same deployment', () => {
    const blair = row('b', 'blair@contoso.test', [assign('blair@contoso.test', M)]);
    const plan = planNumberHandoffs([alex, blair], holders([[N, holder('blair@contoso.test')]]));
    expect(plan.held.size).toBe(0);
    expect(plan.notes.get('a')).toBe(`${N} is still held in Teams by Blair Example (blair@contoso.test). It moves to ${M} in this deployment, so that runs first.`);
    expect(plan.waitsFor.get('a')).toMatchObject({ rowId: 'b', number: N });
    // Blair was listed after Alex, but runs first
    expect(plan.order).toEqual(['b', 'a']);
  });

  it('goes ahead after the holder when the holder has its number removed in the same deployment', () => {
    const blair = row('b', 'blair@contoso.test', [{ cmdlet: 'Remove-CsPhoneNumberAssignment', parameters: { Identity: 'blair@contoso.test', RemoveAll: true }, objectType: 'user' }]);
    const plan = planNumberHandoffs([alex, blair], holders([[N, holder('blair@contoso.test')]]));
    expect(plan.notes.get('a')).toContain('Its number is removed in this deployment, so that runs first.');
    expect(plan.order).toEqual(['b', 'a']);
  });

  it('is held back when the holder moves, but is not in this deployment', () => {
    const blair = row('b', 'blair@contoso.test', [assign('blair@contoso.test', M)], { inRun: false });
    const plan = planNumberHandoffs([alex, blair], holders([[N, holder('blair@contoso.test')]]));
    expect(plan.held.get('a')).toBe(
      `${N} is still held in Teams by Blair Example (blair@contoso.test). Deploy Blair Example (blair@contoso.test) first, or include it in this deployment.`,
    );
    expect(plan.order).toEqual(['a']);
  });

  it('is held back, and says so, when the moving holder is on another site', () => {
    const blair = row('b', 'blair@contoso.test', [assign('blair@contoso.test', M)], { inRun: false, sameSite: false });
    const plan = planNumberHandoffs([alex, blair], holders([[N, holder('blair@contoso.test')]]));
    expect(plan.held.get('a')).toContain('their change is on another site');
  });

  it('is held back when the holder is in the deployment but left out for its own problems', () => {
    const blair = row('b', 'blair@contoso.test', [assign('blair@contoso.test', M)], { skipped: true });
    const plan = planNumberHandoffs([alex, blair], holders([[N, holder('blair@contoso.test')]]));
    expect(plan.held.get('a')).toContain('Its own change is left out of this deployment');
  });

  it('is held back when nothing in the design moves the holder off the number', () => {
    const blair = row('b', 'blair@contoso.test', [grant('blair@contoso.test')]);
    const plan = planNumberHandoffs([alex, blair], holders([[N, holder('blair@contoso.test')]]));
    expect(plan.held.get('a')).toBe(`${N} is still held in Teams by Blair Example (blair@contoso.test). Nothing in the design moves it off this number. Change one of the two designs.`);
    expect(plan.waitsFor.size).toBe(0);
  });

  it('is held back when the holder is not in the design at all', () => {
    const plan = planNumberHandoffs([alex], holders([[N, { upn: null, name: null, kind: 'other' }]]));
    expect(plan.held.get('a')).toBe(`${N} is still held in Teams by something else. Nothing in the design moves it off this number. Free the number in Teams, or give this row a different number.`);
  });

  it('is not a problem when the row already holds the number, or nobody does', () => {
    expect(planNumberHandoffs([alex], holders([[N, holder('alex@contoso.test')]])).held.size).toBe(0);
    expect(planNumberHandoffs([alex], new Map()).takenFrom.size).toBe(0);
  });

  it('holds back both rows of a swap, which Teams cannot do in one step', () => {
    // Alex has M and wants N; Blair has N and wants M.
    const blair = row('b', 'blair@contoso.test', [assign('blair@contoso.test', M)]);
    const plan = planNumberHandoffs([alex, blair], holders([[N, holder('blair@contoso.test')], [M, holder('alex@contoso.test', 'Alex Example')]]));
    expect([...plan.held.keys()].sort()).toEqual(['a', 'b']);
    expect(plan.held.get('a')).toContain("Teams can't swap numbers in one step");
    expect(plan.notes.size).toBe(0);
    expect(plan.order).toEqual(['a', 'b']);
  });

  it('holds back a row waiting for one that is held back itself', () => {
    // Alex wants N from Blair; Blair moves to M, but M is held by Casey, who isn't moving.
    const blair = row('b', 'blair@contoso.test', [assign('blair@contoso.test', M)]);
    const casey = row('c', 'casey@contoso.test', [grant('casey@contoso.test')]);
    const plan = planNumberHandoffs([alex, blair, casey], holders([[N, holder('blair@contoso.test')], [M, holder('casey@contoso.test', 'Casey Example')]]));
    expect(plan.held.get('b')).toContain('Nothing in the design moves it off this number');
    expect(plan.held.get('a')).toContain('whose own change is held back in this deployment');
    expect(plan.notes.size).toBe(0);
  });

  it('orders a chain of hand-offs: each row after the one freeing its number', () => {
    // Alex takes N from Blair, Blair takes M from Casey, Casey moves to P.
    const blair = row('b', 'blair@contoso.test', [assign('blair@contoso.test', M)]);
    const casey = row('c', 'casey@contoso.test', [assign('casey@contoso.test', P)]);
    const plan = planNumberHandoffs([alex, blair, casey], holders([[N, holder('blair@contoso.test')], [M, holder('casey@contoso.test', 'Casey Example')]]));
    expect(plan.held.size).toBe(0);
    expect(plan.order).toEqual(['c', 'b', 'a']);
  });
});

describe('number hand-off helpers', () => {
  it('matches numbers on their last 10 digits, ignoring tel: and extensions', () => {
    expect(numberMatchKey('tel:+442079460101;ext=12')).toBe(numberMatchKey('+44 20 7946 0101'));
  });
  it('knows when a row moves off a number', () => {
    expect(movesOffNumber(row('x', 'x@contoso.test', [assign('x@contoso.test', M)]), N)).toEqual({ to: M });
    expect(movesOffNumber(row('x', 'x@contoso.test', [assign('x@contoso.test', N)]), N)).toBeUndefined();
    expect(movesOffNumber(row('x', 'x@contoso.test', [grant('x@contoso.test')]), N)).toBeUndefined();
  });
  it('names a holder plainly', () => {
    expect(holderLabel({ upn: 'ra-main@contoso.test', name: null, kind: 'resource_account' })).toBe('ra-main@contoso.test');
    expect(holderLabel({ upn: null, name: null, kind: 'resource_account' })).toBe('a resource account');
  });
  it("recognises Teams' refusal and words it plainly", () => {
    expect(isNumberHeldByAnotherError(`[BadRequest] : Telephone Number '${N}' has already been assigned to another target`)).toBe(true);
    expect(isNumberHeldByAnotherError('Some other failure')).toBe(false);
    expect(numberRefusedReason(N, 2, 'user')).toBe(
      `${N} is still held in Teams by another user or resource account, so Teams refused it. 2 later commands were not run for this user. Free the number, or deploy whoever holds it first, then deploy this user again.`,
    );
  });
});
