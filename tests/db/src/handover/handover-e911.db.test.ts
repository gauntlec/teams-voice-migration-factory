// E911 chunk C5 (docs/E911-LOCATIONS.md): the handover pack's Emergency Calling (E911) section.
import { beforeAll, describe, expect, it } from 'vitest';
import type { HandoverBlock } from '@tvmf/shared';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildE911PoliciesService } from '../../../../apps/api/src/modules/build/build-e911-policies.service';
import { BuildE911Service } from '../../../../apps/api/src/modules/build/build-e911.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { E911CollectService } from '../../../../apps/api/src/modules/data-collection/e911-collect.service';
import { e911HandoverBlocks } from '../../../../apps/api/src/modules/handover/handover-e911';
import { seedCustomer, seedUser, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let us: { id: string; sitecode: string };
let uk: { id: string; sitecode: string };

const table = (blocks: HandoverBlock[], caption: string) => blocks.find((b) => b.kind === 'table' && b.caption === caption) as Extract<HandoverBlock, { kind: 'table' }>;

beforeAll(async () => {
  c = await seedCustomer(handle, { name: 'Contoso' });
  const pm = await seedUser(handle, 'PROJECT_MANAGER');
  const audit = new AuditService(handle.db);
  const dc = new DataCollectionService(handle.db, audit);
  const collect = new E911CollectService(handle.db, audit, dc);
  const site = await dc.addSite(c.t, pm, { sitecode: 'US01', country: 'United States', address: '1 Main St, Springfield, IL 62701', additionalAddresses: [] }, true);
  us = { id: site.id, sitecode: 'US01' };
  uk = { id: (await dc.addSite(c.t, pm, { sitecode: 'UK01', country: 'United Kingdom', address: '10 High St, London SW1A 1AA', additionalAddresses: [] }, true)).id, sitecode: 'UK01' };
  await c.s.updateTable('discovery_sites').set({ latitude: 39.8, longitude: -89.6 } as never).where('id', '=', us.id).execute();
  await c.s
    .insertInto('tenant_objects')
    .values({ object_type: 'civic_address', object_key: 'ca-main', display_name: 'x', data: { CivicAddressId: 'ca-main', HouseNumber: '1', StreetName: 'Main', StreetSuffix: 'St', City: 'Springfield', StateOrProvince: 'IL', PostalCode: '62701', CountryOrRegion: 'US', ValidationStatus: 'Validated', DefaultLocationId: 'loc-main' } } as never)
    .execute();
  await c.s.insertInto('tenant_objects').values({ object_type: 'phone_number', object_key: '+12065550101', display_name: 'x', data: { TelephoneNumber: '+12065550101', LocationId: 'loc-main' } } as never).execute();
  const floor = await collect.add(c.t, pm, 'places', { site_id: us.id, name: 'Floor 2' });
  await new BuildE911Service(handle.db, audit).split(c.t, pm, us.id, 'main');
  await new BuildE911PoliciesService(handle.db, audit).createCalling(c.t, pm, { site_id: us.id, notification_mode: 'NotificationOnly', notification_group: ['desk@contoso.test'] });
  await c.s.insertInto('build_users').values({ site_id: us.id, upn: 'ann@contoso.test', e164: '+12065550101', number_type: 'CallingPlan' } as never).execute();
  await c.s.insertInto('build_users').values({ site_id: us.id, upn: 'bob@contoso.test', e164: '+12065550102', number_type: 'CallingPlan', emergency_place: floor.id } as never).execute();
});

describe('the Emergency Calling (E911) section', () => {
  it('lists the addresses, the policy, and where each number\'s location came from', async () => {
    const blocks = await e911HandoverBlocks(c.s, [us]);
    expect(table(blocks, 'US01 Emergency Addresses Table').rows).toEqual([['Main address', '1 Main St, Springfield, IL 62701, US', 'In Teams (Validated)', 'Floor 2']]);
    const policies = blocks.find((b) => b.kind === 'labels') as Extract<HandoverBlock, { kind: 'labels' }>;
    expect(policies.rows).toContainEqual(['Emergency calling policy', 'E911-US01']);
    expect(table(blocks, 'US01 Number Emergency Locations Table').rows).toEqual([
      ['+12065550101', 'ann@contoso.test', 'Main address, whole building', "The site's default", 'Yes'],
      ['+12065550102', 'bob@contoso.test', 'Floor 2 (Main address)', 'Chosen in Design & Build', "Waiting: The place isn't in Teams yet; the next deployment creates it."],
    ]);
    const checklist = blocks.filter((b) => b.kind === 'bullets').at(-1) as Extract<HandoverBlock, { kind: 'bullets' }>;
    expect(checklist.items.some((i) => i.includes('933'))).toBe(true);
  });

  it('says so when no site has E911 on', async () => {
    expect(await e911HandoverBlocks(c.s, [uk])).toEqual([{ kind: 'text', text: 'Emergency calling (E911) was not set up through Voxshift for these sites.' }]);
  });
});
