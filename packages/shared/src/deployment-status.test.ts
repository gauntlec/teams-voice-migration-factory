import { describe, expect, it } from 'vitest';
import { heldBackItems, isRunActive, NOTHING_CHANGED_REASON, runMessage, runsSignature, runStatusLabel, runsToShow, runStage, verificationOutcome, VERIFY_STALE_MS, type DeploymentRunStatus } from './deployment-status';
import { NOT_DEPLOYED_CMDLET } from './deployment';

const now = Date.parse('2026-11-06T15:36:00Z');
const ago = (ms: number) => new Date(now - ms).toISOString();
const run = (o: Partial<DeploymentRunStatus> = {}): DeploymentRunStatus => ({ id: 'r1', mode: 'execute', status: 'completed', summary: { applied: 6, failed: 0, skipped: 0, whatif: 0 }, finished_at: ago(1000), ...o });
const verified = { status: 'verified' as const, checkedAt: ago(0), discoveryRunId: 'x', checked: 1, matched: 1, differing: [], notChecked: 0, unverifiableSettings: 0 };

describe('a run on the deployment screen', () => {
  it('goes from starting, to running, to checking in Teams, to finished', () => {
    expect(runStage(run({ status: 'queued' }), now)).toBe('starting');
    expect(runStage(run({ status: 'running' }), now)).toBe('running');
    expect(runStage(run({ verification: { status: 'pending', startedAt: ago(1000) } }), now)).toBe('checking');
    expect(runStage(run({ verification: verified }), now)).toBe('finished');
  });

  it('counts a scheduled run as not started, and one past its time as starting', () => {
    expect(runStage(run({ status: 'queued', run_at: ago(-60_000) }), now)).toBe('scheduled');
    expect(runStage(run({ status: 'queued', run_at: ago(1000) }), now)).toBe('starting');
    expect(isRunActive(run({ status: 'queued', run_at: ago(-60_000) }), now)).toBe(false);
  });

  it('stops saying "checking" once a re-check is too old to still be going', () => {
    expect(runStage(run({ verification: { status: 'pending', startedAt: ago(VERIFY_STALE_MS + 1) } }), now)).toBe('finished');
  });

  it('says how far a live run has got and that it keeps going', () => {
    expect(runMessage(run({ status: 'running', changes_done: 4 }), now)).toMatchObject({ tone: 'progress', title: 'Deploying to Teams…', detail: expect.stringContaining('4 changes sent so far') });
    expect(runMessage(run({ verification: { status: 'pending', startedAt: ago(0) } }), now)).toMatchObject({ tone: 'progress', detail: expect.stringContaining("Don't deploy these again") });
  });

  it('only calls a live run complete once Teams has confirmed it', () => {
    expect(runMessage(run({ verification: verified }), now)).toMatchObject({ tone: 'success', title: 'Deployment complete', detail: '6 changes applied and confirmed in Teams (1 of 1 checked matches).' });
    const differs = { ...verified, matched: 0, differing: [{ objectType: 'user' as const, objectId: 'a', upn: 'a', differences: ['x'] }] };
    expect(runMessage(run({ verification: differs }), now)).toMatchObject({ tone: 'warning', title: 'Completed, but 1 differs in Teams', detail: expect.stringContaining('0 of 1 matches in Teams') });
    expect(runMessage(run({ verification: { status: 'skipped', checkedAt: ago(0), reason: 'Why.' } }), now)).toMatchObject({ tone: 'warning', title: 'Deployed, but not confirmed in Teams', detail: '6 changes applied. Why.' });
  });

  it('never calls a What-If or a run that changed nothing a deployment', () => {
    expect(runMessage(run({ mode: 'dry_run', summary: { whatif: 238 } }), now)).toMatchObject({ tone: 'info', title: 'What-If complete', detail: '238 changes worked out. Nothing was sent to Teams.' });
    expect(runMessage(run({ summary: {}, verification: { status: 'skipped', checkedAt: ago(0), reason: NOTHING_CHANGED_REASON } }), now)).toMatchObject({ tone: 'info', title: 'Nothing to deploy' });
  });

  it('says when something was not deployed, rather than calling it complete', () => {
    expect(runMessage(run({ summary: { applied: 12, skipped: 1 }, verification: verified }), now)).toMatchObject({
      tone: 'warning',
      title: 'Completed, 1 not deployed',
      detail: '12 changes applied. 1 held back: the run lists what and why. Confirmed in Teams: 1 of 1 matches.',
    });
    expect(runMessage(run({ summary: { applied: 0, skipped: 1 } }), now)).toMatchObject({ tone: 'warning', title: 'Nothing deployed: 1 held back' });
  });

  it('the site review run: one attendant held back and nothing matched in Teams', () => {
    const differs = { ...verified, checked: 3, matched: 0, differing: [1, 2, 3].map((i) => ({ objectType: 'auto_attendant' as const, objectId: `a${i}`, upn: `a${i}`, differences: ['x'] })) };
    const m = runMessage(run({ summary: { applied: 9, skipped: 1 }, verification: differs }), now);
    expect(m).toMatchObject({ tone: 'warning', title: 'Completed, 1 not deployed' });
    expect(m.detail).toContain('Differs in Teams: 0 of 3 match.');
    expect(m.detail).not.toMatch(/verified|confirmed/i);
  });

  it('reports failures ahead of anything else, and keeps them apart from what was not deployed', () => {
    expect(runMessage(run({ summary: { applied: 5, failed: 1 }, verification: verified }), now)).toMatchObject({ tone: 'error', title: 'Completed, 1 failed' });
    expect(runMessage(run({ summary: { applied: 5, failed: 2, skipped: 1 } }), now)).toMatchObject({ tone: 'error', title: 'Completed, 2 failed, 1 not deployed', detail: expect.stringContaining('5 changes applied, 2 failed, 1 not deployed.') });
    expect(runMessage(run({ status: 'failed' }), now)).toMatchObject({ tone: 'error', title: 'The deployment did not finish' });
  });

  it('says what a What-If would hold back', () => {
    expect(runMessage(run({ mode: 'dry_run', summary: { whatif: 20, skipped: 2 } }), now)).toMatchObject({ tone: 'warning', title: 'What-If complete, 2 would not be deployed' });
  });
});

