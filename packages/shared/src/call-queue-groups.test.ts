import { describe, expect, it } from 'vitest';
import {
  callQueueRowWarnings,
  liveCallQueueDirectAgentIds,
  liveCallQueueGroupIds,
  planCallQueueRow,
  PS_EMPTY_ARRAY,
  renderCommand,
  type BuildCallQueueRow,
  type CallQueueLiveState,
  type CmdletInvocation,
} from './deployment';
import { buildCallQueueFlowGraphFromDesign, buildCallQueueFlowGraphFromLive, callQueueAgentCount } from './call-flow-graph';
import { convertCallQueueWizard } from './wizard-convert';
import { buildCallQueueToWizard, callQueueToWizard } from './voice-app-wizard';
import { callQueueGroupIssue } from './validation-issues';
import { callQueueFields } from './voice-app-summary';
import { groupToQueueAnswers, queueAnswersToGroup } from './call-flows-visual';
import type { CallQueueWizardAnswers } from './wizard';

// Placeholder ids only.
const G1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const G2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const U1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const U2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const M1 = 'cccccccc-0000-4000-8000-000000000001';

const row = (over: Partial<BuildCallQueueRow> = {}): BuildCallQueueRow => ({
  id: 'q1',
  name: 'Support',
  routing_method: 'Attendant',
  agent_alert_time: 30,
  presence_based_routing: true,
  agents: [],
  overflow: null,
  timeout: null,
  no_agent_action: null,
  no_agent_apply_to: null,
  language_id: 'en-GB',
  resource_accounts: [],
  ...over,
});
const live = (over: Partial<CallQueueLiveState> = {}): CallQueueLiveState => ({
  identity: 'cq-live',
  routingMethod: 'Attendant',
  agentAlertTime: 30,
  presenceBasedRouting: true,
  agentObjectIds: [],
  distributionListIds: [],
  languageId: 'en-GB',
  ...over,
});
const call = (calls: CmdletInvocation[], cmdlet: string) => calls.find((c) => c.cmdlet === cmdlet);

describe('call queue group agents - deployment', () => {
  it('creates a queue with its groups as -DistributionLists', () => {
    const calls = planCallQueueRow(row({ distribution_lists: [G1, G2] }), new Map(), new Map());
    const create = call(calls, 'New-CsCallQueue')!;
    expect(create.parameters.DistributionLists).toEqual([G1, G2]);
    expect(renderCommand(create)).toContain(`-DistributionLists`);
    expect(renderCommand(create)).toContain(G1);
  });

  it('leaves groups out when the design does not manage them, or has none on a new queue', () => {
    expect(call(planCallQueueRow(row(), new Map(), new Map()), 'New-CsCallQueue')!.parameters).not.toHaveProperty('DistributionLists');
    expect(call(planCallQueueRow(row({ distribution_lists: null }), new Map(), new Map()), 'New-CsCallQueue')!.parameters).not.toHaveProperty('DistributionLists');
    expect(call(planCallQueueRow(row({ distribution_lists: [] }), new Map(), new Map()), 'New-CsCallQueue')!.parameters).not.toHaveProperty('DistributionLists');
  });

  it('a queue with groups and no people still deploys the groups (people are not required)', () => {
    const calls = planCallQueueRow(row({ agents: [], distribution_lists: [G1] }), new Map(), new Map());
    expect(call(calls, 'New-CsCallQueue')!.parameters.DistributionLists).toEqual([G1]);
    expect(callQueueRowWarnings(row({ agents: [], distribution_lists: [G1] }), new Map(), new Map()).join(' ')).not.toMatch(/agent/i);
  });

  it('compares groups with live in any order and case, and changes nothing when they match', () => {
    expect(planCallQueueRow(row({ distribution_lists: [G1, G2] }), new Map(), new Map(), live({ distributionListIds: [G2.toUpperCase(), G1] }))).toEqual([]);
  });

  it('names a group difference and sets the design groups', () => {
    const calls = planCallQueueRow(row({ distribution_lists: [G1] }), new Map(), new Map(), live({ distributionListIds: [G2] }));
    const set = call(calls, 'Set-CsCallQueue')!;
    expect(set.differences).toEqual([{ setting: 'Agent groups', design: G1, teams: G2 }]);
    expect(set.parameters.DistributionLists).toEqual([G1]);
  });

  it('removes live groups with an explicit empty list when the design has none', () => {
    const calls = planCallQueueRow(row({ distribution_lists: [] }), new Map(), new Map(), live({ distributionListIds: [G1] }));
    const set = call(calls, 'Set-CsCallQueue')!;
    expect(set.differences).toEqual([{ setting: 'Agent groups', design: 'None', teams: G1 }]);
    expect(set.parameters.DistributionLists).toEqual(PS_EMPTY_ARRAY);
    expect(renderCommand(set)).toContain('-DistributionLists @()');
  });

  it('leaves live groups alone when the design does not manage them', () => {
    expect(planCallQueueRow(row({ distribution_lists: null }), new Map(), new Map(), live({ distributionListIds: [G1] }))).toEqual([]);
  });

  it('only sends well-formed group ids, and names the rest', () => {
    const r = row({ distribution_lists: [G1, 'Sales team'] });
    expect(call(planCallQueueRow(r, new Map(), new Map()), 'New-CsCallQueue')!.parameters.DistributionLists).toEqual([G1]);
    expect(callQueueRowWarnings(r, new Map(), new Map()).find((w) => w.includes('Sales team'))).toMatch(/not group object ids/);
  });

  it('keeps the unresolved-agent warning to people only', () => {
    const warnings = callQueueRowWarnings(row({ agents: ['nobody@contoso.test'], distribution_lists: [G1] }), new Map(), new Map());
    const agentWarning = warnings.find((w) => w.includes('agent UPN'));
    expect(agentWarning).toContain('1 agent UPN(s)');
    expect(agentWarning).toContain('nobody@contoso.test');
    expect(agentWarning).not.toContain(G1);
  });

  it('warns about a group the Discovery group list does not have, only when there is a list', () => {
    const r = row({ distribution_lists: [G1, G2] });
    expect(callQueueRowWarnings(r, new Map(), new Map()).some((w) => w.includes('group list'))).toBe(false);
    const warnings = callQueueRowWarnings(r, new Map(), new Map(), new Set([G1]));
    expect(warnings.find((w) => w.includes('group list'))).toContain(G2);
    expect(warnings.find((w) => w.includes('group list'))).not.toContain(G1);
  });
});

