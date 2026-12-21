import { describe, expect, it } from 'vitest';
import { planIdentityRow, type BuildIdentityRow, type LiveIdentityState } from './deployment';
import { compareDesignWithProfile, plannedSettings, NOT_IN_TEAMS } from './design-compare';
import type { VoiceProfile } from './voice-compare';

const design = (over: Partial<BuildIdentityRow> = {}): BuildIdentityRow => ({
  id: 'row-1',
  upn: 'alex@contoso.test',
  e164: '+442079460001',
  number_type: 'DirectRouting',
  revoke_ev: false,
  policies: { voice_routing_policy: 'UK-International', calling_policy: null },
  voicemail: { enabled: true, language: 'en-GB' },
  call_forwarding: { unanswered: { enabled: true, delaySeconds: 20, targetType: 'Voicemail' } },
  pickup_group: null,
  delegates: null,
  ...over,
});

const teams = (over: Partial<VoiceProfile> = {}): VoiceProfile => ({
  id: 'tu-1',
  upn: 'alex@contoso.test',
  displayName: 'Alex Example',
  accountEnabled: true,
  accountType: 'User',
  enterpriseVoice: true,
  number: '+442079460001',
  usageLocation: 'GB',
  featureTypes: ['PhoneSystem'],
  policies: { OnlineVoiceRoutingPolicy: { name: 'UK-International', settings: { OnlinePstnUsages: ['UK', 'International'] } } },
  callingSettings: { callForwarding: { unanswered: { enabled: true, delaySeconds: 20, targetType: 'Voicemail' } }, pickupGroup: null, delegates: [] },
  voicemail: { enabled: true, language: 'en-GB' },
  voiceSettingsAt: '2026-12-01T08:00:00Z',
  ...over,
});

/** The live state the planner sees, built from the same profile, so the test plans exactly as a deployment would. */
const liveOf = (p: VoiceProfile): LiveIdentityState => ({
  enterpriseVoiceEnabled: p.enterpriseVoice,
  lineUri: p.number ? `tel:${p.number}` : null,
  policies: Object.fromEntries(Object.entries(p.policies).map(([k, v]) => [k, v.name === 'Global' ? null : v.name])),
  voicemailEnabled: p.voicemail.enabled ?? undefined,
  voicemailPromptLanguage: p.voicemail.language,
  callingSettings: p.callingSettings ?? undefined,
});

const vsTeams = (row: BuildIdentityRow, other: VoiceProfile | null) =>
  compareDesignWithProfile({ row, objectType: 'user', against: 'teams', other, otherName: 'Teams', calls: planIdentityRow(row, 'user', other ? liveOf(other) : undefined) });

