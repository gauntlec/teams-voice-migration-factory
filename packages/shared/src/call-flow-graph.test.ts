import { describe, expect, it } from 'vitest';
import { buildAutoAttendantFlowGraphFromDesign, buildAutoAttendantFlowGraphFromLive, buildCallQueueFlowGraphFromDesign, buildCallQueueFlowGraphFromLive, callFlowSummary, formatHolidayDates, formatWeeklyHours } from './call-flow-graph';

const none = { monday: [], tuesday: [], wednesday: [], thursday: [], friday: [], saturday: [], sunday: [] };
const nineToFive = [{ start: '09:00', end: '17:00' }];

describe('formatWeeklyHours', () => {
  it('joins consecutive days with the same hours and leaves out closed days', () => {
    const lines = formatWeeklyHours({ ...none, monday: nineToFive, tuesday: nineToFive, wednesday: nineToFive, thursday: nineToFive, friday: nineToFive, saturday: [{ start: '10:00', end: '14:00' }], complement: true });
    expect(lines).toEqual(['Mon–Fri 09:00–17:00', 'Sat 10:00–14:00']);
  });
  it('shows a split day and a day on its own', () => {
    expect(formatWeeklyHours({ ...none, monday: [{ start: '08:00', end: '12:00' }, { start: '13:00', end: '17:00' }], wednesday: nineToFive })).toEqual([
      'Mon 08:00–12:00, 13:00–17:00',
      'Wed 09:00–17:00',
    ]);
  });
  it('says so when there are no hours, and when the list is the closed hours', () => {
    expect(formatWeeklyHours(none)).toEqual(['No hours set']);
    expect(formatWeeklyHours({ ...none, sunday: nineToFive, complement: false })).toEqual(['Closed during:', 'Sun 09:00–17:00']);
  });
});

const menu = { options: [] };
const flow = { greetings: [], menu };

describe('Auto Attendant graph from Design & Build', () => {
  it('names the front door\'s resource account and number and shows the business hours', () => {
    const aa = {
      buildId: 'a1',
      name: 'Main line',
      operator: null,
      defaultCallFlow: flow,
      afterHoursCallFlow: flow,
      holidayCallFlows: [],
      hasPhoneNumber: true,
      resourceAccounts: [{ name: 'aa-main', upn: 'aa-main@contoso.test', number: '+442070001000' }],
      schedule: { type: 'weekly' as const, weekly: { ...none, monday: nineToFive, tuesday: nineToFive, complement: true } },
      timeZone: 'GMT Standard Time',
    };
    const g = buildAutoAttendantFlowGraphFromDesign(aa, [aa], []);
    const root = g.nodes.find((n) => n.id === 'aa:a1')!;
    expect(root.badge).toBe('Front door');
    expect(root.details).toEqual(['Resource account: aa-main', 'Number: +442070001000']);
    const hours = g.nodes.find((n) => n.id === 'aa:a1:business_hours')!;
    expect(hours.details).toEqual(['Mon–Tue 09:00–17:00', 'Time zone: GMT Standard Time']);
  });

  it('draws nothing extra for an attendant with no resource account or schedule', () => {
    const aa = { buildId: 'a2', name: 'Menu', operator: null, defaultCallFlow: flow, afterHoursCallFlow: flow, holidayCallFlows: [] };
    const g = buildAutoAttendantFlowGraphFromDesign(aa, [aa], []);
    expect(g.nodes.find((n) => n.id === 'aa:a2')!.details).toEqual([]);
    expect(g.nodes.find((n) => n.id === 'aa:a2:business_hours')!.details).toEqual([]);
  });
});

