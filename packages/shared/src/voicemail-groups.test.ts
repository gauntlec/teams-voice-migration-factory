// Feature request "Track Microsoft 365 voicemail groups that still need to be made": the name Site Data gave is kept through import,
// and every shared voicemail with no group chosen becomes a Validation issue until a group is picked.
import { describe, expect, it } from 'vitest';
import type { AutoAttendantCallFlow, BuildAutoAttendantRow, BuildCallQueueRow } from './deployment';
import { autoAttendantVoicemailGaps, callQueueVoicemailGaps, voicemailGroupIssue } from './voicemail-groups';
import { convertCallQueueWizard } from './wizard-convert';

const GROUP = '11111111-2222-4333-8444-555555555555';
const straightTo = (target: BuildAutoAttendantRow['operator']): AutoAttendantCallFlow => ({ greetings: [], menu: { options: [{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: target ?? undefined }] } });
type AaGapRow = Parameters<typeof autoAttendantVoicemailGaps>[0];
type CqGapRow = Parameters<typeof callQueueVoicemailGaps>[0];

describe('autoAttendantVoicemailGaps', () => {
  it('finds each shared voicemail with no group, says where it is, and keeps the name asked for', () => {
    const row: AaGapRow = {
      operator: { kind: 'shared_voicemail' },
      default_call_flow: {
        greetings: [],
        menu: {
          options: [
            { dtmf: 'Tone1', action: 'TransferCallToTarget', target: { kind: 'shared_voicemail', groupId: GROUP } },
            { dtmf: 'Tone2', action: 'TransferCallToTarget', target: { kind: 'shared_voicemail', groupName: 'Sales voicemail' } },
            { dtmf: 'Tone3', action: 'DisconnectCall' },
          ],
        },
      },
      after_hours_call_flow: straightTo({ kind: 'shared_voicemail', groupName: ' Reception voicemail ' }),
      holiday_call_flows: [{ name: 'Christmas', callFlow: straightTo({ kind: 'shared_voicemail' }), schedule: { name: 'Christmas', type: 'Fixed' } as never }],
    };
    expect(autoAttendantVoicemailGaps(row)).toEqual([
      { where: 'The operator' },
      { where: 'Business hours, key 2', groupName: 'Sales voicemail' },
      { where: 'After hours', groupName: 'Reception voicemail' },
      { where: 'Holiday "Christmas"' },
    ]);
  });

  it('has nothing to say once every group is chosen', () => {
    const row: AaGapRow = { operator: null, default_call_flow: straightTo({ kind: 'shared_voicemail', groupId: GROUP, groupName: 'Old name' }), after_hours_call_flow: null, holiday_call_flows: [] };
    expect(autoAttendantVoicemailGaps(row)).toEqual([]);
  });
});

describe('callQueueVoicemailGaps', () => {
  it('finds shared voicemail actions with no group, in the Site Data wizard words', () => {
    const row: CqGapRow = {
      overflow: { action: 'SharedVoicemail', groupName: 'Queue voicemail' },
      timeout: { action: 'SharedVoicemail', target: GROUP },
      no_agent_action: { action: 'SharedVoicemail', target: 'not a group id' },
    };
    expect(callQueueVoicemailGaps(row)).toEqual([{ where: 'When too many calls are waiting', groupName: 'Queue voicemail' }, { where: 'When nobody is available' }]);
    expect(callQueueVoicemailGaps({ overflow: { action: 'Disconnect' }, timeout: null, no_agent_action: null } as CqGapRow)).toEqual([]);
  });
});

describe('voicemailGroupIssue', () => {
  it('names the group to make and what happens until it is chosen', () => {
    const named = voicemailGroupIssue({ where: 'After hours', groupName: 'Reception voicemail' }, 'auto-attendant');
    expect(named).toMatchObject({ code: 'voicemail_group_missing', severity: 'warning', label: 'Voicemail group to make' });
    expect(named.detail).toBe(
      'After hours sends calls to shared voicemail, but no Microsoft 365 group is chosen. Site Data asked for the group "Reception voicemail": make it in Microsoft 365 if it doesn\'t exist yet, then choose it here. A live deployment leaves this auto attendant out until then.',
    );
    const unnamed = voicemailGroupIssue({ where: 'When nobody is available' }, 'call-queue');
    expect(unnamed.label).toBe('No voicemail group');
    expect(unnamed.detail).toMatch(/Choose the Microsoft 365 group here\. This queue won't deploy correctly until then\.$/);
  });
});

describe('call queue import', () => {
  it('keeps the group name typed in Site Data, and uses a typed group id as the group', () => {
    const base = {
      languageId: 'en-GB',
      agents: [],
      routingMethod: 'Attendant',
      presenceBasedRouting: false,
      agentAlertTime: 30,
      overflowThreshold: 10,
      timeoutThreshold: 300,
      noAgentsApplyTo: 'AllCalls',
      timeout: { action: 'SharedVoicemail', forwardTo: GROUP },
      noAgents: { action: 'Queue' },
    } as const;
    const { value, warnings } = convertCallQueueWizard({ ...base, overflow: { action: 'SharedVoicemail', forwardTo: 'Queue voicemail' } } as never, { siteId: 's', name: 'Sales' });
    expect(value.overflow).toMatchObject({ action: 'SharedVoicemail', groupName: 'Queue voicemail' });
    expect(value.overflow?.target).toBeUndefined();
    expect(value.timeout).toMatchObject({ action: 'SharedVoicemail', target: GROUP });
    expect(value.timeout).not.toHaveProperty('groupName');
    expect(warnings.join(' ')).toMatch(/shared voicemail \("Queue voicemail"\) needs its Microsoft 365 group chosen/);
    expect(callQueueVoicemailGaps(value as unknown as BuildCallQueueRow)).toEqual([{ where: 'When too many calls are waiting', groupName: 'Queue voicemail' }]);
  });
});
