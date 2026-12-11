// Site review recommendation R1: the voice app problems the deployment preview already knew about are listed in Design & Build's
// Validation issues, so they are seen before deploying.
import { describe, expect, it } from 'vitest';
import type { AutoAttendantCallFlow, AutoAttendantSchedule, BuildAutoAttendantRow } from './deployment';
import {
  autoAttendantAfterHoursIssue,
  autoAttendantHangsUpIssue,
  autoAttendantIssues,
  autoAttendantOutsideNumberIssues,
  callQueueHangsUpIssue,
  callQueueIssues,
  callQueueNoAgentsIssue,
  callQueueOutsideNumberIssues,
} from './voice-app-issues';

const GROUP = '11111111-2222-4333-8444-555555555555';
const PERSON = { kind: 'user' as const, upn: 'alex@contoso.test' };
const straightTo = (target: BuildAutoAttendantRow['operator']): AutoAttendantCallFlow => ({ greetings: [], menu: { options: [{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: target ?? undefined }] } });
const hangUp = (greeting?: string): AutoAttendantCallFlow => ({ greetings: greeting ? [{ type: 'Text', text: greeting }] : [], menu: { options: [{ dtmf: 'Automatic', action: 'DisconnectCall' }] } });
const NINE_TO_FIVE: AutoAttendantSchedule = { type: 'weekly', weekly: { monday: [{ start: '09:00', end: '17:00' }], tuesday: [], wednesday: [], thursday: [], friday: [], saturday: [], sunday: [], complement: true } };
type AaRow = Parameters<typeof autoAttendantIssues>[0];
const aa = (over: Partial<AaRow> = {}): AaRow => ({ operator: null, default_call_flow: straightTo(PERSON), after_hours_call_flow: null, holiday_call_flows: [], schedule: null, ...over });
type CqRow = Parameters<typeof callQueueIssues>[0];
const cq = (over: Partial<CqRow> = {}): CqRow => ({ agents: ['alex@contoso.test'], distribution_lists: null, overflow: null, timeout: null, no_agent_action: null, language_id: 'en-GB', ...over });

describe('autoAttendantHangsUpIssue', () => {
  it('flags business hours that only hang up: straight away, after a greeting, or a menu whose every key hangs up', () => {
    expect(autoAttendantHangsUpIssue(aa({ default_call_flow: hangUp() }))).toMatchObject({ code: 'auto_attendant_hangs_up', severity: 'warning', label: 'Every call hangs up' });
    expect(autoAttendantHangsUpIssue(aa({ default_call_flow: hangUp('Thanks for calling') }))?.detail).toContain('cut off after the greeting');
    const allKeysHangUp: AutoAttendantCallFlow = { greetings: [], menu: { options: [{ dtmf: 'Tone1', action: 'DisconnectCall' }, { dtmf: 'Tone2', action: 'DisconnectCall' }] } };
    expect(autoAttendantHangsUpIssue(aa({ default_call_flow: allKeysHangUp }))).not.toBeNull();
    // an empty menu: deployment sends "hang up straight away" in its place
    expect(autoAttendantHangsUpIssue(aa({ default_call_flow: { greetings: [], menu: { options: [] } } }))).not.toBeNull();
  });

  it('has nothing to say when a call can go somewhere, or business hours are not designed yet', () => {
    expect(autoAttendantHangsUpIssue(aa())).toBeNull();
    expect(autoAttendantHangsUpIssue(aa({ default_call_flow: null }))).toBeNull();
    const oneKeyWorks: AutoAttendantCallFlow = { greetings: [], menu: { options: [{ dtmf: 'Tone1', action: 'DisconnectCall' }, { dtmf: 'Tone0', action: 'TransferCallToOperator' }] } };
    expect(autoAttendantHangsUpIssue(aa({ default_call_flow: oneKeyWorks }))).toBeNull();
    expect(autoAttendantHangsUpIssue(aa({ default_call_flow: { greetings: [], menu: { options: [], enableDialByName: true } } }))).toBeNull();
  });
});

