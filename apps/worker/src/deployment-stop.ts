import { liveCommandText, type CmdletInvocation, type DeploymentCurrentStep } from '@tvmf/shared';
import type { Scoped } from '@tvmf/db';
import type { CmdletResult, TeamsExecutor } from './teams/executor';

/**
 * Watching a run live and stopping it (docs/DEPLOYMENT.md "Watching a run live", "Stopping a run").
 *
 * Before each command the worker writes it to `deployments.current_step` (for the Live window) and, in the same update, reads back
 * whether Stop has been pressed. If it has, the command is not sent and RunStopped is thrown; handleDeploymentRun ends the run as
 * 'cancelled'. A command already sent to Teams is always left to finish: PowerShell is never killed part way through one, so Teams
 * is never left with a command half done by us.
 */
export class RunStopped extends Error {
  constructor(readonly stoppedBy: string | null) {
    super('The run was stopped.');
    this.name = 'RunStopped';
  }
}

/** What runs before each command: show it as the current step, and stop instead if Stop was pressed. */
export type BeforeCommand = (call: Pick<CmdletInvocation, 'cmdlet' | 'parameters' | 'preamble' | 'assignTo' | 'objectType'>) => Promise<void>;

/** The database half: one update per command, which also says whether Stop has been pressed. */
export function stopGuard(s: Scoped, deploymentId: string): { beforeCommand: BeforeCommand; clearStep: () => Promise<void> } {
  return {
    beforeCommand: async (call) => {
      const step: DeploymentCurrentStep = { command: liveCommandText(call), objectType: call.objectType, startedAt: new Date().toISOString() };
      const row = await s
        .updateTable('deployments')
        .set({ current_step: step })
        .where('id', '=', deploymentId)
        .returning(['stop_requested_at', 'stop_requested_by'])
        .executeTakeFirst();
      if (row?.stop_requested_at) {
        await s.updateTable('deployments').set({ current_step: null }).where('id', '=', deploymentId).execute();
        throw new RunStopped(row.stop_requested_by);
      }
    },
    clearStep: async () => {
      await s.updateTable('deployments').set({ current_step: null }).where('id', '=', deploymentId).execute();
    },
  };
}

/**
 * Sends one command unless Stop was pressed first. `beforeCommand` throws RunStopped to stop; the command in progress is never
 * interrupted, and `afterCommand` (recording it) runs before the next check, so everything sent is on the record.
 */
export async function invokeUnlessStopped(
  exec: Pick<TeamsExecutor, 'invoke'>,
  call: CmdletInvocation,
  opts: { whatIf: boolean },
  beforeCommand: BeforeCommand,
  afterCommand: (res: CmdletResult) => Promise<void>,
): Promise<CmdletResult> {
  await beforeCommand(call);
  const res = await exec.invoke(call, opts);
  await afterCommand(res);
  return res;
}
