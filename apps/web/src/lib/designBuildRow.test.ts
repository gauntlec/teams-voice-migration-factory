import { describe, expect, it } from 'vitest';
import type { BuildRowValidation } from '@tvmf/shared';
import { ownNumberChoices, validationBadgeState } from './designBuildRow';

const clean: BuildRowValidation = {
  existsInTenant: true,
  usageLocationMismatch: null,
  accountDisabled: false,
  noPhoneLicence: false,
  enterpriseVoiceEnabled: true,
  liveLineUri: 'tel:+442079460101',
  numberConflict: false,
  numberTypeMissing: false,
  numberChange: null,
  requestedNumberMismatch: null,
  policyMismatches: [],
  unknownPolicies: [],
  renamedPolicies: [],
  untracked: [],
} as unknown as BuildRowValidation;

describe('ownNumberChoices', () => {
  it("offers the number Site Data gives the person and says when it is the one they have in Teams", () => {
    const row = { id: 'r1', phone_number_id: 'b', site_data_number_id: 'a', site_data_number: '+442079460101', validation: clean };
    expect(ownNumberChoices(row)).toEqual([{ value: 'a', label: '+442079460101 (Site Data, in Teams now)' }]);
    expect(ownNumberChoices({ ...row, validation: { ...clean, liveLineUri: 'tel:+442079460199' } })).toEqual([{ value: 'a', label: '+442079460101 (Site Data)' }]);
  });

  it('offers the number Teams has on the person, and never repeats the current number', () => {
    expect(ownNumberChoices({ id: 'r1', phone_number_id: null, teams_number_id: 'c', teams_number: '+442079460103' })).toEqual([{ value: 'c', label: '+442079460103 (in Teams now)' }]);
    expect(ownNumberChoices({ id: 'r1', phone_number_id: 'a', site_data_number_id: 'a', site_data_number: '+442079460101' })).toEqual([]);
    expect(ownNumberChoices({ id: 'r1' })).toEqual([]);
  });
});

describe('validationBadgeState', () => {
  const change = { designed: '+442079460102', live: '+442079460101', dataCollection: null };
  it('does not count a decided number change, but still mentions it', () => {
    const s = validationBadgeState({ ...clean, numberChange: { ...change, decision: 'rejected' } });
    expect(s.open).toEqual([]);
    expect(s.decided).toHaveLength(1);
    expect(s.title).toMatch(/^Decided - Number change rejected:/);
  });

  it('counts an undecided number change', () => {
    const s = validationBadgeState({ ...clean, numberChange: { ...change, decision: 'pending' } });
    expect(s.open).toHaveLength(1);
    expect(s.decided).toEqual([]);
  });
});
