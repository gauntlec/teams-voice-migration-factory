import { describe, expect, it } from 'vitest';
import { NOT_DEPLOYED_CMDLET } from './deployment';
import { liveCommandText, liveLine, MASKED_VALUE } from './deployment-live';

describe('the Live window', () => {
  it('shows a command the way Planned changes and the script do', () => {
    expect(liveCommandText({ cmdlet: 'Set-CsPhoneNumberAssignment', parameters: { Identity: 'alex@contoso.test', PhoneNumber: '+442079460001', PhoneNumberType: 'DirectRouting' } })).toBe(
      "Set-CsPhoneNumberAssignment -Identity 'alex@contoso.test' -PhoneNumber '+442079460001' -PhoneNumberType 'DirectRouting'",
    );
  });

  it('never shows a value whose name looks secret, in the command or the lines before it', () => {
    const text = liveCommandText({
      cmdlet: 'Connect-Something',
      parameters: { Identity: 'x', Password: 'hunter2', ApiKey: 'abc', ClientSecret: 's3' },
      preamble: [
        { assignTo: 'a', cmdlet: 'New-Thing', parameters: { AccessToken: 'tok' } },
        { kind: 'assign', target: 'a', property: 'SharedKey', value: 'k' },
      ],
    });
    for (const secret of ['hunter2', "'abc'", 's3', 'tok', "'k'"]) expect(text).not.toContain(secret);
    expect(text).toContain(`-Password '${MASKED_VALUE}'`);
    expect(text).toContain("-Identity 'x'");
  });

  it('turns a finished change into a line with what happened', () => {
    expect(liveLine({ seq: 1, cmdlet: 'Grant-CsTeamsCallingPolicy', parameters: { Identity: 'a@contoso.test', PolicyName: 'AllowCalling' }, result: 'applied', message: null })).toEqual({
      seq: 1,
      command: "Grant-CsTeamsCallingPolicy -Identity 'a@contoso.test' -PolicyName 'AllowCalling'",
      result: 'applied',
      outcome: 'Done',
    });
    expect(liveLine({ seq: 2, cmdlet: 'New-CsCallQueue', parameters: { Name: 'Sales' }, result: 'failed', message: 'The name is already in use.' }).outcome).toBe('Failed: The name is already in use.');
    expect(liveLine({ seq: 3, cmdlet: NOT_DEPLOYED_CMDLET, parameters: { upn: 'b@contoso.test' }, result: 'skipped', message: 'No number.' })).toMatchObject({ command: '# Not deployed: b@contoso.test', outcome: 'Skipped: No number.' });
  });
});
