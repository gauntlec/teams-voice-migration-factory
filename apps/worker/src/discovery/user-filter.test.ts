import { describe, expect, it } from 'vitest';
import { userBuckets } from './cmdlets';
import { isDisabledAccount, keepUserAccount } from './user-filter';

const licensed = { FeatureTypes: ['Teams', 'PhoneSystem'] };
const unlicensed = { AssignedPlan: [{ Capability: 'exchange', CapabilityStatus: 'Enabled' }] };
const named = new Set(['alex@contoso.test']);

describe('userBuckets', () => {
  it('fetches disabled User accounts too: no AccountEnabled filter in any slice', () => {
    const buckets = userBuckets({});
    expect(buckets.length).toBeGreaterThan(30);
    for (const b of buckets) expect(b.filter).not.toMatch(/AccountEnabled/);
    expect(buckets[0].filter).toBe("AccountType -eq 'User' -and UserPrincipalName -like 'a*'");
  });

  it('never puts a backtick in a filter', () => {
    for (const b of userBuckets({ includeUnlicensed: true })) expect(b.filter).not.toContain('`');
  });

  it('adds guests and ineligible accounts only when asked', () => {
    expect(userBuckets({}).some((b) => b.label === 'Guest')).toBe(false);
    expect(userBuckets({ includeUnlicensed: true }).some((b) => b.label === 'Guest')).toBe(true);
  });
});

describe('isDisabledAccount', () => {
  it('is true only for a false AccountEnabled', () => {
    expect(isDisabledAccount({ AccountEnabled: false })).toBe(true);
    expect(isDisabledAccount({ AccountEnabled: 'False' })).toBe(true);
    expect(isDisabledAccount({ AccountEnabled: true })).toBe(false);
    expect(isDisabledAccount({})).toBe(false);
  });
});

describe('keepUserAccount', () => {
  const opts = { filterUsers: true, named };

  it('keeps enabled users as before: licensed, or no licence data at all (fails open)', () => {
    expect(keepUserAccount({ AccountEnabled: true, ...licensed }, opts)).toEqual({ keep: true, disabled: false });
    expect(keepUserAccount({ AccountEnabled: true }, opts).keep).toBe(true);
    expect(keepUserAccount({ AccountEnabled: true, ...unlicensed }, opts).keep).toBe(false);
    expect(keepUserAccount({ AccountEnabled: true, ...unlicensed }, { ...opts, filterUsers: false }).keep).toBe(true);
  });

  it('keeps a disabled user that is licensed for Teams', () => {
    expect(keepUserAccount({ AccountEnabled: false, UserPrincipalName: 'sam@contoso.test', ...licensed }, opts)).toEqual({ keep: true, disabled: true });
  });

  it('keeps a disabled user that Site Data or Design & Build names, whatever the case of the UPN', () => {
    expect(keepUserAccount({ AccountEnabled: false, UserPrincipalName: ' Alex@Contoso.test ', ...unlicensed }, opts)).toEqual({ keep: true, disabled: true });
    expect(keepUserAccount({ AccountEnabled: false, UserPrincipalName: 'alex@contoso.test' }, opts).keep).toBe(true);
  });

  it('skips a disabled user that is neither licensed nor named, even with no licence data or the filter off', () => {
    expect(keepUserAccount({ AccountEnabled: false, UserPrincipalName: 'sam@contoso.test', ...unlicensed }, opts)).toEqual({ keep: false, disabled: true });
    expect(keepUserAccount({ AccountEnabled: false, UserPrincipalName: 'sam@contoso.test' }, opts).keep).toBe(false);
    expect(keepUserAccount({ AccountEnabled: false, UserPrincipalName: 'sam@contoso.test' }, { ...opts, filterUsers: false }).keep).toBe(false);
  });

  it('a licence that has lapsed does not count for a disabled user', () => {
    const lapsed = { AssignedPlan: [{ Capability: 'MCOEV', CapabilityStatus: 'Deleted' }] };
    expect(keepUserAccount({ AccountEnabled: false, UserPrincipalName: 'sam@contoso.test', ...lapsed }, opts).keep).toBe(false);
  });

  it('keeps every disabled user when the engineer asks for accounts not licensed for Teams', () => {
    expect(keepUserAccount({ AccountEnabled: false, UserPrincipalName: 'sam@contoso.test' }, { ...opts, filterUsers: false, includeUnlicensed: true }).keep).toBe(true);
  });
});
