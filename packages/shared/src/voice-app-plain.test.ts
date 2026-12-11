import { describe, expect, it } from 'vitest';
import type { AutoAttendantCallFlow, BuildAutoAttendantRow, BuildCallQueueRow } from './deployment';
import { autoAttendantHangsUpOnEveryCall, autoAttendantPlainSummary, callFlowHangsUpOnEveryCall, callQueuePlainSummary, voiceAppPlainGroupIds } from './voice-app-plain';

const GROUP = '11111111-2222-3333-4444-555555555555';
const flow = (options: AutoAttendantCallFlow['menu']['options'], extra: Partial<AutoAttendantCallFlow['menu']> = {}, greeting?: string): AutoAttendantCallFlow => ({
  greetings: greeting ? [{ type: 'Text', text: greeting }] : [],
  menu: { options, ...extra },
});
const aa = (o: Partial<BuildAutoAttendantRow> = {}): Pick<BuildAutoAttendantRow, 'operator' | 'default_call_flow' | 'after_hours_call_flow' | 'holiday_call_flows' | 'schedule'> => ({
  operator: null,
  default_call_flow: null,
  after_hours_call_flow: null,
  holiday_call_flows: [],
  schedule: null,
  ...o,
});
const names = { voiceApps: new Map([['call_queue:q1', 'Sales'], ['auto_attendant:a2', 'Support line']]), groups: new Map([[GROUP, 'Reception team']]) };
const weekdays = { type: 'weekly' as const, weekly: { monday: [{ start: '09:00', end: '17:00' }], tuesday: [{ start: '09:00', end: '17:00' }], wednesday: [{ start: '09:00', end: '17:00' }], thursday: [{ start: '09:00', end: '17:00' }], friday: [{ start: '09:00', end: '17:00' }], saturday: [], sunday: [], complement: true } };

describe('auto attendant in plain words', () => {
  it('says when every call is hung up, and flags it', () => {
    const row = aa({ default_call_flow: flow([{ dtmf: 'Automatic', action: 'DisconnectCall' }]) });
    expect(autoAttendantPlainSummary(row)).toEqual(['Every call: hang up']);
    expect(autoAttendantHangsUpOnEveryCall(row)).toBe(true);
  });

  it('counts a greeting-only flow as hanging up, as Teams is sent a hang-up after the greeting', () => {
    const row = aa({ default_call_flow: flow([], {}, 'Thank you for calling.') });
    expect(autoAttendantPlainSummary(row)).toEqual(['Every call: play the greeting, then hang up']);
    expect(autoAttendantHangsUpOnEveryCall(row)).toBe(true);
  });

  it('counts a forward with no target as hanging up', () => {
    expect(callFlowHangsUpOnEveryCall(flow([{ dtmf: 'Automatic', action: 'TransferCallToTarget' }]))).toBe(true);
  });

  it('says where every call is forwarded', () => {
    const row = aa({ default_call_flow: flow([{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: { kind: 'external', number: 'tel:+442079460002' } }]) });
    expect(autoAttendantPlainSummary(row)).toEqual(['Every call: forward to +442079460002']);
    expect(autoAttendantHangsUpOnEveryCall(row)).toBe(false);
  });

  it('lists a menu, the hours and the after-hours flow', () => {
    const row = aa({
      operator: { kind: 'user', upn: 'alex@contoso.test' },
      schedule: weekdays,
      default_call_flow: flow(
        [
          { dtmf: 'Tone1', action: 'TransferCallToTarget', target: { kind: 'call_queue', buildId: 'q1' } },
          { dtmf: 'Tone2', action: 'TransferCallToTarget', target: { kind: 'auto_attendant', buildId: 'a2' } },
          { dtmf: 'Tone0', action: 'TransferCallToOperator' },
        ],
        { prompts: [{ type: 'Text', text: 'For sales press 1' }] },
      ),
      after_hours_call_flow: flow([{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: { kind: 'shared_voicemail', groupId: GROUP } }], {}, 'We are closed.'),
    });
    expect(autoAttendantPlainSummary(row, names)).toEqual([
      'Hours: Mon–Fri 09:00–17:00',
      'Business hours: menu — 1: transfer to call queue Sales, 2: transfer to auto attendant Support line, 0: transfer to the operator (alex@contoso.test)',
      'After hours: play the greeting, then voicemail to group Reception team',
    ]);
    expect(autoAttendantHangsUpOnEveryCall(row)).toBe(false);
  });

  it('only flags business hours: hanging up after hours is a normal design', () => {
    const row = aa({
      schedule: weekdays,
      default_call_flow: flow([{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: { kind: 'call_queue', buildId: 'q1' } }]),
      after_hours_call_flow: flow([{ dtmf: 'Automatic', action: 'DisconnectCall' }]),
    });
    expect(autoAttendantPlainSummary(row, names)).toEqual(['Hours: Mon–Fri 09:00–17:00', 'Business hours: transfer to call queue Sales', 'After hours: hang up']);
    expect(autoAttendantHangsUpOnEveryCall(row)).toBe(false);
  });

  it('ignores an after-hours flow with no schedule, as Teams is never sent it', () => {
    const row = aa({ default_call_flow: flow([{ dtmf: 'Automatic', action: 'DisconnectCall' }]), after_hours_call_flow: flow([{ dtmf: 'Automatic', action: 'DisconnectCall' }]) });
    expect(autoAttendantPlainSummary(row)).toEqual(['Every call: hang up']);
  });

  it('adds holidays, and names a group still to be made', () => {
    const row = aa({
      default_call_flow: flow([{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: { kind: 'user', upn: 'alex@contoso.test' } }]),
      holiday_call_flows: [{ name: 'New Year', schedule: { type: 'fixed', fixed: { ranges: [{ start: '2027-01-01', end: '2027-01-02' }] } }, callFlow: flow([{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: { kind: 'shared_voicemail', groupName: 'Office voicemail' } }]) }],
    });
    expect(autoAttendantPlainSummary(row)).toEqual(['All other times: forward to alex@contoso.test', 'Holiday "New Year": voicemail to group Office voicemail (still to be made)']);
  });

  it('says when there is no call flow yet', () => {
    expect(autoAttendantPlainSummary(aa())).toEqual(['No business-hours call flow yet, so nothing is deployed']);
    expect(autoAttendantHangsUpOnEveryCall(aa())).toBe(false);
  });
});

