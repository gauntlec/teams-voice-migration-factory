import { describe, expect, it } from 'vitest';
import type { CmdletInvocation, DeploymentCompletedContext } from '@tvmf/shared';
import { invokeUnlessStopped, RunStopped, type BeforeCommand } from './deployment-stop';
import { renderEmail } from './mail/templates';
import type { CmdletResult } from './teams/executor';

const call = (n: number): CmdletInvocation => ({ cmdlet: `Set-Thing${n}`, parameters: { Identity: `u${n}@contoso.test` }, objectType: 'user' });

/** A run of commands as runCall sends them, with Stop pressed while the first one is still running in PowerShell. */
async function runWithStopDuring(stopDuring: number, total: number) {
  let stopRequestedBy: string | null = null;
  const sent: string[] = [];
  const finished: string[] = [];
  const recorded: string[] = [];
  const shown: string[] = [];
  const exec = {
    invoke: async (c: CmdletInvocation): Promise<CmdletResult> => {
      sent.push(c.cmdlet);
      if (sent.length === stopDuring) stopRequestedBy = 'user-1'; // pressed while this command is in PowerShell
      await new Promise((r) => setTimeout(r, 5));
      finished.push(c.cmdlet);
      return { result: 'applied', before: {}, after: {} };
    },
  };
  const beforeCommand: BeforeCommand = async (c) => {
    shown.push(c.cmdlet);
    if (stopRequestedBy) throw new RunStopped(stopRequestedBy);
  };
  let error: unknown = null;
  try {
    for (let i = 1; i <= total; i++) {
      const c = call(i);
      await invokeUnlessStopped(exec, c, { whatIf: false }, beforeCommand, async () => void recorded.push(c.cmdlet));
    }
  } catch (e) {
    error = e;
  }
  return { sent, finished, recorded, shown, error };
}

describe('Stop on a running deployment', () => {
  it('lets the command in progress finish and be recorded, then sends nothing more', async () => {
    const r = await runWithStopDuring(2, 5);
    expect(r.sent).toEqual(['Set-Thing1', 'Set-Thing2']);
    expect(r.finished).toEqual(r.sent);
    expect(r.recorded).toEqual(r.sent);
    // the third command was about to be shown, and was stopped there instead of being sent
    expect(r.shown).toEqual(['Set-Thing1', 'Set-Thing2', 'Set-Thing3']);
    expect(r.error).toBeInstanceOf(RunStopped);
    expect((r.error as RunStopped).stoppedBy).toBe('user-1');
  });

  it('runs every command when nobody presses Stop', async () => {
    const r = await runWithStopDuring(0, 3);
    expect(r.error).toBeNull();
    expect(r.recorded).toHaveLength(3);
  });
});

describe('the email for a stopped run', () => {
  const ctx: DeploymentCompletedContext = {
    recipientName: 'Alex Example',
    customerName: 'Contoso',
    siteName: 'London',
    sitecode: 'LON01',
    mode: 'execute',
    outcome: 'stopped',
    durationText: '42 s',
    total: 3,
    applied: 2,
    whatif: 0,
    skipped: 0,
    failed: 1,
    failures: [{ object: 'call_queue', cmdlet: 'New-CsCallQueue', message: 'Name in use.' }],
    errorMessage: 'Stopped by Sam Example.',
    runUrl: 'https://www.voxshift.io/deployment/sites/x',
  };

  it('says it was stopped, by whom, and to run Discovery before deploying again', () => {
    const m = renderEmail('deployment_completed', ctx as unknown as Record<string, unknown>);
    expect(m.subject).toBe('Deployment stopped — London');
    expect(m.text).toContain('Stopped by Sam Example.');
    expect(m.text).toContain('Run Discovery and check Planned changes before deploying again.');
    expect(m.text).toContain('New-CsCallQueue');
  });

  it('says a stopped What-If sent nothing', () => {
    const m = renderEmail('deployment_completed', { ...ctx, mode: 'dry_run' } as unknown as Record<string, unknown>);
    expect(m.subject).toBe('What-If stopped — London');
    expect(m.text).toContain('Nothing was sent to Teams.');
  });
});
