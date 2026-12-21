import { describe, expect, it } from 'vitest';
import { renderCommand, type CmdletInvocation } from '@tvmf/shared';
import { exactNameMatches } from './discovery/run';
import { CREATED_VOICE_APP_VAR, keepCreatedResult } from './voice-app-link';

const create: CmdletInvocation = { cmdlet: 'New-CsCallQueue', parameters: { Name: 'UK-Sales' }, objectType: 'call_queue', objectId: 'row-1' };

describe('keeping what a create returns', () => {
  it('keeps the result of a create that goes to Teams, so its Identity can be read from it', () => {
    const sent = keepCreatedResult(create, true);
    expect(sent.assignTo).toBe(CREATED_VOICE_APP_VAR);
    expect(renderCommand(sent)).toMatch(new RegExp(`^\\$${CREATED_VOICE_APP_VAR} = New-CsCallQueue`));
    expect(keepCreatedResult({ ...create, cmdlet: 'New-CsAutoAttendant', objectType: 'auto_attendant' }, true).assignTo).toBe(CREATED_VOICE_APP_VAR);
  });

  it('leaves a What-If run (or a read-only tenant) exactly as planned: nothing is created, so nothing is linked', () => {
    expect(keepCreatedResult(create, false)).toBe(create);
    expect(renderCommand(keepCreatedResult(create, false))).toMatch(/^New-CsCallQueue/);
  });

  it('leaves every other command alone', () => {
    const set: CmdletInvocation = { cmdlet: 'Set-CsCallQueue', parameters: { Identity: 'cq-1' }, objectType: 'call_queue' };
    expect(keepCreatedResult(set, true)).toBe(set);
  });
});

describe('exact name matches', () => {
  it('keeps only the records whose name is exactly the one asked for, in any case', () => {
    const recs = [{ Name: 'UK-Sales' }, { Name: 'uk-sales ' }, { Name: 'UK-Sales Overflow' }, null, 'text', { Identity: 'x' }];
    expect(exactNameMatches(recs, 'UK-Sales')).toEqual([{ Name: 'UK-Sales' }, { Name: 'uk-sales ' }]);
  });
});