describe('autoAttendantAfterHoursIssue', () => {
  it('flags business hours with no after-hours call flow', () => {
    const issue = autoAttendantAfterHoursIssue(aa({ schedule: NINE_TO_FIVE }));
    expect(issue).toMatchObject({ code: 'auto_attendant_after_hours_missing', severity: 'warning', label: 'No after-hours destination' });
    expect(issue?.detail).toContain('nothing says what happens after hours');
  });

  it('flags after hours that hangs up without a word, but not a message then hang up', () => {
    expect(autoAttendantAfterHoursIssue(aa({ schedule: NINE_TO_FIVE, after_hours_call_flow: hangUp() }))?.detail).toContain('without hearing anything');
    expect(autoAttendantAfterHoursIssue(aa({ schedule: NINE_TO_FIVE, after_hours_call_flow: hangUp('We are closed') }))).toBeNull();
  });

  it('names each after-hours key that has nowhere to send the call, including the operator when there is none', () => {
    const cf: AutoAttendantCallFlow = {
      greetings: [],
      menu: {
        options: [
          { dtmf: 'Tone1', action: 'TransferCallToTarget' },
          { dtmf: 'Tone2', action: 'TransferCallToTarget', target: { kind: 'external' } },
          { dtmf: 'Tone3', action: 'TransferCallToTarget', target: PERSON },
          { dtmf: 'Tone0', action: 'TransferCallToOperator' },
        ],
      },
    };
    const detail = autoAttendantAfterHoursIssue(aa({ schedule: NINE_TO_FIVE, after_hours_call_flow: cf }))?.detail;
    expect(detail).toBe('After hours, key 1; After hours, key 2 and After hours, key 0 have nowhere to send the call (calls to the operator need an operator, and none is set). Choose where those calls go.');
    expect(autoAttendantAfterHoursIssue(aa({ schedule: NINE_TO_FIVE, after_hours_call_flow: cf, operator: PERSON }))?.detail).toMatch(/^After hours, key 1 and After hours, key 2 have nowhere/);
  });

  it('has nothing to say when after hours goes somewhere, or the attendant is open all the time', () => {
    expect(autoAttendantAfterHoursIssue(aa({ schedule: NINE_TO_FIVE, after_hours_call_flow: straightTo(PERSON) }))).toBeNull();
    expect(autoAttendantAfterHoursIssue(aa({ schedule: NINE_TO_FIVE, after_hours_call_flow: straightTo({ kind: 'call_queue', buildId: GROUP }) }))).toBeNull();
    expect(autoAttendantAfterHoursIssue(aa())).toBeNull();
    // a shared voicemail with no group is voicemail_group_missing's issue, not this one
    expect(autoAttendantAfterHoursIssue(aa({ schedule: NINE_TO_FIVE, after_hours_call_flow: straightTo({ kind: 'shared_voicemail' }) }))).toBeNull();
  });
});

describe('autoAttendantOutsideNumberIssues', () => {
  it("flags each outside number without '+', says where it is, and offers the '+' form when it can only be that", () => {
    const row = aa({
      operator: { kind: 'external', number: '442079460000' },
      default_call_flow: {
        greetings: [],
        menu: {
          options: [
            { dtmf: 'Tone1', action: 'TransferCallToTarget', target: { kind: 'external', number: '+442079460001' } },
            { dtmf: 'Tone2', action: 'TransferCallToTarget', target: { kind: 'external', number: '02079460002' } },
          ],
        },
      },
      holiday_call_flows: [{ name: 'Christmas', callFlow: straightTo({ kind: 'external', number: 'tel:15555550100' }), schedule: NINE_TO_FIVE }],
    });
    const issues = autoAttendantOutsideNumberIssues(row);
    expect(issues.map((i) => [i.code, i.severity, i.label])).toEqual([
      ['outside_number_format', 'warning', "Number without '+'"],
      ['outside_number_format', 'warning', "Number without '+'"],
      ['outside_number_format', 'warning', "Number without '+'"],
    ]);
    expect(issues[0]!.detail).toMatch(/^The operator sends calls to an outside number, but "442079460000" is not in international format.*It is probably \+442079460000\.$/);
    // a national number: its country is unknown, so nothing is suggested
    expect(issues[1]!.detail).toMatch(/^Business hours, key 2 /);
    expect(issues[1]!.detail).not.toContain('probably');
    expect(issues[2]!.detail).toMatch(/^Holiday "Christmas" sends calls/);
  });

  it('has nothing to say about numbers in international form, people or voice apps', () => {
    expect(autoAttendantOutsideNumberIssues(aa({ operator: { kind: 'external', number: '+1 (555) 555-0100' } }))).toEqual([]);
  });
});