describe('Auto Attendant graph from the live tenant', () => {
  const t = (h: number, m = 0) => ({ Hours: h, Minutes: m });
  it('reads the resource account behind ApplicationInstances and the hours from the After hours schedule', () => {
    const data = {
      Identity: 'aa-1',
      TimeZoneId: 'GMT Standard Time',
      ApplicationInstances: ['11111111-1111-1111-1111-111111111111'],
      DefaultCallFlow: { Id: 'cf0', Greetings: [], Menu: { MenuOptions: [] } },
      CallFlows: [{ Id: 'cf1', Greetings: [], Menu: { MenuOptions: [] } }],
      CallHandlingAssociations: [{ Type: 0, ScheduleId: 'sch1', CallFlowId: 'cf1' }],
    };
    const schedule = {
      key: 'sch1',
      data: { WeeklyRecurrentSchedule: { ComplementEnabled: true, MondayHours: [{ Start: t(9), End: t(17) }], TuesdayHours: [{ Start: t(9), End: t(17) }] } },
    };
    const accounts = new Map([['11111111-1111-1111-1111-111111111111', { name: 'Main AA', upn: 'aa-main@contoso.test', number: 'tel:+442070001000' }]]);
    const g = buildAutoAttendantFlowGraphFromLive({ name: 'Main line', data }, [{ name: 'Main line', data }], [], [schedule], undefined, accounts);
    expect(g.nodes.find((n) => n.id === 'aa:aa-1')!.details).toEqual(['Resource account: Main AA', 'Number: +442070001000']);
    expect(g.nodes.find((n) => n.id === 'aa:aa-1:business_hours')!.details).toEqual(['Mon–Tue 09:00–17:00', 'Time zone: GMT Standard Time']);
  });
});

describe('Design & Build diagram with a transfer to a voice app outside the site', () => {
  it('draws the call queue and its agents from the discovered data', () => {
    const live = {
      autoAttendants: [],
      schedules: [],
      callQueues: [{ name: 'Support Queue', data: { Identity: '23fa0565-93af-4c1f-802b-d21c8aa19291', RoutingMethod: 'Attendant', Agents: [{ ObjectId: 'agent-1' }], OverflowAction: 0 } }],
      usersByEntraId: new Map([['agent-1', 'agent.one@contoso.test']]),
    };
    const aa = {
      buildId: 'aa-1', name: 'Main', operator: null, afterHoursCallFlow: null, holidayCallFlows: [],
      defaultCallFlow: { greetings: [], menu: { options: [{ dtmf: 'Automatic' as const, action: 'TransferCallToTarget' as const, target: { kind: 'call_queue' as const, liveId: '23fa0565-93af-4c1f-802b-d21c8aa19291' } }] } },
    };
    const without = buildAutoAttendantFlowGraphFromDesign(aa, [aa], []);
    expect(without.nodes.some((n) => n.label === 'Support Queue')).toBe(false);
    const g = buildAutoAttendantFlowGraphFromDesign(aa, [aa], [], live);
    const queue = g.nodes.find((n) => n.label === 'Support Queue')!;
    // the agents are listed on the queue (one box under it), not drawn as a box each
    expect(queue.agents).toEqual(['agent.one@contoso.test']);
    expect(g.nodes.some((n) => n.label === 'agent.one@contoso.test')).toBe(false);
    // it only forwards every call, 24/7: one line straight from the attendant
    expect(g.edges.some((e) => e.source === 'aa:aa-1' && e.label === 'Every call, 24/7' && e.target === 'cq:23fa0565-93af-4c1f-802b-d21c8aa19291')).toBe(true);
  });
});