describe('the re-check verdict', () => {
  it('only matches when everything checked matches', () => {
    expect(verificationOutcome(verified)).toBe('matches');
    expect(verificationOutcome({ ...verified, checked: 3, matched: 0, differing: [{ objectType: 'user', objectId: 'a', upn: 'a', differences: ['x'] }] })).toBe('differs');
    expect(verificationOutcome({ ...verified, checked: 3, matched: 2 })).toBe('differs');
    expect(verificationOutcome({ ...verified, checked: 0, matched: 0 })).toBe('not_checked');
    expect(verificationOutcome({ status: 'skipped', checkedAt: ago(0), reason: 'Why.' })).toBe('not_checked');
    expect(verificationOutcome({ status: 'failed', checkedAt: ago(0), reason: 'Why.' })).toBe('failed');
    expect(verificationOutcome({ status: 'pending', startedAt: ago(0) })).toBe('checking');
  });
});

describe('the Run history status', () => {
  it('names failures and what was not deployed', () => {
    expect(runStatusLabel(run())).toEqual({ label: 'completed', tone: 'success' });
    expect(runStatusLabel(run({ summary: { applied: 4, skipped: 1 } }))).toEqual({ label: 'completed, 1 not deployed', tone: 'warning' });
    expect(runStatusLabel(run({ summary: { applied: 4, failed: 2, skipped: 1 } }))).toEqual({ label: 'completed, 2 failed, 1 not deployed', tone: 'danger' });
    expect(runStatusLabel(run({ summary: { applied: 0 } }))).toEqual({ label: 'nothing to change', tone: 'informative' });
    expect(runStatusLabel(run({ status: 'failed' }))).toEqual({ label: 'failed', tone: 'danger' });
    expect(runStatusLabel(run({ status: 'queued', run_at: ago(-60_000) }))).toEqual({ label: 'scheduled', tone: 'informative' });
  });
});

