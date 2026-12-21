import { NOT_DEPLOYED_CMDLET, renderCommand, type CmdletInvocation, type PreambleStep } from './deployment';

/**
 * The Live window on the Deployment page (docs/DEPLOYMENT.md "Watching a run live"): each command as the worker finishes it, and
 * the one it is running now. The text is the same PowerShell that Planned changes and the exported script show, with any value
 * whose parameter name looks secret replaced by ***. Deployment commands never carry a password or key today; this is so one
 * added later can't appear on screen by accident.
 */

/** `deployments.current_step` (migration 0112): the command running right now. */
export interface DeploymentCurrentStep {
  /** the command as PowerShell, secrets masked */
  command: string;
  /** what it is for: user, call_queue, ... */
  objectType: string;
  startedAt: string;
}

export const MASKED_VALUE = '***';
const SECRET_NAME = /password|secret|token|credential|apikey|api_key|privatekey|private_key|sharedkey|passphrase/i;

/** True for a parameter whose value must never be shown. */
export const isSecretParameter = (name: string) => SECRET_NAME.test(name);

function maskParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parameters ?? {})) out[k] = isSecretParameter(k) && v !== null && v !== undefined && v !== '' ? MASKED_VALUE : v;
  return out;
}

function maskStep(step: PreambleStep): PreambleStep {
  if (step.kind === 'assign') return isSecretParameter(step.property) ? { ...step, value: MASKED_VALUE } : step;
  return { ...step, parameters: maskParameters(step.parameters) };
}

/** The command as the Live window shows it. */
export function liveCommandText(call: Pick<CmdletInvocation, 'cmdlet' | 'parameters' | 'preamble' | 'assignTo'>): string {
  return renderCommand({
    cmdlet: call.cmdlet,
    parameters: maskParameters(call.parameters),
    objectType: '',
    ...(call.assignTo ? { assignTo: call.assignTo } : {}),
    ...(call.preamble ? { preamble: call.preamble.map(maskStep) } : {}),
  });
}

/** One finished command (a deployment_changes row), as lines for the Live window. */
export interface LiveLine {
  seq: number;
  /** the PowerShell, or for a row left out, a comment naming it */
  command: string;
  result: 'applied' | 'skipped' | 'failed' | 'whatif';
  /** what happened, in words; the error text for a failure */
  outcome: string;
}

const RESULT_WORDS: Record<LiveLine['result'], string> = {
  applied: 'Done',
  whatif: 'What-If only: not sent to Teams',
  skipped: 'Skipped',
  failed: 'Failed',
};

export function liveLine(row: { seq: number; cmdlet: string; parameters?: unknown; result: string; message: string | null }): LiveLine {
  const result = (['applied', 'skipped', 'failed', 'whatif'].includes(row.result) ? row.result : 'skipped') as LiveLine['result'];
  const params = (row.parameters && typeof row.parameters === 'object' ? row.parameters : {}) as Record<string, unknown>;
  const command =
    row.cmdlet === NOT_DEPLOYED_CMDLET ? `# Not deployed: ${String(params.upn ?? '')}`.trimEnd() : liveCommandText({ cmdlet: row.cmdlet, parameters: params });
  const message = row.message?.trim();
  return { seq: row.seq, command, result, outcome: message ? `${RESULT_WORDS[result]}: ${message}` : RESULT_WORDS[result] };
}