describe('compareDesignWithProfile against Teams', () => {
  it('finds nothing when the design is already in Teams, and the planner plans nothing', () => {
    const row = design();
    expect(planIdentityRow(row, 'user', liveOf(teams()))).toEqual([]);
    const res = vsTeams(row, teams());
    expect(res.differences).toEqual([]);
    expect(res.rows.every((r) => !r.differs && r.planned === false)).toBe(true);
    expect(res.notes).toEqual([]);
  });

  it('says what differs in plain words, exactly where the planner plans a command', () => {
    const other = teams({
      number: '+442079460099',
      policies: { OnlineVoiceRoutingPolicy: { name: 'UK-National', settings: { OnlinePstnUsages: ['UK'] } } },
      voicemail: { enabled: false, language: null },
    });
    const row = design();
    const calls = planIdentityRow(row, 'user', liveOf(other));
    const res = compareDesignWithProfile({
      row,
      objectType: 'user',
      against: 'teams',
      other,
      otherName: 'Teams',
      calls,
      designPolicySettings: { voice_routing_policy: { OnlinePstnUsages: ['UK', 'International'] } },
    });
    expect(res.differences).toEqual([
      'Phone number - Design: +442079460001 - Teams: +442079460099',
      // the type goes with the number
      'Number type - Design: DirectRouting - Teams: Not known',
      'Voice Routing Policy - Design: UK-International - Teams: UK-National',
      'Voicemail - Design: On - Teams: Off',
      'Prompt language - Design: en-GB - Teams: Not set',
    ]);
    const routing = res.rows.find((r) => r.label === 'Voice Routing Policy')!;
    expect(routing.planned).toBe(true);
    expect(routing.detail).toEqual([{ label: 'OnlinePstnUsages', a: 'UK, International', b: 'UK' }]);
    // every planned command is behind a row that differs, and nothing differs that is not planned
    const keys = [...plannedSettings(calls).keys()];
    expect(keys.sort()).toEqual(['number', 'policy:voice_routing_policy', 'voicemail'].sort());
    expect(res.rows.filter((r) => r.planned).map((r) => r.label)).toEqual(['Phone number', 'Number type', 'Voice Routing Policy', 'Voicemail', 'Prompt language']);
    expect(res.rows.filter((r) => r.planned).every((r) => r.differs)).toBe(true);
    expect(res.rows.filter((r) => r.differs).every((r) => r.planned)).toBe(true);
  });

  it('a person not in Teams: every designed setting is planned and the note says why', () => {
    const res = vsTeams(design(), null);
    expect(res.notes[0]).toContain('not in Teams');
    const number = res.rows.find((r) => r.label === 'Phone number')!;
    expect(number).toMatchObject({ a: '+442079460001', b: NOT_IN_TEAMS, differs: true, planned: true });
    expect(res.rows.find((r) => r.label === 'Account')).toMatchObject({ b: NOT_IN_TEAMS, differs: true, planned: false });
    // a policy left out of the design is not a difference, even here
    expect(res.rows.find((r) => r.label === 'Teams Calling Policy')).toMatchObject({ a: 'Not designed', differs: false });
  });

  it('a switched-off account is shown as a difference a deployment does not fix', () => {
    const res = vsTeams(design(), teams({ accountEnabled: false }));
    const account = res.rows.find((r) => r.label === 'Account')!;
    expect(account).toMatchObject({ a: 'Switched on', b: 'Switched off', differs: true, planned: false });
    expect(account.note).toContain('does not switch accounts on');
    expect(res.notes).toContain('This account is switched off in Teams.');
    expect(res.differences).toEqual(['Account - Design: Switched on - Teams: Switched off']);
  });

  it("the Voxshift default for unanswered calls is planned when Teams has no rule, and it says it is the default", () => {
    const row = design({ call_forwarding: null });
    const other = teams({ callingSettings: { callForwarding: {}, pickupGroup: null, delegates: [] } });
    const res = vsTeams(row, other);
    expect(res.rows.find((r) => r.label === 'Unanswered calls')).toMatchObject({ a: 'After 20 s to Voicemail (Voxshift default)', b: 'Not set', differs: true, planned: true });
  });

  it('settings Teams has not been read for are planned, and the note says so', () => {
    const res = vsTeams(design({ call_forwarding: { forwarding: { enabled: true, type: 'Immediate', targetType: 'SingleTarget', target: 'sam@contoso.test' } } }), teams({ callingSettings: null }));
    expect(res.rows.find((r) => r.label === 'Call forwarding')).toMatchObject({ a: 'Forward to sam@contoso.test', b: 'Not read yet', planned: true });
    expect(res.notes.some((n) => n.includes('call forwarding'))).toBe(true);
  });

  it('a rejected number change keeps the number in Teams and is not planned', () => {
    const row = design({ e164: null });
    const res = compareDesignWithProfile({ row, objectType: 'user', against: 'teams', other: teams(), otherName: 'Teams', calls: planIdentityRow(row, 'user', liveOf(teams())), rejectedNumber: '+442079460055' });
    expect(res.rows.find((r) => r.label === 'Phone number')).toMatchObject({ differs: false, planned: false });
    expect(res.rows.find((r) => r.label === 'Phone number')!.a).toContain('rejected');
  });

  it('the same number with another type is shown, but a deployment leaves it', () => {
    const res = compareDesignWithProfile({ row: design(), objectType: 'user', against: 'teams', other: teams(), otherName: 'Teams', calls: planIdentityRow(design(), 'user', liveOf(teams())), otherNumberType: 'CallingPlan' });
    const type = res.rows.find((r) => r.label === 'Number type')!;
    expect(type).toMatchObject({ a: 'DirectRouting', b: 'CallingPlan', differs: true, planned: false });
    expect(type.note).toContain('only together with the number');
  });
});

describe('a row whose delegates were stored as {} (rows made by Populate before 2026.12.18)', () => {
  it('reads as no delegates designed, against Teams and against a person', () => {
    const row = design({ delegates: {} as never });
    for (const against of ['teams', 'person'] as const) {
      const res = compareDesignWithProfile({ row, objectType: 'user', against, other: teams(), otherName: 'Teams', calls: [] });
      expect(res.rows.find((r) => r.label === 'Delegates')).toBeUndefined();
      expect(res.differences).toEqual([]);
    }
  });
});

describe('compareDesignWithProfile against another person', () => {
  it('compares values as written, never the number, and a setting left out differs only when the colleague has something set', () => {
    const colleague = teams({
      id: 'tu-2',
      upn: 'sam@contoso.test',
      displayName: 'Sam Example',
      number: '+442079460002',
      policies: {
        OnlineVoiceRoutingPolicy: { name: 'UK-International', settings: {} },
        TeamsCallingPolicy: { name: 'AllowCallGroups', settings: {} },
        TeamsCallParkPolicy: { name: 'Global', settings: {} },
      },
    });
    const res = compareDesignWithProfile({ row: design(), objectType: 'user', against: 'person', other: colleague, otherName: 'Sam Example' });
    expect(res.rows.find((r) => r.label === 'Phone number')).toMatchObject({ differs: false });
    expect(res.rows.find((r) => r.label === 'Voice Routing Policy')!.differs).toBe(false);
    expect(res.rows.find((r) => r.label === 'Call Park Policy')!.differs).toBe(false);
    expect(res.differences).toEqual(['Teams Calling Policy - Design: Not designed - Sam Example: AllowCallGroups']);
    expect(res.rows.every((r) => r.planned === undefined)).toBe(true);
  });
});
