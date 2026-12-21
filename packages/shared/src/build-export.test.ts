import { describe, expect, it } from 'vitest';
import {
  buildExportColumnWidths,
  buildExportColumns,
  buildExportFileName,
  buildExportSheet,
  delegatesText,
  forwardingText,
  pickupGroupText,
  unansweredText,
  validationSummary,
  type BuildExportRow,
} from './build-export';
import { POLICY_KINDS } from './domain';
import type { BuildRowValidation } from './index';

const okValidation: BuildRowValidation = {
  existsInTenant: true,
  enterpriseVoiceEnabled: true,
  liveLineUri: '+442079460001',
  numberConflict: false,
  numberTypeMissing: false,
  accountDisabled: false,
  noPhoneLicence: false,
  usageLocationMismatch: null,
  policyMismatches: [],
  unknownPolicies: [],
  renamedPolicies: [],
  untracked: [],
};

const user: BuildExportRow = {
  id: 'u1',
  upn: 'alex@contoso.test',
  display_name: 'Alex Example',
  e164: '+442079460001',
  did: null,
  ext: '1001',
  number_type: 'DirectRouting',
  revoke_ev: false,
  migration_wave: 'Wave 1',
  policies: { voice_routing_policy: 'UK-Routing', calling_policy: 'Global' },
  voicemail: { enabled: true, language: 'en-GB' },
  call_forwarding: { forwarding: { enabled: true, type: 'Simultaneous', targetType: 'SingleTarget', target: 'sam@contoso.test' }, busyOnBusy: 'PlayBusySignal' },
  pickup_group: { order: 'InOrder', targets: ['sam@contoso.test', 'jo@contoso.test'] },
  delegates: [{ delegateUpn: 'sam@contoso.test', makeCalls: true, receiveCalls: true, manageSettings: false, pickUpHeldCalls: false, joinActiveCalls: false }],
  comments: 'Front desk',
  discovery_user_id: 'd1',
  requested_number: '+44 20 7946 0001',
  requested_caller_id: 'user',
  requested_voicemail_enabled: true,
  requested_voicemail_language: 'en-GB',
  requested_handset: true,
  requested_handset_model: 'Desk phone 400',
  handset_installed_at: '2026-12-01T09:30:00.000Z',
  service_requests: ['SR-0042'],
  validation: {
    ...okValidation,
    policyMismatches: [{ key: 'voice_routing_policy', label: 'Voice Routing Policy', target: 'UK-Routing', live: null }],
    accountDisabled: true,
  },
};

/** One row as a map of heading -> cell, to read the tests by name. */
function asRecord(sheet: string[][], index = 1): Record<string, string> {
  const [head, ...rows] = sheet;
  return Object.fromEntries(head!.map((h, i) => [h, rows[index - 1]![i]!]));
}

describe('buildExportSheet', () => {
  it('puts everything about a user on one row, in readable words', () => {
    const row = asRecord(buildExportSheet([user], { kind: 'users' }));
    expect(row).toMatchObject({
      UPN: 'alex@contoso.test',
      Name: 'Alex Example',
      'Phone number': '+442079460001',
      Extension: '1001',
      'Number type': 'Direct Routing',
      'Revoke Enterprise Voice': 'No',
      'Migration wave': 'Wave 1',
      'Voice Routing Policy': 'UK-Routing',
      'Teams Calling Policy': 'Global',
      'Dial Out Policy': '',
      Voicemail: 'On',
      'Voicemail language': 'English (United Kingdom)',
      'Call forwarding': 'Also ring sam@contoso.test',
      'If a call is unanswered': 'Go to voicemail after 20 seconds (the default)',
      'Busy on busy': 'Play a busy signal',
      'Call group': 'In order: sam@contoso.test, jo@contoso.test',
      Delegates: 'sam@contoso.test (make calls, receive calls)',
      'Handset needed': 'Yes',
      'Handset model': 'Desk phone 400',
      'Handset installed': '2026-12-01',
      'Linked to Site Data': 'Yes',
      'Site Data: requested number': '+44 20 7946 0001',
      'Site Data: caller ID': 'user',
      'Site Data: voicemail': 'On',
      'Service requests': 'SR-0042',
      Comments: 'Front desk',
      'In Teams': 'Yes',
      'Enterprise Voice in Teams': 'Yes',
      'Number in Teams': '+442079460001',
      'Policies that will change': 'Voice Routing Policy: (none) → UK-Routing',
      Validation: '1 warning',
    });
    expect(row['Validation issues']).toMatch(/^Account disabled: /);
  });

  it('has a column for every policy, using the app’s own labels', () => {
    const headers = buildExportSheet([], { kind: 'users' })[0]!;
    for (const k of POLICY_KINDS) expect(headers).toContain(k.label);
  });

  it('gives one row per object and headings first', () => {
    const sheet = buildExportSheet([user, { ...user, id: 'u2', upn: 'sam@contoso.test' }], { kind: 'users' });
    expect(sheet).toHaveLength(3);
    expect(sheet.every((r) => r.length === sheet[0]!.length)).toBe(true);
    expect(asRecord(sheet, 2).UPN).toBe('sam@contoso.test');
  });

  it('leaves a field that was never designed empty, and says when a row was never validated', () => {
    const row = asRecord(buildExportSheet([{ id: 'u3', upn: 'jo@contoso.test', validation: {} }], { kind: 'users' }));
    expect(row).toMatchObject({
      Name: '',
      'Phone number': '',
      'Number type': '',
      'Revoke Enterprise Voice': 'No',
      Voicemail: '',
      'Call forwarding': '',
      'If a call is unanswered': '',
      Delegates: '',
      'Linked to Site Data': 'No',
      'In Teams': '',
      Validation: 'Not checked yet',
      'Validation issues': '',
    });
  });

  it('common area phones get their device columns and none of the Site Data user ones', () => {
    const cap: BuildExportRow = { id: 'c1', upn: 'lobby@contoso.test', display_name: 'Lobby phone', phone_model: 'Desk phone 400', mac_address: '00-11-22-33-44-55', lan_jack: 'A12', discovery_cap_id: 'dc1' };
    const sheet = buildExportSheet([cap], { kind: 'caps' });
    const row = asRecord(sheet);
    expect(row).toMatchObject({ 'Phone model': 'Desk phone 400', 'MAC address': '00-11-22-33-44-55', 'LAN jack socket ID': 'A12', 'Linked to Site Data': 'Yes' });
    expect(sheet[0]).not.toContain('Handset needed');
    expect(sheet[0]).not.toContain('Site Data: requested number');
  });

  it('adds the Emergency location column only when E911 is on', () => {
    expect(buildExportColumns({ kind: 'users' }).map((c) => c.header)).not.toContain('Emergency location');
    const sheet = buildExportSheet([user], { kind: 'users', emergencyPlace: () => 'Site default' });
    expect(asRecord(sheet)['Emergency location']).toBe('Site default');
  });
});

