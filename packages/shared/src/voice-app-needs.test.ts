// Site review: a queue, its auto attendants and the main number went out in three separate runs. Each voice app now shows what it
// needs and whether that is ready, and can be deployed together with the pieces that are not in Teams yet.
import { describe, expect, it } from 'vitest';
import type { AutoAttendantCallFlow, BuildAutoAttendantRow } from './deployment';
import { voiceAppNeeds, type VoiceAppNeedsInput } from './voice-app-needs';

const GROUP = '11111111-2222-4333-8444-555555555555';
const transfer = (target: BuildAutoAttendantRow['operator']): AutoAttendantCallFlow => ({ greetings: [], menu: { options: [{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: target ?? undefined }] } });
const aa = (id: string, name: string, flow: AutoAttendantCallFlow | null, resourceAccounts: string[] = []) => ({
  id,
  name,
  operator: null,
  default_call_flow: flow,
  after_hours_call_flow: null,
  holiday_call_flows: [],
  resource_accounts: resourceAccounts,
});
const cq = (id: string, name: string, resourceAccounts: string[] = [], extra: Partial<VoiceAppNeedsInput['callQueues'][number]> = {}) => ({
  id,
  name,
  overflow: null,
  timeout: null,
  no_agent_action: null,
  resource_accounts: resourceAccounts,
  ...extra,
});

function site(live: { aa?: string[]; cq?: string[]; ra?: string[] } = {}): VoiceAppNeedsInput {
  return {
    autoAttendants: [
      // the main number: business hours go to the opening-hours attendant, which sends calls to the queue
      aa('aa-main', 'Main number', transfer({ kind: 'auto_attendant', buildId: 'aa-hours' }), ['ra-main']),
      aa('aa-hours', 'Opening hours', transfer({ kind: 'call_queue', buildId: 'cq-sales' })),
    ],
    callQueues: [
      cq('cq-sales', 'Sales', ['ra-sales'], {
        timeout: { action: 'SharedVoicemail', target: GROUP },
        no_agent_action: { action: 'SharedVoicemail', groupName: 'Sales voicemail' },
      }),
    ],
    resourceAccounts: [
      { id: 'ra-main', name: 'Main number account', upn: 'main@contoso.test' },
      { id: 'ra-sales', name: 'Sales account', upn: 'sales@contoso.test' },
    ],
    live: { autoAttendants: new Set(live.aa ?? []), callQueues: new Set(live.cq ?? []), resourceAccounts: new Set(live.ra ?? []) },
    groupNames: new Map([[GROUP, 'Sales team']]),
  };
}

describe('voiceAppNeeds', () => {
  it('lists what each voice app needs and whether it is ready, in plain words', () => {
    const out = voiceAppNeeds(site({ cq: ['cq-sales'], ra: ['ra-sales'] }));
    const main = out.find((n) => n.rowId === 'aa-main')!;
    expect(main.needs.map((n) => n.text)).toEqual(['Opening hours (auto attendant): not in Teams yet', 'Main number account (resource account): not in Teams yet']);
    expect(main.ready).toBe(false);

    const hours = out.find((n) => n.rowId === 'aa-hours')!;
    expect(hours.needs.map((n) => n.text)).toEqual(['Sales (call queue): in Teams']);
    expect(hours.ready).toBe(true);

    const sales = out.find((n) => n.rowId === 'cq-sales')!;
    expect(sales.live).toBe(true);
    expect(sales.needs.map((n) => [n.text, n.ready])).toEqual([
      ['Sales team (voicemail group): chosen', true],
      ['Sales voicemail (voicemail group): still to be made in Microsoft 365', false],
      ['Sales account (resource account): in Teams', true],
    ]);
  });

  it('deploys a voice app with everything it needs that is not in Teams, through other voice apps that are not either', () => {
    const none = voiceAppNeeds(site()).find((n) => n.rowId === 'aa-main')!;
    expect(none.deployRowIds).toEqual(['aa-main', 'aa-hours', 'cq-sales', 'ra-sales', 'ra-main']);

    // once the queue is in Teams, what it needs is in place for it, so it is not followed
    const queueLive = voiceAppNeeds(site({ cq: ['cq-sales'] })).find((n) => n.rowId === 'aa-main')!;
    expect(queueLive.deployRowIds).toEqual(['aa-main', 'aa-hours', 'ra-main']);

    // everything ready: only the row itself
    const all = voiceAppNeeds(site({ aa: ['aa-main', 'aa-hours'], cq: ['cq-sales'], ra: ['ra-main', 'ra-sales'] })).find((n) => n.rowId === 'aa-main')!;
    expect(all.deployRowIds).toEqual(['aa-main']);
    expect(all.live).toBe(true);
  });

  it('says when shared voicemail has no group, and when a target is no longer on the site', () => {
    const input = site();
    input.autoAttendants.push(aa('aa-vm', 'After hours', transfer({ kind: 'shared_voicemail' })));
    input.autoAttendants.push(aa('aa-gone', 'Old menu', transfer({ kind: 'call_queue', buildId: 'deleted' })));
    const out = voiceAppNeeds(input);
    expect(out.find((n) => n.rowId === 'aa-vm')!.needs.map((n) => n.text)).toEqual(['Voicemail group: none chosen']);
    const gone = out.find((n) => n.rowId === 'aa-gone')!;
    expect(gone.needs.map((n) => [n.text, n.ready])).toEqual([['A call queue: not on this site any more', false]]);
    expect(gone.deployRowIds).toEqual(['aa-gone']);
  });

  it('stops at a loop of voice apps that send calls to each other', () => {
    const input = site();
    input.autoAttendants = [aa('a', 'A', transfer({ kind: 'auto_attendant', buildId: 'b' })), aa('b', 'B', transfer({ kind: 'auto_attendant', buildId: 'a' }))];
    const out = voiceAppNeeds(input);
    expect(out.find((n) => n.rowId === 'a')!.deployRowIds).toEqual(['a', 'b']);
    expect(out.find((n) => n.rowId === 'b')!.deployRowIds).toEqual(['b', 'a']);
  });

  it('counts a queue that redirects to a resource account of the site as needing it', () => {
    const input = site({ ra: ['ra-sales'] });
    input.callQueues.push(cq('cq-overflow', 'Overflow', [], { overflow: { action: 'Forward', target: 'MAIN@contoso.test' } }));
    const out = voiceAppNeeds(input).find((n) => n.rowId === 'cq-overflow')!;
    expect(out.needs.map((n) => n.text)).toEqual(['Main number account (resource account): not in Teams yet']);
    expect(out.deployRowIds).toEqual(['cq-overflow', 'ra-main']);
  });
});
