// Site review: eleven "Refresh from Teams" clicks with no record of what changed. A refresh now says what it changed, before and after.
import { describe, expect, it } from 'vitest';
import type { AutoAttendantCallFlow } from './deployment';
import { autoAttendantRefreshChanges, callQueueRefreshChanges, type AutoAttendantRefreshFields, type CallQueueRefreshFields } from './voice-app-refresh';

const GROUP = '11111111-2222-4333-8444-555555555555';
const flow = (greeting: string, options: AutoAttendantCallFlow['menu']['options']): AutoAttendantCallFlow => ({ greetings: [{ type: 'Text', text: greeting }], menu: { options } });

const aa = (over: Partial<AutoAttendantRefreshFields> = {}): AutoAttendantRefreshFields => ({
  language_id: 'en-GB',
  time_zone_id: 'GMT Standard Time',
  voice_id: 'Female',
  voice_response_enabled: false,
  operator: null,
  default_call_flow: flow('Welcome', [
    { dtmf: 'Tone1', action: 'TransferCallToTarget', target: { kind: 'call_queue', buildId: 'cq-sales' } },
    { dtmf: 'Tone2', action: 'DisconnectCall' },
  ]),
  after_hours_call_flow: null,
  holiday_call_flows: [],
  schedule: null,
  authorized_users: null,
  hide_authorized_users: null,
  user_name_extension: null,
  ...over,
});

const cq = (over: Partial<CallQueueRefreshFields> = {}): CallQueueRefreshFields => ({
  language_id: 'en-GB',
  routing_method: 'Attendant',
  agent_alert_time: 30,
  presence_based_routing: true,
  agents: ['alex@contoso.test', 'sam@contoso.test'],
  distribution_lists: null,
  overflow: { action: 'DisconnectWithBusy', threshold: 50 },
  timeout: { action: 'Disconnect', threshold: 1200 },
  no_agent_action: { action: 'Queue' },
  no_agent_apply_to: null,
  authorized_users: null,
  hide_authorized_users: null,
  voicemail_triage_template_id: null,
  ...over,
});

const names = { voiceApps: new Map([['cq-sales', 'Sales'], ['cq-support', 'Support']]), groups: new Map([[GROUP, 'Support voicemail']]) };

describe('autoAttendantRefreshChanges', () => {
  it('finds nothing when the refresh read back what was saved, whatever the order or empty values', () => {
    const before = aa({ default_call_flow: { ...aa().default_call_flow!, menu: { ...aa().default_call_flow!.menu, enableDialByName: false, prompts: [] } } });
    expect(autoAttendantRefreshChanges(before, aa(), names)).toEqual([]);
  });

  it('names each setting that changed, with the value before and after in plain words', () => {
    const after = aa({
      time_zone_id: 'Romance Standard Time',
      default_call_flow: flow('Hello and welcome', [
        { dtmf: 'Tone1', action: 'TransferCallToTarget', target: { kind: 'call_queue', buildId: 'cq-support' } },
        { dtmf: 'Tone2', action: 'DisconnectCall' },
        { dtmf: 'Tone3', action: 'TransferCallToTarget', target: { kind: 'shared_voicemail', groupId: GROUP } },
      ]),
      schedule: { type: 'weekly', weekly: { monday: [{ start: '09:00', end: '17:00' }], tuesday: [], wednesday: [], thursday: [], friday: [], saturday: [], sunday: [] } },
      holiday_call_flows: [{ name: 'Christmas', callFlow: flow('Closed', []), schedule: { type: 'fixed', fixed: { ranges: [{ start: '2026-12-25', end: '2026-12-26' }] } } }],
    });
    expect(autoAttendantRefreshChanges(aa(), after, names)).toEqual([
      { field: 'Time zone', before: 'GMT Standard Time', after: 'Romance Standard Time' },
      { field: 'Business hours', before: 'None', after: 'Mon 09:00–17:00' },
      { field: 'Business hours call flow: greeting', before: '"Welcome"', after: '"Hello and welcome"' },
      { field: 'Business hours call flow: key 1', before: 'Transfer to Sales (call queue)', after: 'Transfer to Support (call queue)' },
      { field: 'Business hours call flow: key 3', before: 'No option', after: 'Transfer to Shared voicemail (Support voicemail)' },
      { field: 'Holidays', before: 'None', after: 'Christmas' },
    ]);
  });
});

describe('callQueueRefreshChanges', () => {
  it('finds nothing when only the order of agents differs', () => {
    expect(callQueueRefreshChanges(cq(), cq({ agents: ['SAM@contoso.test', 'alex@contoso.test'] }), names)).toEqual([]);
  });

  it('says what changed on agents and the exception actions', () => {
    const after = cq({
      agent_alert_time: 20,
      agents: ['alex@contoso.test', 'jo@contoso.test'],
      timeout: { action: 'SharedVoicemail', threshold: 120, target: GROUP },
      no_agent_action: { action: 'Forward', target: 'tel:+442079460000' },
    });
    expect(callQueueRefreshChanges(cq(), after, names)).toEqual([
      { field: 'Agent alert time', before: '30 seconds', after: '20 seconds' },
      { field: 'Agents', before: 'alex@contoso.test, sam@contoso.test', after: 'alex@contoso.test, jo@contoso.test' },
      { field: 'When someone waits too long', before: 'Disconnect after 1200 seconds', after: 'Shared voicemail (Support voicemail) after 120 seconds' },
      { field: 'When nobody is available', before: 'Keep the call in the queue', after: 'Redirect to +442079460000' },
    ]);
  });
});