describe('callQueueNoAgentsIssue and callQueueHangsUpIssue', () => {
  it('flags a queue with no agents and no agent group', () => {
    expect(callQueueNoAgentsIssue(cq({ agents: [], distribution_lists: [] }))).toMatchObject({ code: 'call_queue_no_agents', severity: 'warning', label: 'No agents' });
    expect(callQueueHangsUpIssue(cq({ agents: [], distribution_lists: [] }))).toBeNull();
  });

  it('says nothing when the groups are not managed by Voxshift (null): they are unknown, not none', () => {
    expect(callQueueNoAgentsIssue(cq({ agents: [], distribution_lists: null }))).toBeNull();
    expect(callQueueNoAgentsIssue(cq({ agents: [], distribution_lists: undefined }))).toBeNull();
    expect(callQueueHangsUpIssue(cq({ agents: [], distribution_lists: null, no_agent_action: { action: 'Disconnect' } }))).toBeNull();
  });

  it('says callers are hung up, and not also "No agents", when a setting hangs up on a queue nobody answers', () => {
    const row = cq({ agents: [], distribution_lists: [], no_agent_action: { action: 'Disconnect' }, overflow: { action: 'DisconnectWithBusy' }, timeout: { action: 'Forward', target: GROUP } });
    const issue = callQueueHangsUpIssue(row);
    expect(issue).toMatchObject({ code: 'call_queue_hangs_up', severity: 'warning', label: 'Callers hung up' });
    expect(issue?.detail).toContain('"When too many calls are waiting" and "When nobody is available" are set to hang up');
    expect(callQueueNoAgentsIssue(row)).toBeNull();
    expect(callQueueHangsUpIssue(cq({ agents: [], distribution_lists: [], timeout: { action: 'Disconnect' } }))?.detail).toContain('"When someone waits too long" is set to hang up');
  });

  it('has nothing to say when people or a group answer, even if a setting hangs up', () => {
    expect(callQueueNoAgentsIssue(cq())).toBeNull();
    expect(callQueueNoAgentsIssue(cq({ agents: [], distribution_lists: [GROUP] }))).toBeNull();
    expect(callQueueHangsUpIssue(cq({ timeout: { action: 'Disconnect' } }))).toBeNull();
    expect(callQueueHangsUpIssue(cq({ agents: [], distribution_lists: [GROUP], timeout: { action: 'Disconnect' } }))).toBeNull();
  });
});

describe('callQueueOutsideNumberIssues', () => {
  it("flags a forward to an outside number without '+', and leaves people, voice apps and good numbers alone", () => {
    const row = cq({
      overflow: { action: 'Forward', target: '15555550100' },
      timeout: { action: 'Forward', target: 'alex@contoso.test' },
      no_agent_action: { action: 'Forward', target: '+15555550101' },
    });
    const issues = callQueueOutsideNumberIssues(row);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'outside_number_format', severity: 'warning' });
    expect(issues[0]!.detail).toMatch(/^When too many calls are waiting sends calls to an outside number, but "15555550100"/);
    expect(callQueueOutsideNumberIssues(cq({ timeout: { action: 'Forward', target: GROUP } }))).toEqual([]);
    expect(callQueueOutsideNumberIssues(cq({ timeout: { action: 'Voicemail', target: '15555550100' } }))).toEqual([]);
  });
});

describe('the one list for each voice app', () => {
  it('gathers every auto attendant issue, the existing shared voicemail one included', () => {
    const row = aa({ default_call_flow: hangUp(), schedule: NINE_TO_FIVE, operator: { kind: 'external', number: '15555550100' }, after_hours_call_flow: straightTo({ kind: 'shared_voicemail' }) });
    expect(autoAttendantIssues(row).map((i) => i.code)).toEqual(['auto_attendant_hangs_up', 'voicemail_group_missing', 'outside_number_format']);
    expect(autoAttendantIssues(aa())).toEqual([]);
  });

  it('gathers every call queue issue, the existing language, group and voicemail ones included', () => {
    const row = cq({ agents: [], language_id: null, distribution_lists: [], overflow: { action: 'SharedVoicemail' }, timeout: { action: 'Forward', target: '15555550100' } });
    expect(callQueueIssues(row, undefined).map((i) => i.code)).toEqual(['call_queue_no_agents', 'voicemail_group_missing', 'call_queue_language_missing', 'outside_number_format']);
    expect(callQueueIssues(cq({ distribution_lists: ['not-a-group'] }), undefined).map((i) => i.code)).toEqual(['call_queue_group_unknown']);
    expect(callQueueIssues(cq(), new Set())).toEqual([]);
  });
});
