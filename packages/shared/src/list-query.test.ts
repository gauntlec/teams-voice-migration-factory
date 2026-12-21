import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { gatherListFilters, LIST_COLUMN_KEY, listQueryEntries, nextListSort, withListQuery } from './list-query';
import { TENANT_POLICY_TYPES, tenantPolicyColumnKey } from './domain';
import { buildListQuerySchema, discoveryListQuerySchema } from './dto';
import { BUILD_VALIDATION_FILTERS, matchesValidationFilter } from './validation-issues';
import type { BuildRowValidation } from './index';

const SITE = '11111111-1111-4111-8111-111111111111';

describe('list query: sort and column filters', () => {
  it('gathers f.<column> parameters into filters, one value or several', () => {
    expect(gatherListFilters({ siteId: SITE, 'f.upn': 'alex', 'f.number_type': ['DirectRouting', 'CallingPlan'], 'f.blank': '' })).toEqual({
      siteId: SITE,
      filters: { upn: ['alex'], number_type: ['DirectRouting', 'CallingPlan'] },
    });
    expect(gatherListFilters({ siteId: SITE })).toEqual({ siteId: SITE });
  });

  it('parses sort, direction and filters on the Site Data and Design & Build list queries', () => {
    const q = buildListQuerySchema.parse({ siteId: SITE, sort: 'policies.dial_plan', dir: 'desc', 'f.migration_wave': 'Wave1', page: '2' });
    expect(q).toMatchObject({ siteId: SITE, sort: 'policies.dial_plan', dir: 'desc', filters: { migration_wave: ['Wave1'] }, page: 2, limit: 200 });
    expect(discoveryListQuerySchema.parse({ siteId: SITE, 'f.tenant_user_id': 'linked' })).toMatchObject({ filters: { tenant_user_id: ['linked'] }, page: 1, limit: 50 });
    // no sort or filter: as before
    expect(buildListQuerySchema.parse({ siteId: SITE })).not.toHaveProperty('filters');
  });

  it('refuses a column name that could be anything but a column', () => {
    for (const bad of ['upn; drop table x', 'Upn', '1upn', 'policies.dial_plan.x', '../x']) {
      expect(() => buildListQuerySchema.parse({ siteId: SITE, sort: bad })).toThrow();
      expect(() => buildListQuerySchema.parse({ siteId: SITE, [`f.${bad}`]: 'x' })).toThrow();
    }
    expect(() => buildListQuerySchema.parse({ siteId: SITE, sort: 'upn', dir: 'sideways' })).toThrow();
  });

  it('adds sort and filters to any list schema', () => {
    const schema = withListQuery(z.object({ q: z.string().optional() }));
    expect(schema.parse({ q: 'a', sort: 'name', 'f.name': 'b' })).toEqual({ q: 'a', sort: 'name', filters: { name: ['b'] } });
  });

  it('writes the query parameters in a stable order', () => {
    expect(listQueryEntries({ key: 'upn', dir: 'desc' }, { wave: ['Wave2'], number_type: ['A', 'B'] })).toEqual([
      ['sort', 'upn'],
      ['dir', 'desc'],
      ['f.number_type', 'A'],
      ['f.number_type', 'B'],
      ['f.wave', 'Wave2'],
    ]);
    expect(listQueryEntries(null, {})).toEqual([]);
  });

  it('cycles a heading: ascending, descending, then the list’s own order', () => {
    expect(nextListSort(null, 'upn')).toEqual({ key: 'upn', dir: 'asc' });
    expect(nextListSort({ key: 'upn', dir: 'asc' }, 'upn')).toEqual({ key: 'upn', dir: 'desc' });
    expect(nextListSort({ key: 'upn', dir: 'desc' }, 'upn')).toBeNull();
    expect(nextListSort({ key: 'upn', dir: 'desc' }, 'e164')).toEqual({ key: 'e164', dir: 'asc' });
  });
});

describe('Validation filter', () => {
  const ok = {
    existsInTenant: true,
    enterpriseVoiceEnabled: true,
    liveLineUri: null,
    numberConflict: false,
    numberTypeMissing: false,
    accountDisabled: false,
    noPhoneLicence: false,
    usageLocationMismatch: null,
    requestedNumberMismatch: null,
    unknownPolicies: [],
    renamedPolicies: [],
  } as unknown as BuildRowValidation;

  it('tells rows with issues from rows without', () => {
    const missing = { ...ok, existsInTenant: false } as BuildRowValidation;
    const twice = { ...ok, numberConflict: true } as BuildRowValidation;
    expect(matchesValidationFilter(ok, 'ok')).toBe(true);
    expect(matchesValidationFilter(ok, 'issues')).toBe(false);
    expect(matchesValidationFilter(missing, 'not_in_tenant')).toBe(true);
    expect(matchesValidationFilter(missing, 'blocking')).toBe(true);
    expect(matchesValidationFilter(twice, 'issues')).toBe(true);
    expect(matchesValidationFilter(twice, 'not_in_tenant')).toBe(false);
    expect(matchesValidationFilter(ok, 'something else')).toBe(false);
    expect(BUILD_VALIDATION_FILTERS.map((f) => f.value)).toEqual(['issues', 'blocking', 'not_in_tenant', 'disabled', 'ok']);
  });
});

describe('Discovery policy columns', () => {
  it('gives every policy type its own column key that a list query accepts', () => {
    const keys = TENANT_POLICY_TYPES.map(tenantPolicyColumnKey);
    expect(keys[0]).toBe('policies.teams_calling_policy');
    expect(tenantPolicyColumnKey('TenantDialPlan')).toBe('policies.tenant_dial_plan');
    expect(tenantPolicyColumnKey('TeamsIPPhonePolicy')).toBe('policies.teams_ipphone_policy');
    for (const k of keys) expect(k).toMatch(LIST_COLUMN_KEY);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