describe('call queue group agents - live', () => {
  const data = {
    Identity: 'cq-live',
    DistributionLists: [G1],
    Users: [U1],
    // Teams' Agents includes the members of the group
    Agents: [{ ObjectId: U1 }, { ObjectId: M1 }],
  };

  it('reads groups, and the people added directly rather than every group member', () => {
    expect(liveCallQueueGroupIds(data)).toEqual([G1]);
    expect(liveCallQueueDirectAgentIds(data)).toEqual([U1]);
  });

  it('reads Agents as before for a queue with no groups', () => {
    expect(liveCallQueueDirectAgentIds({ Agents: [{ ObjectId: U1 }, { ObjectId: U2 }], Users: [] })).toEqual([U1, U2]);
    expect(liveCallQueueGroupIds({ Agents: [] })).toEqual([]);
  });

  it('draws groups in the queue agents box, named when the caller knows the name', () => {
    const g = buildCallQueueFlowGraphFromLive({ name: 'Support', data }, new Map([[U1.toLowerCase(), 'ann@contoso.test'], [G1, 'Support team']]));
    const queue = g.nodes.find((n) => n.kind === 'call_queue');
    expect(queue?.agents).toEqual(['ann@contoso.test']);
    expect(queue?.agentGroups).toEqual([{ name: 'Support team' }]);
    const unnamed = buildCallQueueFlowGraphFromLive({ name: 'Support', data });
    expect(unnamed.nodes.find((n) => n.kind === 'call_queue')?.agentGroups).toEqual([{ name: G1 }]);
  });

  it('lists a group with its members when the caller knows them, and names a shared voicemail group', () => {
    const vm = { ...data, OverflowAction: 'SharedVoicemail', OverflowActionTarget: { Id: G2, Type: 5 } };
    const groups = new Map([
      [G1, { name: 'Support team', members: ['Alex Example', 'Sam Example'] }],
      [G2, { name: 'Support voicemail' }],
    ]);
    const g = buildCallQueueFlowGraphFromLive({ name: 'Support', data: vm }, undefined, undefined, groups);
    const queue = g.nodes.find((n) => n.kind === 'call_queue')!;
    expect(queue.agentGroups).toEqual([{ name: 'Support team', members: ['Alex Example', 'Sam Example'] }]);
    expect(callQueueAgentCount(queue)).toBe(3);
    expect(g.nodes.find((n) => n.id === `group:${G2}`)?.sublabel).toBe('Support voicemail');
  });

  it('carries groups into the wizard answers, not their members as people', () => {
    const { answers } = callQueueToWizard(data, { personOf: (id) => (id === U1 ? 'ann@contoso.test' : id === M1 ? 'member@contoso.test' : undefined) });
    expect(answers?.agents).toEqual(['ann@contoso.test']);
    expect(answers?.agentGroups).toEqual([G1]);
  });

  it('lists groups in the voice app summary', () => {
    expect(callQueueFields(data, (id) => (id === G1 ? 'Support team' : undefined)).who_answers).toContain('Groups: Support team');
  });
});

