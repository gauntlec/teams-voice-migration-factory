import { NOT_DEPLOYED_CMDLET } from './deployment';
import type { DeploymentVerification } from './deployment-verify';

/**
 * What a site's deployment screen says about its runs: is one running, is it being checked in Teams, how did it end. A live run has
 * two stages after the click: sending the changes, then (about a minute later, as Teams takes a moment to show them) reading them
 * back. Until that read-back the stored live state is still from before the run, so its rows still look undeployed.
 */

/** A re-check older than this never finished (the worker stopped mid-way), so it no longer counts as under way. */
export const VERIFY_STALE_MS = 60 * 60_000;
/** How long the screen keeps showing how a run ended. */
export const RUN_RESULT_SHOWN_MS = 15 * 60_000;
export const NOTHING_CHANGED_REASON = 'Nothing was changed live, so there was nothing to check.';

export interface DeploymentRunStatus {
  id: string;
  mode: string;
  status: string;
  run_at?: string | null;
  summary?: Record<string, number> | null;
  verification?: DeploymentVerification | null;
  finished_at?: string | null;
  /** how many changes have gone out so far, while it is running */
  changes_done?: number;
  /** Stop was pressed (migration 0112): the run stops before its next command, then ends as 'cancelled'. */
  stop_requested_at?: string | null;
  /** who pressed Stop, by name, added by the API */
  stopped_by_name?: string | null;
}

/** A run that was stopped part way with Stop, as against a scheduled run cancelled before it started. */
export const wasStopped = (r: Pick<DeploymentRunStatus, 'status' | 'stop_requested_at'>) => r.status === 'cancelled' && !!r.stop_requested_at;

/** What the screen and the email say to do after a run was stopped part way. */
export const STOPPED_ADVICE =
  'Anything already done stays done, and an object may be half set up (for example a queue created but its resource account not linked). Run Discovery and check Planned changes before deploying again.';

export type RunStage = 'scheduled' | 'starting' | 'running' | 'checking' | 'finished';

export function runStage(r: DeploymentRunStatus, now = Date.now()): RunStage {
  if (r.status === 'queued') return r.run_at && Date.parse(r.run_at) > now ? 'scheduled' : 'starting';
  if (r.status === 'running') return 'running';
  const v = r.verification;
  if (r.mode === 'execute' && r.status === 'completed' && v?.status === 'pending' && now - Date.parse(v.startedAt) <= VERIFY_STALE_MS) return 'checking';
  return 'finished';
}

export const isRunActive = (r: DeploymentRunStatus, now = Date.now()) => ['starting', 'running', 'checking'].includes(runStage(r, now));

const changes = (n: number) => `${n} change${n === 1 ? '' : 's'}`;

export interface RunMessage {
  tone: 'progress' | 'success' | 'info' | 'warning' | 'error';
  title: string;
  detail: string;
}

/**
 * How a live run's re-check in Teams came out. A finished re-check is stored with status 'verified' whatever it found (that status
 * means "the check ran"), so the verdict is worked out here: 'matches' only when every account or voice app checked matches the
 * design, 'differs' when any of them doesn't. Old runs read the same way, as nothing stored has changed.
 */
export type VerificationOutcome = 'checking' | 'matches' | 'differs' | 'not_checked' | 'failed';

export function verificationOutcome(v: DeploymentVerification): VerificationOutcome {
  if (v.status === 'pending') return 'checking';
  if (v.status !== 'verified') return v.status === 'failed' ? 'failed' : 'not_checked';
  if (!(v.checked > 0)) return 'not_checked';
  return v.differing.length > 0 || v.matched < v.checked ? 'differs' : 'matches';
}

/** "2 of 3 match" / "1 of 1 matches". */
export function verificationMatchText(v: { matched: number; checked: number }): string {
  return `${v.matched} of ${v.checked} ${v.checked === 1 ? 'matches' : 'match'}`;
}

/** How many checked items differ: the rows listed, or the gap between checked and matched if that is bigger. */
const differCount = (v: { matched: number; checked: number; differing: unknown[] }) => Math.max(v.differing.length, v.checked - v.matched);

/** One sentence on the re-check, added to a headline's detail. Empty when there is nothing to say yet. */
function verificationSentence(v: DeploymentVerification | null | undefined): string {
  if (!v) return '';
  const outcome = verificationOutcome(v);
  if (outcome === 'checking') return 'Checking Teams now.';
  if (outcome === 'matches' && v.status === 'verified') return `Confirmed in Teams: ${verificationMatchText(v)}.`;
  if (outcome === 'differs' && v.status === 'verified') return `Differs in Teams: ${verificationMatchText(v)}.`;
  if (v.status === 'skipped' || v.status === 'failed') return v.reason === NOTHING_CHANGED_REASON ? '' : `Not confirmed in Teams: ${v.reason}`;
  return 'Not confirmed in Teams.';
}