// The PowerShell-only settings that change what a caller meets (call priority, the prompt before a redirect, dial-by-name).
describe('Call Queue graph: PowerShell-only extras', () => {
  const cq = (overflow: Record<string, unknown> | null, rest: Record<string, unknown> = {}) =>
    buildCallQueueFlowGraphFromDesign({ buildId: 'q1', name: 'Support', overflow: overflow as never, timeout: null, noAgentAction: null, ...rest });

  it('draws the plain line, exactly as before, when none are set', () => {
    const g = cq({ action: 'Forward', target: 'jo@contoso.test' });
    expect(g.edges.map((e) => [e.label, e.target])).toEqual([['Overflow', 'user:jo@contoso.test']]);
    expect(g.nodes.some((n) => n.kind === 'announcement')).toBe(false);
  });

  it('writes the call priority on the line', () => {
    const g = cq({ action: 'Forward', target: 'jo@contoso.test', priority: 2 });
    expect(g.edges.map((e) => e.label)).toEqual(['Overflow (priority 2)']);
  });

  it('puts what the caller hears between the queue and the person', () => {
    const g = cq({ action: 'Forward', target: 'jo@contoso.test', redirectPrompt: 'Please hold while we find Jo' });
    const heard = g.nodes.find((n) => n.kind === 'announcement')!;
    expect(heard.label).toBe('Caller hears');
    expect(heard.sublabel).toBe('Please hold while we find Jo');
    expect(g.edges.map((e) => [e.source, e.label, e.target])).toEqual([
      ['cq:q1', 'Overflow', heard.id],
      [heard.id, 'then', 'user:jo@contoso.test'],
    ]);
  });

  it('shows an audio file by name, and both when there is text and a file', () => {
    const audio = { fileId: 'f1', filename: 'hold.wav' };
    expect(cq({ action: 'Forward', target: 'jo@contoso.test', redirectAudio: audio }).nodes.find((n) => n.kind === 'announcement')!.sublabel).toBe('🔊 hold.wav');
    const both = cq({ action: 'Voicemail', target: 'jo@contoso.test', redirectPrompt: 'Leave a message', redirectAudio: audio }).nodes.find((n) => n.kind === 'announcement')!;
    expect([both.sublabel, both.details]).toEqual(['Leave a message', ['🔊 hold.wav']]);
  });

  it('draws one "Caller hears" box when several exits say the same thing and go to the same place', () => {
    const same = { action: 'Disconnect', redirectPrompt: 'Sorry, nobody can take your call. Goodbye.' } as const;
    const g = cq(same, { timeout: same, noAgentAction: same });
    const heard = g.nodes.filter((n) => n.kind === 'announcement');
    expect(heard).toHaveLength(1);
    const id = heard[0]!.id;
    expect(g.edges.map((e) => [e.source, e.label, e.target])).toEqual([
      ['cq:q1', 'Overflow + Timeout + No agents', id],
      [id, 'then', 'disconnect'],
    ]);
    // different words, or a different place to go, keep their own boxes
    const other = cq(same, { timeout: { ...same, redirectPrompt: 'We are closed.' }, noAgentAction: { action: 'Voicemail', target: 'jo@contoso.test', redirectPrompt: same.redirectPrompt } });
    expect(other.nodes.filter((n) => n.kind === 'announcement')).toHaveLength(3);
  });

  it('ignores extras on an action they do not belong to', () => {
    const g = cq({ action: 'SharedVoicemail', target: 'group-id', priority: 3, redirectPrompt: 'Hello' });
    expect(g.edges.map((e) => e.label)).toEqual(['Overflow']);
    expect(g.nodes.some((n) => n.kind === 'announcement')).toBe(false);
  });

  it('does not write Teams\' default priority (3) on a live line nobody set', () => {
    const data = { Identity: 'cq-2', OverflowAction: 'Forward', OverflowActionTarget: { Id: 'app-1', Type: 'ApplicationInstance' }, OverflowActionCallPriority: 3, TimeoutAction: 'Forward', TimeoutActionTarget: { Id: 'app-2', Type: 'ApplicationInstance' }, TimeoutActionCallPriority: 1 };
    const g = buildCallQueueFlowGraphFromLive({ name: 'Support', data });
    expect(g.edges.map((e) => e.label).sort()).toEqual(['Overflow', 'Timeout (priority 1)']);
  });

  it('reads them from the live queue too', () => {
    const data = {
      Identity: 'cq-1',
      OverflowAction: 'Forward',
      OverflowActionTarget: { Id: 'tel:+15551234567', Type: 'Phone' },
      OverflowActionCallPriority: 2,
      NoAgentAction: 'Voicemail',
      NoAgentActionTarget: { Id: 'agent-1', Type: 'MailBox' },
      NoAgentRedirectVoicemailAudioFilePrompt: 'teams-audio-id',
    };
    const g = buildCallQueueFlowGraphFromLive({ name: 'Support', data }, new Map([['agent-1', 'agent.one@contoso.test']]));
    expect(g.edges.find((e) => e.branch === 'overflow')!.label).toBe('Overflow (priority 2)');
    const heard = g.nodes.find((n) => n.id === 'cq:cq-1:redirect:no_agent')!;
    expect(heard.sublabel).toBe('🔊 Audio file');
    expect(g.edges.find((e) => e.source === heard.id)!.target).toBe('voicemail:agent-1');
  });
});