describe('what a run held back', () => {
  it('lists each skipped change with its name and why', () => {
    const rows = [
      { cmdlet: 'Set-CsPhoneNumberAssignment', object_type: 'user', result: 'applied', message: null, parameters: {} },
      { cmdlet: NOT_DEPLOYED_CMDLET, object_type: 'auto_attendant', result: 'skipped', message: "Not deployed, so callers aren't disconnected: Business hours key Tone1 has no transfer target set.", parameters: { upn: 'Main line' } },
      { cmdlet: 'New-CsOnlineApplicationInstanceAssociation', object_type: 'auto_attendant', result: 'skipped', message: 'Not linked: the auto attendant was not created.', parameters: {} },
      { cmdlet: NOT_DEPLOYED_CMDLET, object_type: 'user', result: 'skipped', message: null, parameters: { upn: 'alex@contoso.test' } },
    ];
    expect(heldBackItems(rows)).toEqual([
      { objectType: 'auto_attendant', name: 'Main line', reason: "Not deployed, so callers aren't disconnected: Business hours key Tone1 has no transfer target set." },
      { objectType: 'auto_attendant', name: 'New-CsOnlineApplicationInstanceAssociation', reason: 'Not linked: the auto attendant was not created.' },
      { objectType: 'user', name: 'alex@contoso.test', reason: 'No reason was recorded.' },
    ]);
  });
});

describe('which runs the screen shows', () => {
  const a = run({ id: 'new', mode: 'dry_run', summary: { whatif: 1 } });
  const b = run({ id: 'checking', verification: { status: 'pending', startedAt: ago(0) } });
  it('shows everything under way as well as the latest to finish, so a What-If can\'t hide a live run being checked', () => {
    expect(runsToShow([a, b], new Set(), now).map((r) => r.id)).toEqual(['checking', 'new']);
  });
  it('drops a result when dismissed or old, but never a run under way', () => {
    expect(runsToShow([a, b], new Set(['new', 'checking']), now).map((r) => r.id)).toEqual(['checking']);
    expect(runsToShow([run({ finished_at: ago(16 * 60_000), verification: verified })], new Set(), now)).toEqual([]);
  });
  it('notices when a run moves on, so the planned changes are read again', () => {
    const before = runsSignature([run({ verification: { status: 'pending', startedAt: ago(0) } })], now);
    expect(runsSignature([run({ verification: verified })], now)).not.toBe(before);
    expect(runsSignature([run({ verification: { status: 'pending', startedAt: ago(1) } })], now)).toBe(before);
  });
});

describe('a run stopped with Stop', () => {
  it('says it is stopping while the command in progress finishes', () => {
    const m = runMessage(run({ status: 'running', changes_done: 3, stop_requested_at: ago(1000), stopped_by_name: 'Alex Example' }), now);
    expect(m).toMatchObject({ tone: 'progress', title: 'Stopping…' });
    expect(m.detail).toBe('Alex Example pressed Stop. The run stops once the command running now has finished. 3 changes done so far.');
    expect(runStatusLabel(run({ status: 'running', stop_requested_at: ago(1000) }))).toEqual({ label: 'stopping', tone: 'warning' });
  });

  it('says who stopped a live run, what it did first, and to run Discovery before deploying again', () => {
    const r = run({ status: 'cancelled', summary: { applied: 2, failed: 1, skipped: 0, whatif: 0 }, stop_requested_at: ago(2000), stopped_by_name: 'Alex Example' });
    const m = runMessage(r, now);
    expect(m.tone).toBe('warning');
    expect(m.title).toBe('Deployment stopped');
    expect(m.detail).toContain('Stopped by Alex Example. 2 changes applied, 1 failed before it stopped.');
    expect(m.detail).toContain('Run Discovery and check Planned changes before deploying again.');
    expect(runStatusLabel(r)).toEqual({ label: 'stopped', tone: 'warning' });
    expect(runStage(r, now)).toBe('finished');
    expect(runsToShow([r], new Set(), now)).toHaveLength(1);
  });

  it('says a stopped What-If sent nothing', () => {
    expect(runMessage(run({ mode: 'dry_run', status: 'cancelled', stop_requested_at: ago(1), stopped_by_name: null }), now)).toMatchObject({ title: 'What-If stopped', detail: expect.stringMatching(/^Stopped\. Nothing was sent to Teams/) });
  });

  it('still calls a scheduled run cancelled before it started just that', () => {
    const r = run({ status: 'cancelled', summary: {}, run_at: ago(1000) });
    expect(runMessage(r, now)).toMatchObject({ tone: 'info', title: 'Scheduled run cancelled' });
    expect(runStatusLabel(r)).toEqual({ label: 'cancelled', tone: 'informative' });
  });
});
