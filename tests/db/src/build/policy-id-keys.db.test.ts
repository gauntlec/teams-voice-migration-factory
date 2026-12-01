// A policy_ids patch may name any key (the schema is a record), so only real policy kinds are kept: '__proto__' or a made-up key is dropped.
import { beforeAll, describe, expect, it } from 'vitest';
import { buildIdentityPatchSchema } from '@tvmf/shared';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { seedCustomer, seedSite, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let build: BuildService;
let engineer: Awaited<ReturnType<typeof seedUser>>;
let siteId: string;

beforeAll(async () => {
  c = await seedCustomer(handle);
  engineer = await seedUser(handle, 'ENGINEER');
  siteId = (await seedSite(c.s, { sitecode: 'NYC01' })).id;
  build = new BuildService(handle.db, new AuditService(handle.db), new BuildValidationService(handle.db), unused('discovery'), unused('documentBuilder'), unused('files'));
});

describe('policy_ids keys', () => {
  it('keeps the real policy kinds and drops __proto__ and unknown keys', async () => {
    const pol = await c.s.insertInto('tenant_objects').values({ object_type: 'policy', object_key: 'TeamsCallingPolicy:AllowCalling', display_name: 'AllowCalling', data: {} } as never).returning('id').executeTakeFirstOrThrow();
    const policy = await c.s.insertInto('tenant_policies').values({ object_id: pol.id, policy_type: 'TeamsCallingPolicy', identity: 'Tag:AllowCalling', name: 'AllowCalling', data: {} } as never).returning('id').executeTakeFirstOrThrow();
    const row = await c.s.insertInto('build_users').values({ site_id: siteId, upn: 'ann@contoso.test' } as never).returning('id').executeTakeFirstOrThrow();

    // Parsed from raw JSON the way a request body is, so '__proto__' arrives as an ordinary key.
    const body = buildIdentityPatchSchema.parse(
      JSON.parse(`{"policy_ids":{"__proto__":null,"constructor":null,"made_up_policy":null,"calling_policy":"${policy.id}"}}`),
    );
    await build.updateUser(c.t, engineer, row.id, body);

    const saved = await c.s.selectFrom('build_users').select(['policy_ids', 'policies']).where('id', '=', row.id).executeTakeFirstOrThrow();
    expect(saved.policy_ids).toEqual({ calling_policy: policy.id });
    expect(saved.policies).toEqual({ calling_policy: 'AllowCalling' });
  });
});