describe('Auto Attendant graph: dial-by-name extension', () => {
  const aa = (userNameExtension: string | null | undefined) => ({ buildId: 'a3', name: 'Directory', operator: null, defaultCallFlow: flow, afterHoursCallFlow: null, holidayCallFlows: [], userNameExtension });
  const lines = (ext: string | null | undefined) => buildAutoAttendantFlowGraphFromDesign(aa(ext), [aa(ext)], []).nodes.find((n) => n.id === 'aa:a3')!.details;

  it('says what dial-by-name adds when it is Office or Department', () => {
    expect(lines('Department')).toEqual(['Dial by name also says: Department']);
    expect(lines('Office')).toEqual(['Dial by name also says: Office']);
  });
  it('says nothing for None, not managed, or not set', () => {
    expect(lines('None')).toEqual([]);
    expect(lines(null)).toEqual([]);
    expect(lines(undefined)).toEqual([]);
  });
  it('reads it from the live attendant, as a name or the enum number', () => {
    const live = (v: unknown) => {
      const data = { Identity: 'aa-9', UserNameExtension: v, DefaultCallFlow: { Id: 'cf0', Greetings: [], Menu: { MenuOptions: [] } } };
      return buildAutoAttendantFlowGraphFromLive({ name: 'Directory', data }, [{ name: 'Directory', data }], [], []).nodes.find((n) => n.id === 'aa:aa-9')!.details;
    };
    expect(live('Office')).toEqual(['Dial by name also says: Office']);
    expect(live(2)).toEqual(['Dial by name also says: Department']);
    expect(live(0)).toEqual([]);
  });
});

describe('Call Queue agents', () => {
  it('are listed on the queue, in order, with no box or line of their own', () => {
    const g = buildCallQueueFlowGraphFromDesign({ buildId: 'cq-1', name: 'Sales', agents: ['amy@contoso.test', 'ben@contoso.test', ''] } as never);
    expect(g.nodes).toHaveLength(1);
    expect(g.nodes[0]).toMatchObject({ id: 'cq:cq-1', label: 'Sales', agents: ['amy@contoso.test', 'ben@contoso.test'] });
    expect(g.edges).toEqual([]);
  });
});

