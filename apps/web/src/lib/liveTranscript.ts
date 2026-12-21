/**
 * The Live window's bookkeeping (components/DeploymentLivePanel.tsx): it asks for the changes after the last one it has every 2 seconds,
 * so two answers can overlap. Kept here, apart from the screen, so it can be tested.
 */

/** Adds newly read changes to the transcript, in order, once each, whatever order or overlap the answers came in. */
export function mergeBySeq<T extends { seq: number }>(have: readonly T[], incoming: readonly T[]): T[] {
  if (!incoming.length) return have as T[];
  const seen = new Set(have.map((r) => r.seq));
  const fresh = incoming.filter((r) => !seen.has(r.seq) && seen.add(r.seq));
  if (!fresh.length) return have as T[];
  return [...have, ...fresh].sort((a, b) => a.seq - b.seq);
}

/** The highest change the transcript has, for the next ?afterSeq=. */
export const lastSeq = (rows: readonly { seq: number }[]) => rows.reduce((m, r) => Math.max(m, r.seq), 0);

/** Stop is offered to the engineer who started a running run, and to a Super Admin, with the permission to run live deployments. */
export function canStopRun(
  run: { status: string; created_by: string },
  me: { id: string; role: string } | null,
  canExecute: boolean,
): boolean {
  if (!me || !canExecute || run.status !== 'running') return false;
  return run.created_by === me.id || me.role === 'SUPER_ADMIN';
}

/** "running for 12 s" / "running for 2 min 05 s". */
export function elapsedText(startedAt: string, now = Date.now()): string {
  const secs = Math.max(0, Math.round((now - Date.parse(startedAt)) / 1000));
  return secs < 90 ? `${secs} s` : `${Math.floor(secs / 60)} min ${String(secs % 60).padStart(2, '0')} s`;
}
