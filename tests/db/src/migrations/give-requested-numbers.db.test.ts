// Migration 0103: users added with a requested number before their site had a range covering it are given the number - only a free
// one in their own site's ranges, only if they hold none, and each number to the user added first.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { useDb } from '../helpers';

const handle = useDb();
const DIR = join(__dirname, '../../../../packages/db/migrations/tenant');
const SCHEMA = 'tenant_mig0103';

afterAll(async () => {
  await handle.pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
});

describe('migration 0103: give requested numbers', () => {
  it('gives free requested numbers to users waiting for them, and nothing else', async () => {
    const all = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
    const apply = async (files: string[]) => {
      for (const f of files) await handle.pool.query(readFileSync(join(DIR, f), 'utf8').replaceAll('{{SCHEMA}}', SCHEMA));
    };
    const q = async <T = Record<string, unknown>>(sql: string) => (await handle.pool.query(sql.replaceAll('{{S}}', SCHEMA))).rows as T[];
    await handle.pool.query(`CREATE SCHEMA ${SCHEMA}`);
    await apply(all.filter((f) => f < '0103'));

    const [{ id: a }] = await q<{ id: string }>(`INSERT INTO {{S}}.discovery_sites (sitecode, name) VALUES ('AAA','A') RETURNING id`);
    const [{ id: b }] = await q<{ id: string }>(`INSERT INTO {{S}}.discovery_sites (sitecode, name) VALUES ('BBB','B') RETURNING id`);
    const [{ id: ra }] = await q<{ id: string }>(`INSERT INTO {{S}}.discovery_number_ranges (range_start, range_end, kind, sitecode) VALUES ('+441000000001','+441000000004','new','AAA') RETURNING id`);
    const [{ id: rb }] = await q<{ id: string }>(`INSERT INTO {{S}}.discovery_number_ranges (range_start, range_end, kind, sitecode) VALUES ('+442000000001','+442000000001','new','BBB') RETURNING id`);
    await q(`INSERT INTO {{S}}.phone_numbers (range_id, e164, status) VALUES
      ('${ra}','+441000000001','available'), ('${ra}','+441000000002','available'), ('${ra}','+441000000003','parked'), ('${ra}','+441000000004','available'),
      ('${rb}','+442000000001','available')`);
    await q(`UPDATE {{S}}.phone_numbers SET cooling_until = now() + interval '5 days' WHERE e164 = '+441000000004'`);
    const user = async (upn: string, site: string, requested: string | null, at: string) =>
      (await q<{ id: string }>(`INSERT INTO {{S}}.discovery_users (site_id, upn, requested_number, created_at) VALUES ('${site}','${upn}',${requested ? `'${requested}'` : 'NULL'},'${at}') RETURNING id`))[0].id;
    await user('first@x.test', a, '01000 000001', '2026-01-01');
    await user('second@x.test', a, '+441000000001', '2026-01-02');
    await user('parked@x.test', a, '+441000000003', '2026-01-01');
    await user('cooling@x.test', a, '+441000000004', '2026-01-01');
    await user('othersite@x.test', a, '+442000000001', '2026-01-01');
    const holder = await user('holds@x.test', a, '+441000000002', '2026-01-01');
    await q(`INSERT INTO {{S}}.discovery_number_ranges (range_start, range_end, kind, sitecode) VALUES ('+443000000001','+443000000001','new','AAA')`);
    await q(`INSERT INTO {{S}}.phone_numbers (range_id, e164, status, holder_type, holder_id) SELECT id, '+443000000001', 'assigned', 'user', '${holder}' FROM {{S}}.discovery_number_ranges WHERE range_start = '+443000000001'`);
    await user('none@x.test', b, null, '2026-01-01');

    await apply(all.filter((f) => f >= '0103'));

    const rows = await q(
      `SELECT n.e164, n.status, u.upn FROM {{S}}.phone_numbers n LEFT JOIN {{S}}.discovery_users u ON u.id = n.holder_id ORDER BY n.e164`,
    );
    expect(rows).toEqual([
      { e164: '+441000000001', status: 'assigned', upn: 'first@x.test' },
      { e164: '+441000000002', status: 'available', upn: null },
      { e164: '+441000000003', status: 'parked', upn: null },
      { e164: '+441000000004', status: 'available', upn: null },
      { e164: '+442000000001', status: 'available', upn: null },
      { e164: '+443000000001', status: 'assigned', upn: 'holds@x.test' },
    ]);
  });
});