describe('call flow recommendations', () => {
  const holiday = (name: string, start: string, end: string) => ({ name, callFlow: { greetings: [], menu: { options: [{ dtmf: 'Automatic' as const, action: 'DisconnectCall' as const }] } }, schedule: { type: 'fixed' as const, fixed: { ranges: [{ start, end }] } } });
  const keys = (n: number) => Array.from({ length: n }, (_, i) => ({ dtmf: `Tone${i + 1}` as never, action: 'DisconnectCall' as const }));
  const aa = (over: Record<string, unknown> = {}) =>
    ({ buildId: 'main', name: 'Main', operator: null, afterHoursCallFlow: { greetings: [], menu: { options: [] } }, holidayCallFlows: [holiday('Christmas', '2026-12-25T00:00:00', '2026-12-29T00:00:00')], defaultCallFlow: { greetings: [], menu: { options: keys(2) } }, ...over }) as never;

  it('labels the schedule lines in the order Teams checks them, holidays first', () => {
    const g = buildAutoAttendantFlowGraphFromDesign(aa(), [aa()], []);
    expect(g.edges.filter((e) => e.source === 'aa:main').map((e) => e.label)).toEqual(['1. Holiday', '2. Business hours', '3. After hours']);
  });

  it("shows a holiday's dates, with a range ending at midnight shown up to the day before", () => {
    expect(formatHolidayDates([{ start: '2026-12-25T00:00:00', end: '2026-12-29T00:00:00' }])).toEqual(['Fri 25 Dec 2026 – Mon 28 Dec 2026']);
    expect(formatHolidayDates([{ start: '2026-12-25T00:00:00', end: '2026-12-26T00:00:00' }])).toEqual(['Fri 25 Dec 2026']);
    expect(formatHolidayDates([{ start: '2026-12-24T12:00:00', end: '2026-12-24T17:00:00' }])).toEqual(['Thu 24 Dec 2026 12:00 – 17:00']);
    const g = buildAutoAttendantFlowGraphFromDesign(aa(), [aa()], []);
    expect(g.nodes.find((n) => n.id === 'aa:main:holiday0')!.details).toEqual(['Fri 25 Dec 2026 – Mon 28 Dec 2026']);
  });

  it('flags a menu with more than five options', () => {
    const long = aa({ defaultCallFlow: { greetings: [], menu: { options: keys(7) } } });
    const g = buildAutoAttendantFlowGraphFromDesign(long, [long], []);
    expect(g.nodes.find((n) => n.id === 'aa:main:business_hours')!.warnings).toEqual([expect.stringMatching(/^⚠ 7 menu options: Microsoft recommends 5 or fewer/)]);
    const short = buildAutoAttendantFlowGraphFromDesign(aa(), [aa()], []);
    expect(short.nodes.find((n) => n.id === 'aa:main:business_hours')!.warnings).toBeUndefined();
  });

  it('flags a route that loops back to an auto attendant', () => {
    const main = aa({ defaultCallFlow: { greetings: [], menu: { options: [{ dtmf: 'Tone9', action: 'TransferCallToTarget', target: { kind: 'auto_attendant', buildId: 'dir' } }] } } });
    const dir = { buildId: 'dir', name: 'Directory', operator: null, afterHoursCallFlow: null, holidayCallFlows: [], defaultCallFlow: { greetings: [], menu: { options: [{ dtmf: 'Tone0', action: 'TransferCallToTarget', target: { kind: 'auto_attendant', buildId: 'main' } }] } } } as never;
    const g = buildAutoAttendantFlowGraphFromDesign(main, [main, dir], []);
    expect(g.nodes.find((n) => n.id === 'aa:main')!.warnings).toEqual([expect.stringMatching(/^⚠ Calls can loop back here from Directory\. .*25 moves/)]);
  });

  it('flags a queue that a number rings directly, and lists it on the cover', () => {
    const main = aa({ defaultCallFlow: { greetings: [], menu: { options: [{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: { kind: 'call_queue', buildId: 'q' } }] } } });
    const q = { buildId: 'q', name: 'Sales', overflow: null, timeout: null, noAgentAction: null, agents: ['amy@x.test'], resourceAccounts: [{ name: 'ra-sales', number: 'tel:+441632960100' }] };
    const g = buildAutoAttendantFlowGraphFromDesign(main, [main], [q]);
    expect(g.nodes.find((n) => n.id === 'cq:q')!.warnings).toEqual([expect.stringMatching(/^⚠ Has its own phone number/)]);
    const cover = callFlowSummary(g);
    expect(cover.numbers).toEqual([{ name: 'Sales', resourceAccount: 'ra-sales', number: '+441632960100' }]);
    expect(cover.queues).toEqual([{ name: 'Sales', agents: 1, routing: '' }]);
    expect(cover.holidays).toEqual([{ name: 'Christmas', owner: 'Main', dates: ['Fri 25 Dec 2026 – Mon 28 Dec 2026'] }]);
    expect(cover.warnings.map((w) => w.where)).toEqual(['Sales']);
  });
});