describe('call queue group agents - design', () => {
  it('draws group agents in the queue agents box, after the people', () => {
    const g = buildCallQueueFlowGraphFromDesign({ buildId: 'cq-1', name: 'Sales', overflow: null, timeout: null, noAgentAction: null, agents: ['amy@contoso.test'], agentGroups: ['Sales team', G2] });
    expect(g.nodes[0]).toMatchObject({ agents: ['amy@contoso.test'], agentGroups: [{ name: 'Sales team' }, { name: G2 }] });
  });

  it('draws a queue with only groups, with their members when known', () => {
    const g = buildCallQueueFlowGraphFromDesign({ buildId: 'cq-1', name: 'Sales', overflow: null, timeout: null, noAgentAction: null, agentGroups: [{ name: 'Sales team', members: ['Alex Example'] }] });
    expect(g.nodes[0]).toMatchObject({ agentGroups: [{ name: 'Sales team', members: ['Alex Example'] }] });
    expect(g.nodes[0]!.agents).toBeUndefined();
  });

  const answers: CallQueueWizardAnswers = {
    languageId: 'en-GB',
    agents: [],
    agentGroups: [G1, ' ', G1.toUpperCase(), 'Typed name'],
    routingMethod: 'Attendant',
    presenceBasedRouting: true,
    agentAlertTime: 30,
    overflowThreshold: 50,
    overflow: { action: 'DisconnectWithBusy' },
    timeoutThreshold: 1200,
    timeout: { action: 'Disconnect' },
    noAgents: { action: 'Queue' },
    noAgentsApplyTo: 'AllCalls',
  };

  it('the wizard brings groups into Design & Build, once each, and names anything that is not a group id', () => {
    const { value, warnings } = convertCallQueueWizard(answers, { siteId: 's', name: 'Sales' });
    expect(value.distribution_lists).toEqual([G1]);
    expect(warnings.some((w) => w.includes('Typed name'))).toBe(true);
  });

  it('a wizard capture with no groups leaves them unmanaged', () => {
    const { value } = convertCallQueueWizard({ ...answers, agentGroups: undefined }, { siteId: 's', name: 'Sales' });
    expect(value).not.toHaveProperty('distribution_lists');
  });

  it('copies groups back to Site Data with the queue', () => {
    expect(buildCallQueueToWizard({ agents: [], distribution_lists: [G1, G2] }).answers?.agentGroups).toEqual([G1, G2]);
    expect(buildCallQueueToWizard({ agents: [] }).answers).not.toHaveProperty('agentGroups');
  });

  it('the Call flows preview keeps a queue groups through a save', () => {
    const group = queueAnswersToGroup({ flowId: 'f1', name: 'Sales', answers: { ...answers, agentGroups: [G1] } });
    expect(group.agentGroups).toEqual([G1]);
    expect(groupToQueueAnswers(group).agentGroups).toEqual([G1]);
  });
});

describe('callQueueGroupIssue', () => {
  it('flags a group the Discovery group list does not have', () => {
    expect(callQueueGroupIssue({ distribution_lists: [G1, G2] }, new Set([G1]))).toMatchObject({ code: 'call_queue_group_unknown', severity: 'warning' });
    expect(callQueueGroupIssue({ distribution_lists: [G1, G2] }, new Set([G1]))?.detail).toContain(G2);
  });

  it('says nothing when every group is known, there is no list, or no groups', () => {
    expect(callQueueGroupIssue({ distribution_lists: [G1.toUpperCase()] }, new Set([G1]))).toBeNull();
    expect(callQueueGroupIssue({ distribution_lists: [G1] }, undefined)).toBeNull();
    expect(callQueueGroupIssue({ distribution_lists: null }, new Set())).toBeNull();
  });
});
