// The deployment preview's plain-language lines for call queues and auto attendants, and its hang-up flag (docs/DEPLOYMENT.md,
// "Plain-language preview of voice apps").
import { beforeAll, describe, expect, it } from 'vitest';
import { previewSiteChanges } from '@tvmf/db';
import { seedCustomer, seedSite, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let siteId: string;
const GROUP = '22222222-3333-4444-8555-666666666666';

beforeAll(async () => {
  c = await seedCustomer(handle);
  siteId = (await seedSite(c.s)).id;
  await c.s.insertInto('tenant_groups').values({ object_id: GROUP, display_name: 'Reception team' } as never).execute();
  const queue = await c.s
    .insertInto('build_call_queues')
    .values({
      site_id: siteId,
      name: 'Sales',
      routing_method: 'LongestIdle',
      agent_alert_time: 20,
      presence_based_routing: true,
      agents: JSON.stringify(['alex@contoso.test']),
      resource_accounts: '[]',
      overflow: JSON.stringify({ action: 'SharedVoicemail', threshold: 2, target: GROUP }),
      timeout: '{}',
      no_agent_action: '{}',
    } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  const aa = (name: string, defaultFlow: unknown) => ({
    site_id: siteId,
    name,
    language_id: 'en-GB',
    time_zone_id: 'GMT Standard Time',
    resource_accounts: JSON.stringify([]),
    config: {},
    holiday_call_flows: JSON.stringify([]),
    default_call_flow: JSON.stringify(defaultFlow),
  });
  await c.s
    .insertInto('build_auto_attendants')
    .values([
      aa('Main line', { greetings: [], menu: { options: [{ dtmf: 'Automatic', action: 'DisconnectCall' }] } }),
      aa('Front desk', { greetings: [], menu: { options: [{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: { kind: 'call_queue', buildId: queue.id } }] } }),
    ] as never)
    .execute();
});

describe('plain-language lines in the deployment preview', () => {
  it('says what callers meet, and flags an attendant that hangs up on every call', async () => {
    const rows = await previewSiteChanges(c.s, { siteId, sheets: ['call_queues', 'auto_attendants'] });
    const by = (name: string) => rows.find((r) => r.upn === name);
    expect(by('Sales')?.plain).toEqual(['Rings 1 agent, longest idle first', 'Too many waiting (2): voicemail to group Reception team']);
    expect(by('Main line')).toMatchObject({ plain: ['Every call: hang up'], hangsUpOnEveryCall: true });
    expect(by('Front desk')).toMatchObject({ plain: ['Every call: transfer to call queue Sales'], hangsUpOnEveryCall: false });
  });
});
