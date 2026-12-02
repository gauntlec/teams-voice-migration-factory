import { describe, expect, it } from 'vitest';
import { convertAutoAttendantWizard, wizardUsesOperator } from './wizard-convert';
import { buildAutoAttendantToWizard } from './voice-app-wizard';
import { planAutoAttendantRow, type BuildAutoAttendantRow, type PreambleStep } from './deployment';
// Bug report "Auto Attendnat Wizard #3": the wizard's voicemail now names the Microsoft 365 group, or says it doesn't exist yet.
describe('voicemail to a Microsoft 365 group', () => {
  const GROUP = '11111111-2222-4333-8444-555555555555';
  const answers = (afterHoursFlow: import('./wizard').WizardCallFlow, businessFlow: import('./wizard').WizardCallFlow = { mode: 'disconnect' }) =>
    ({ languageId: 'en-GB', timeZoneId: 'GMT Standard Time', hoursType: 'standard', businessFlow, afterHoursFlow, holidaysEnabled: false }) as import('./wizard').AutoAttendantWizardAnswers;
  const target = (r: ReturnType<typeof convertAutoAttendantWizard>) => (r.value.after_hours_call_flow as { menu: { options: { target?: unknown }[] } }).menu.options[0]!.target;

  it('uses the group picked for "send every call to voicemail" and for a menu button', () => {
    const r = convertAutoAttendantWizard(answers({ mode: 'voicemail', target: { kind: 'voicemail', groupId: GROUP, label: 'Reception' } }), { siteId: 's', name: 'Main' });
    expect(target(r)).toEqual({ kind: 'shared_voicemail', groupId: GROUP });
    expect(r.warnings.filter((w) => /voicemail/i.test(w))).toEqual([]);

    const menu = convertAutoAttendantWizard(
      answers({ mode: 'voicemail', target: { kind: 'voicemail', groupId: GROUP } }, { mode: 'menu', options: [{ key: '1', label: 'Leave a message', target: { kind: 'voicemail', groupId: GROUP } }] }),
      { siteId: 's', name: 'Main' },
    );
    const option = (menu.value.default_call_flow as { menu: { options: { target?: unknown }[] } }).menu.options[0]!;
    expect(option.target).toEqual({ kind: 'shared_voicemail', groupId: GROUP });
  });

  it('notes a group that is still to be made, or only named, for the engineer to choose', () => {
    const fresh = convertAutoAttendantWizard(answers({ mode: 'voicemail', target: { kind: 'voicemail', label: 'Reception voicemail', newGroup: true } }), { siteId: 's', name: 'Main' });
    // the name is kept, so Design & Build can show the group still to be made and list it under Validation issues
    expect(target(fresh)).toEqual({ kind: 'shared_voicemail', groupName: 'Reception voicemail' });
    expect(fresh.warnings.join(' ')).toMatch(/new Microsoft 365 group "Reception voicemail" that doesn't exist yet/);

    const named = convertAutoAttendantWizard(answers({ mode: 'voicemail', target: { kind: 'voicemail', label: 'Reception' } }), { siteId: 's', name: 'Main' });
    expect(named.warnings.join(' ')).toMatch(/goes to voicemail \("Reception"\).*Choose the group in Design & Build/);
    expect(target(named)).toEqual({ kind: 'shared_voicemail', groupName: 'Reception' });

    // a group id typed as the name is the group itself, not a name to keep
    const typedId = convertAutoAttendantWizard(answers({ mode: 'voicemail', target: { kind: 'voicemail', label: GROUP } }), { siteId: 's', name: 'Main' });
    expect(target(typedId)).toEqual({ kind: 'shared_voicemail', groupId: GROUP });
  });
});

// 2 Dec 2026: "Send every call straight to one place" -> the operator was saved as a disconnect, so the AA never forwarded.
describe('sending every call to the operator', () => {
  const answers = (over: Partial<import('./wizard').AutoAttendantWizardAnswers> = {}) =>
    ({ languageId: 'en-GB', timeZoneId: 'GMT Standard Time', hoursType: 'always', businessFlow: { mode: 'direct', target: { kind: 'operator' } }, holidaysEnabled: false, ...over }) as import('./wizard').AutoAttendantWizardAnswers;

  it('transfers to the operator instead of disconnecting', () => {
    const r = convertAutoAttendantWizard(answers({ operator: { kind: 'external', label: '+15555550100' } }), { siteId: 's', name: 'Main' });
    expect(r.value.default_call_flow!.menu.options).toEqual([{ dtmf: 'Automatic', action: 'TransferCallToOperator' }]);
    expect(r.value.operator).toEqual({ kind: 'external', number: '+15555550100' });
    expect(r.warnings).toEqual([]);
  });

  it('deploys as TransferCallToOperator with the operator set', () => {
    const r = convertAutoAttendantWizard(answers({ operator: { kind: 'external', label: '+15555550100' } }), { siteId: 's', name: 'Main' });
    const row = { id: 'aa', resource_accounts: [], voice_id: null, voice_response_enabled: false, schedule: null, ...r.value } as unknown as BuildAutoAttendantRow;
    const [call] = planAutoAttendantRow(row, new Map(), new Map(), new Map());
    const steps = (call!.preamble ?? []).filter((p): p is Extract<PreambleStep, { cmdlet: string }> => 'cmdlet' in p);
    expect(steps.find((p) => p.cmdlet === 'New-CsAutoAttendantMenuOption')!.parameters).toEqual({ Action: 'TransferCallToOperator', DtmfResponse: 'Automatic' });
    expect(steps.find((p) => p.cmdlet === 'New-CsAutoAttendantCallableEntity')!.parameters).toMatchObject({ Type: 'ExternalPstn', Identity: 'tel:+15555550100' });
  });

  it('reads back as the same wizard answer', () => {
    const r = convertAutoAttendantWizard(answers({ operator: { kind: 'external', label: '+15555550100' } }), { siteId: 's', name: 'Main' });
    const back = buildAutoAttendantToWizard({ ...r.value, voice_id: null } as never, {} as never);
    expect(back.answers!.businessFlow).toMatchObject({ mode: 'direct', target: { kind: 'external', label: '+15555550100' } });
  });

  it('warns when no operator is set', () => {
    expect(wizardUsesOperator(answers())).toBe(true);
    const r = convertAutoAttendantWizard(answers(), { siteId: 's', name: 'Main' });
    expect(r.warnings.join(' ')).toMatch(/no operator is set/);
    const menu = answers({ businessFlow: { mode: 'menu', options: [{ key: '0', label: 'Reception', target: { kind: 'operator' } }] } });
    expect(wizardUsesOperator(menu)).toBe(true);
    expect(convertAutoAttendantWizard(menu, { siteId: 's', name: 'Main' }).warnings.join(' ')).toMatch(/no operator is set/);
    expect(wizardUsesOperator(answers({ businessFlow: { mode: 'disconnect' } }))).toBe(false);
  });

  it("warns about an outside number with no '+'", () => {
    const r = convertAutoAttendantWizard(answers({ operator: { kind: 'external', label: '15555550100' } }), { siteId: 's', name: 'Main' });
    expect(r.warnings.join(' ')).toMatch(/Operator: "15555550100" is not in international format/);
  });
});