describe('the words for calling settings', () => {
  it('call forwarding', () => {
    expect(forwardingText(null)).toBe('');
    expect(forwardingText({ forwarding: { enabled: false } })).toBe('Off');
    expect(forwardingText({ forwarding: { enabled: true, type: 'Immediate', targetType: 'Voicemail' } })).toBe('Forward all calls to voicemail');
    expect(forwardingText({ forwarding: { enabled: true, type: 'Immediate', targetType: 'MyDelegates' } })).toBe('Forward all calls to delegates');
  });

  it('unanswered calls', () => {
    expect(unansweredText(null, false)).toBe('');
    expect(unansweredText({ unanswered: { enabled: false } }, true)).toBe('Do nothing (keep ringing)');
    expect(unansweredText({ unanswered: { enabled: true, delaySeconds: 30, targetType: 'Voicemail' } }, true)).toBe('Go to voicemail after 30 seconds');
    expect(unansweredText({ unanswered: { enabled: true, delaySeconds: 15, targetType: 'SingleTarget', target: '+442079460002' } }, false)).toBe(
      'Forward to +442079460002 after 15 seconds',
    );
  });

  it('call group and delegates', () => {
    expect(pickupGroupText({ order: 'Simultaneous', targets: ['sam@contoso.test'] })).toBe('All at once: sam@contoso.test');
    expect(pickupGroupText({ order: 'InOrder', targets: [] })).toBe('');
    expect(delegatesText('not a list')).toBe('');
    expect(
      delegatesText([
        { delegateUpn: 'sam@contoso.test', makeCalls: false, receiveCalls: false, manageSettings: false, pickUpHeldCalls: false, joinActiveCalls: false },
        { delegateUpn: 'jo@contoso.test', makeCalls: false, receiveCalls: false, manageSettings: true, pickUpHeldCalls: true, joinActiveCalls: true },
      ]),
    ).toBe('sam@contoso.test (no permissions)\njo@contoso.test (change settings, pick up held calls, join active calls)');
  });
});

describe('validationSummary', () => {
  it('counts blocking issues and warnings', () => {
    expect(validationSummary(okValidation)).toBe('No issues');
    expect(validationSummary({ ...okValidation, existsInTenant: false, accountDisabled: true, noPhoneLicence: true })).toBe('1 blocking, 2 warnings');
  });
});

describe('buildExportFileName', () => {
  it('is the site code, the tab and the date', () => {
    const when = new Date(2026, 11, 21, 15, 0);
    expect(buildExportFileName('LON01', 'users', when)).toBe('LON01-design-users-2026-12-21.xlsx');
    expect(buildExportFileName('LON01', 'caps', when)).toBe('LON01-design-common-area-phones-2026-12-21.xlsx');
    expect(buildExportFileName(' A/B site ', 'users', when)).toBe('A-B-site-design-users-2026-12-21.xlsx');
    expect(buildExportFileName('', 'users', when)).toBe('site-design-users-2026-12-21.xlsx');
    expect(buildExportFileName('--', 'users', when)).toBe('site-design-users-2026-12-21.xlsx');
    expect(buildExportFileName('a' + '-'.repeat(50_000) + '!', 'users', when)).toBe('a-design-users-2026-12-21.xlsx');
  });
});

describe('buildExportColumnWidths', () => {
  it('fits the longest line, within limits', () => {
    expect(buildExportColumnWidths([['UPN', 'Delegates'], ['a@contoso.test', 'x\n' + 'y'.repeat(100)]])).toEqual([16, 60]);
  });
});