// Bug report: an auto attendant that forwards every call to an outside number, 24/7, was drawn with a "Business hours" box and an "Operator" line.
describe('Auto Attendant open 24/7, and its operator', () => {
  const ext = { kind: 'external' as const, number: '+15555550100' };
  const forwardAll = { greetings: [], menu: { options: [{ dtmf: 'Automatic' as const, action: 'TransferCallToTarget' as const, target: ext }] } };
  const base = { buildId: 'fwd', name: 'Forward line', operator: null, defaultCallFlow: forwardAll, afterHoursCallFlow: null, holidayCallFlows: [], resourceAccounts: [{ name: 'ra-forward', number: '+15555550199' }] };

  it('draws one "Every call, 24/7" line straight to the number, with no hours box and no Operator line', () => {
    const aa = { ...base, operator: ext };
    const g = buildAutoAttendantFlowGraphFromDesign(aa, [aa], []);
    expect(g.nodes.map((n) => n.id)).toEqual(['aa:fwd', 'ext:+15555550100']);
    expect(g.edges.map((e) => [e.source, e.label, e.target])).toEqual([['aa:fwd', 'Every call, 24/7', 'ext:+15555550100']]);
    expect(g.nodes[0]!.details).toEqual(['Resource account: ra-forward', 'Number: +15555550199', 'Operator: +15555550100']);
    expect(callFlowSummary(g).hours).toEqual([{ name: 'Forward line', lines: ['Open 24/7'] }]);
  });

  it('shows an "All hours (24/7)" box, keeping the business_hours id, when the attendant greets callers first', () => {
    const aa = { ...base, defaultCallFlow: { ...forwardAll, greetings: [{ type: 'Text' as const, text: 'Thank you for calling.' }] }, timeZone: 'GMT Standard Time' };
    const g = buildAutoAttendantFlowGraphFromDesign(aa, [aa], []);
    const box = g.nodes.find((n) => n.id === 'aa:fwd:business_hours')!;
    expect([box.label, box.details]).toEqual(['All hours (24/7)', ['Open 24/7']]);
    expect(g.edges.map((e) => [e.source, e.label, e.target])).toEqual([
      ['aa:fwd', '24/7', 'aa:fwd:business_hours'],
      ['aa:fwd:business_hours', 'Every call', 'ext:+15555550100'],
    ]);
    expect(callFlowSummary(g).hours).toEqual([{ name: 'Forward line', lines: ['Open 24/7'] }]);
  });

  it('says "All other times" after the holidays, and keeps the time zone they are read in', () => {
    const aa = { ...base, timeZone: 'GMT Standard Time', holidayCallFlows: [{ name: 'Christmas', callFlow: { greetings: [], menu: { options: [{ dtmf: 'Automatic' as const, action: 'DisconnectCall' as const }] } } }] };
    const g = buildAutoAttendantFlowGraphFromDesign(aa, [aa], []);
    expect(g.edges.filter((e) => e.source === 'aa:fwd').map((e) => e.label)).toEqual(['1. Holiday', '2. All other times']);
    expect(g.nodes.find((n) => n.id === 'aa:fwd:business_hours')!.details).toEqual(['Open 24/7', 'Time zone: GMT Standard Time']);
  });

  it('keeps Business hours and After hours when there is an after-hours call flow', () => {
    const aa = { ...base, afterHoursCallFlow: forwardAll };
    const g = buildAutoAttendantFlowGraphFromDesign(aa, [aa], []);
    expect(g.nodes.find((n) => n.id === 'aa:fwd:business_hours')!.label).toBe('Business hours');
    expect(g.edges.filter((e) => e.source === 'aa:fwd').map((e) => e.label)).toEqual(['2. Business hours', '3. After hours']);
  });

  describe('operator', () => {
    const jo = { kind: 'user' as const, upn: 'jo@contoso.test' };
    const menuFlow = { greetings: [], menu: { options: [{ dtmf: 'Tone0' as const, action: 'TransferCallToOperator' as const }, { dtmf: 'Tone1' as const, action: 'DisconnectCall' as const }] } };
    const aa = (voiceResponseEnabled: boolean) => ({ ...base, operator: jo, defaultCallFlow: menuFlow, voiceResponseEnabled });

    it('is a line on the attendant box when callers cannot say "operator"; Press 0 still leads to it', () => {
      const g = buildAutoAttendantFlowGraphFromDesign(aa(false), [aa(false)], []);
      expect(g.nodes.find((n) => n.id === 'aa:fwd')!.details).toContain('Operator: jo@contoso.test');
      expect(g.edges.some((e) => e.branch === 'operator')).toBe(false);
      expect(g.edges.find((e) => e.target === 'user:jo@contoso.test')).toMatchObject({ source: 'aa:fwd:business_hours', label: 'Press 0' });
    });

    it('is a "Say "operator"" line from the attendant when voice inputs are on', () => {
      const g = buildAutoAttendantFlowGraphFromDesign(aa(true), [aa(true)], []);
      expect(g.edges.find((e) => e.branch === 'operator')).toMatchObject({ source: 'aa:fwd', target: 'user:jo@contoso.test', label: 'Say "operator"' });
      expect(g.nodes.find((n) => n.id === 'aa:fwd')!.details?.some((d) => d.startsWith('Operator:'))).toBe(false);
    });

    it('is not drawn as a line when every call is forwarded anyway, even with voice inputs on', () => {
      const fwd = { ...base, operator: ext, voiceResponseEnabled: true };
      const g = buildAutoAttendantFlowGraphFromDesign(fwd, [fwd], []);
      expect(g.edges.some((e) => e.branch === 'operator')).toBe(false);
      expect(g.nodes[0]!.details).toContain('Operator: +15555550100');
    });
  });

  describe('from the live tenant', () => {
    const fwdData = (over: Record<string, unknown> = {}) => ({
      Identity: 'aa-fwd',
      Operator: { Id: 'tel:+15555550100', Type: 4 },
      DefaultCallFlow: { Id: 'cf0', Greetings: [], Menu: { MenuOptions: [{ DtmfResponse: 100, Action: 2, CallTarget: { Id: 'tel:+15555550100', Type: 4 } }] } },
      CallFlows: [],
      CallHandlingAssociations: [],
      ...over,
    });
    const live = (data: Record<string, unknown>, schedules: { key: string; data: Record<string, unknown> }[] = []) =>
      buildAutoAttendantFlowGraphFromLive({ name: 'Forward line', data }, [{ name: 'Forward line', data }], [], schedules);

    it('draws one "Every call, 24/7" line when there is no After hours association, and the operator as a line on the box', () => {
      const g = live(fwdData());
      expect(g.edges.map((e) => [e.source, e.label, e.target])).toEqual([['aa:aa-fwd', 'Every call, 24/7', 'ext:tel:+15555550100']]);
      expect(g.nodes[0]!.details).toEqual(['Operator: +15555550100']);
    });

    it('shows the "All hours (24/7)" box when it greets callers, and Business hours / After hours when it has an After hours association', () => {
      const greeted = live(fwdData({ DefaultCallFlow: { Id: 'cf0', Greetings: [{ ActiveType: 1, TextToSpeechPrompt: 'Hello' }], Menu: { MenuOptions: [{ DtmfResponse: 100, Action: 2, CallTarget: { Id: 'tel:+15555550100', Type: 4 } }] } } }));
      expect(greeted.nodes.find((n) => n.id === 'aa:aa-fwd:business_hours')).toMatchObject({ label: 'All hours (24/7)', details: ['Open 24/7'] });
      expect(greeted.edges.find((e) => e.target === 'aa:aa-fwd:business_hours')!.label).toBe('24/7');

      const hours = live(fwdData({ CallFlows: [{ Id: 'cf1', Greetings: [], Menu: { MenuOptions: [{ DtmfResponse: 100, Action: 1 }] } }], CallHandlingAssociations: [{ Type: 0, ScheduleId: 'sch1', CallFlowId: 'cf1' }] }));
      expect(hours.nodes.find((n) => n.id === 'aa:aa-fwd:business_hours')!.label).toBe('Business hours');
      expect(hours.edges.filter((e) => e.source === 'aa:aa-fwd').map((e) => e.label)).toEqual(['2. Business hours', '3. After hours']);
    });

    it('draws "Say "operator"" from the attendant only with VoiceResponseEnabled and a menu to say it at', () => {
      const menu = { Id: 'cf0', Greetings: [], Menu: { MenuOptions: [{ DtmfResponse: 1, Action: 1 }] } };
      const on = live(fwdData({ VoiceResponseEnabled: true, DefaultCallFlow: menu }));
      expect(on.edges.find((e) => e.branch === 'operator')).toMatchObject({ source: 'aa:aa-fwd', label: 'Say "operator"', target: 'ext:tel:+15555550100' });
      const off = live(fwdData({ VoiceResponseEnabled: false, DefaultCallFlow: menu }));
      expect(off.edges.some((e) => e.branch === 'operator')).toBe(false);
      expect(off.nodes.some((n) => n.id === 'ext:tel:+15555550100')).toBe(false);
      expect(off.nodes[0]!.details).toEqual(['Operator: +15555550100']);
    });
  });
});