const withSentence = (detail: string, v: DeploymentVerification | null | undefined) => {
  const extra = verificationSentence(v);
  return extra ? `${detail} ${extra}` : detail;
};

export function runMessage(r: DeploymentRunStatus, now = Date.now()): RunMessage {
  const live = r.mode === 'execute';
  const applied = r.summary?.applied ?? 0;
  const failed = r.summary?.failed ?? 0;
  const skipped = r.summary?.skipped ?? 0;
  const whatif = r.summary?.whatif ?? 0;
  const stage = runStage(r, now);
  if (stage === 'starting') return { tone: 'progress', title: live ? 'Starting the live deployment…' : 'Starting the What-If…', detail: 'Waiting for the sign-in to the customer tenant to be free.' };
  if (stage === 'running') {
    const done = r.changes_done ?? 0;
    if (r.stop_requested_at) {
      const by = r.stopped_by_name ? ` ${r.stopped_by_name} pressed Stop.` : '';
      return { tone: 'progress', title: 'Stopping…', detail: `${by} The run stops once the command running now has finished. ${changes(done)} done so far.`.trim() };
    }
    if (!live) return { tone: 'progress', title: 'What-If running…', detail: `${changes(done)} worked out so far. Nothing is sent to Teams.` };
    return { tone: 'progress', title: 'Deploying to Teams…', detail: `${changes(done)} sent so far. This keeps running if you leave this page.` };
  }
  if (stage === 'checking') {
    return {
      tone: 'progress',
      title: 'Sent to Teams. Checking they took effect…',
      detail: `${changes(applied)} sent${failed ? `, ${failed} failed` : ''}${skipped ? `, ${skipped} not deployed` : ''}. Voxshift waits about a minute, then reads them back from Teams. Don't deploy these again: they show as "checking Teams" until this finishes.`,
    };
  }
  if (wasStopped(r)) {
    const by = r.stopped_by_name ? `Stopped by ${r.stopped_by_name}.` : 'Stopped.';
    if (!live) return { tone: 'warning', title: 'What-If stopped', detail: `${by} Nothing was sent to Teams. Run the What-If again to see everything it would do.` };
    const done = `${changes(applied)} applied${failed ? `, ${failed} failed` : ''}${skipped ? `, ${skipped} not deployed` : ''} before it stopped.`;
    return { tone: 'warning', title: 'Deployment stopped', detail: `${by} ${done} ${STOPPED_ADVICE}` };
  }
  if (r.status === 'cancelled') return { tone: 'info', title: 'Scheduled run cancelled', detail: 'It was cancelled before it started. Nothing was sent to Teams.' };
  if (r.status === 'failed') return { tone: 'error', title: live ? 'The deployment did not finish' : 'The What-If did not finish', detail: 'See Run history for what was done before it stopped.' };
  const notDeployed = skipped ? `, ${skipped} not deployed` : '';
  if (!live) {
    if (failed) return { tone: 'error', title: `What-If found ${failed} problem${failed === 1 ? '' : 's'}`, detail: `Nothing was sent to Teams. See the run for what failed${skipped ? ` and the ${skipped} that would not be deployed` : ''}.` };
    if (skipped) return { tone: 'warning', title: `What-If complete, ${skipped} would not be deployed`, detail: `${changes(whatif)} worked out. Nothing was sent to Teams. The run lists what would be held back and why.` };
    return { tone: 'info', title: 'What-If complete', detail: whatif ? `${changes(whatif)} worked out. Nothing was sent to Teams.` : 'Nothing to change. Nothing was sent to Teams.' };
  }
  const v = r.verification;
  if (failed) {
    return {
      tone: 'error',
      title: `Completed, ${failed} failed${notDeployed}`,
      detail: withSentence(`${changes(applied)} applied, ${failed} failed${notDeployed}. See the run for what failed and why.`, v),
    };
  }
  if (applied && skipped) return { tone: 'warning', title: `Completed, ${skipped} not deployed`, detail: withSentence(`${changes(applied)} applied. ${skipped} held back: the run lists what and why.`, v) };
  if (!applied && skipped) return { tone: 'warning', title: `Nothing deployed: ${skipped} held back`, detail: 'Nothing was sent to Teams. The run lists what was held back and why.' };
  if (!applied) return { tone: 'info', title: 'Nothing to deploy', detail: 'What you selected already matches Teams, so nothing was sent.' };
  const outcome = v ? verificationOutcome(v) : null;
  if (v?.status === 'verified' && outcome === 'differs') {
    const differ = differCount(v);
    return {
      tone: 'warning',
      title: `Completed, but ${differ} ${differ === 1 ? 'differs' : 'differ'} in Teams`,
      detail: `${changes(applied)} applied. ${verificationMatchText(v)} in Teams: see Run history for what differs. Teams can take a few minutes to show a change.`,
    };
  }
  if (v?.status === 'verified' && outcome === 'matches') {
    return { tone: 'success', title: 'Deployment complete', detail: `${changes(applied)} applied and confirmed in Teams (${v.matched} of ${v.checked} checked ${v.checked === 1 ? 'matches' : 'match'}).` };
  }
  if (v?.status === 'skipped' || v?.status === 'failed') return { tone: 'warning', title: 'Deployed, but not confirmed in Teams', detail: `${changes(applied)} applied. ${v.reason}` };
  return { tone: 'warning', title: 'Deployed, but not confirmed in Teams', detail: `${changes(applied)} applied. Run Validate against tenant on this site to check them.` };
}