describe('call queue in plain words', () => {
  const cq = (o: Partial<BuildCallQueueRow> = {}): Pick<BuildCallQueueRow, 'agents' | 'distribution_lists' | 'routing_method' | 'overflow' | 'timeout' | 'no_agent_action'> => ({
    agents: ['a@contoso.test', 'b@contoso.test', 'c@contoso.test'],
    distribution_lists: [GROUP],
    routing_method: 'LongestIdle',
    overflow: null,
    timeout: null,
    no_agent_action: null,
    ...o,
  });

  it('says who it rings, how, and what happens when it cannot answer', () => {
    expect(
      callQueuePlainSummary(
        cq({
          overflow: { action: 'SharedVoicemail', threshold: 2, target: GROUP },
          timeout: { action: 'Forward', threshold: 120, target: '+44 20 7946 0001' },
          no_agent_action: { action: 'Disconnect' },
        }),
        names,
      ),
    ).toEqual([
      'Rings 3 agents and 1 group, longest idle first',
      'Too many waiting (2): voicemail to group Reception team',
      'Waits longer than 120 seconds: forward to +44 20 7946 0001',
      'No agents signed in: hang up',
    ]);
  });

  it('says when nobody answers', () => {
    expect(callQueuePlainSummary(cq({ agents: [], distribution_lists: [], routing_method: 'Attendant' }))[0]).toBe('No agents or groups: nobody answers');
    expect(callQueuePlainSummary(cq({ agents: ['a@contoso.test'], distribution_lists: null, routing_method: 'Serial' }))[0]).toBe('Rings 1 agent, in order');
  });
});

describe('group names to look up', () => {
  it('collects the shared voicemail groups of attendants and queues', () => {
    const a = aa({ default_call_flow: flow([{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: { kind: 'shared_voicemail', groupId: GROUP.toUpperCase() } }]) });
    expect(voiceAppPlainGroupIds([a], [{ overflow: { action: 'SharedVoicemail', target: GROUP }, timeout: null, no_agent_action: { action: 'Forward', target: 'x' } }])).toEqual([GROUP]);
  });
});