/** The Run history's status badge: failures and anything not deployed are named, so a run with either never reads as a clean "completed". */
export function runStatusLabel(r: Pick<DeploymentRunStatus, 'mode' | 'status' | 'summary' | 'run_at' | 'stop_requested_at'>): { label: string; tone: 'success' | 'danger' | 'warning' | 'informative' } {
  const failed = r.summary?.failed ?? 0;
  const skipped = r.summary?.skipped ?? 0;
  if (r.status === 'failed') return { label: 'failed', tone: 'danger' };
  if (wasStopped(r)) return { label: 'stopped', tone: 'warning' };
  if (r.status === 'running' && r.stop_requested_at) return { label: 'stopping', tone: 'warning' };
  if (r.status === 'completed') {
    const parts = [failed ? `${failed} failed` : '', skipped ? `${skipped} not deployed` : ''].filter(Boolean);
    if (parts.length) return { label: `completed, ${parts.join(', ')}`, tone: failed ? 'danger' : 'warning' };
    if (r.mode === 'execute' && (r.summary?.applied ?? 0) === 0) return { label: 'nothing to change', tone: 'informative' };
    return { label: 'completed', tone: 'success' };
  }
  if (r.status === 'queued' && r.run_at) return { label: 'scheduled', tone: 'informative' };
  return { label: r.status, tone: 'informative' };
}

/** One thing a run held back (a 'skipped' change), with why: listed at the top of the run's result. */
export interface HeldBackItem {
  objectType: string;
  /** the user, phone, queue or attendant's name; for a step that was skipped on its own, the command */
  name: string;
  reason: string;
}

export function heldBackItems(rows: readonly { cmdlet: string; object_type: string; result: string; message: string | null; parameters?: unknown }[]): HeldBackItem[] {
  return rows
    .filter((c) => c.result === 'skipped')
    .map((c) => {
      const p = (c.parameters ?? {}) as Record<string, unknown>;
      const name = c.cmdlet === NOT_DEPLOYED_CMDLET ? String(p.upn ?? '') : '';
      return { objectType: c.object_type, name: name || c.cmdlet, reason: c.message?.trim() || 'No reason was recorded.' };
    });
}

/** The runs to show at the top of the screen: everything under way (oldest first), then the latest to finish, until it is dismissed or old. */
export function runsToShow(runs: readonly DeploymentRunStatus[], dismissed: ReadonlySet<string> = new Set(), now = Date.now()): DeploymentRunStatus[] {
  const active = runs.filter((r) => isRunActive(r, now)).reverse();
  const finished = runs.find((r) => runStage(r, now) === 'finished' && !!r.finished_at && now - Date.parse(r.finished_at) <= RUN_RESULT_SHOWN_MS);
  return [...active, ...(finished && !dismissed.has(finished.id) ? [finished] : [])];
}

/** Changes whenever a run moves on a stage, which is when the planned changes need reading again. */
export function runsSignature(runs: readonly DeploymentRunStatus[], now = Date.now()): string {
  return runs
    .slice(0, 10)
    .map((r) => `${r.id}:${runStage(r, now)}:${r.verification?.status ?? ''}`)
    .join('|');
}
