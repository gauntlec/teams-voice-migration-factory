import type { BuildAssignSpareNumbersResult } from '@tvmf/shared';

/**
 * Words for Design & Build's bulk edit option "Give each ticked user a spare number from the site's ranges"
 * (POST .../users|caps/assign-spare-numbers, BuildService.assignSpareNumbers).
 */

export type SpareKind = 'users' | 'caps';

const nounOf = (kind: SpareKind, n: number) => (kind === 'caps' ? (n === 1 ? 'common area phone' : 'common area phones') : n === 1 ? 'user' : 'users');

/** The check box's label in the bulk edit dialog. */
export function spareNumbersLabel(kind: SpareKind) {
  return `Give each ticked ${kind === 'caps' ? 'common area phone' : 'user'} a spare number from the site’s ranges`;
}

/** Too few spare numbers: the question asked before going on. */
export function shortfallMessage(r: { total: number; canGive: number; without: number }, kind: SpareKind) {
  return `${r.canGive} of ${r.total} ${nounOf(kind, r.total)} can be given a number; ${r.without} will not be given a number as there are not enough spare numbers.`;
}

/** The button that goes on anyway. */
export function shortfallConfirmLabel(r: { canGive: number }) {
  return r.canGive === 0 ? 'Go on without numbers' : `Give ${r.canGive} number${r.canGive === 1 ? '' : 's'}`;
}

/** What was done, for the message after Apply. */
export function spareNumbersDone(r: Extract<BuildAssignSpareNumbersResult, { status: 'done' }>, kind: SpareKind) {
  const title = `${r.given.length} ${nounOf(kind, r.given.length)} given a spare number`;
  if (r.notGiven.length === 0) return { title };
  const names = r.notGiven.map((n) => n.upn ?? 'one with no UPN');
  const shown = names.length > 5 ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more` : names.join(', ');
  return { title, body: `Not enough spare numbers for ${r.notGiven.length}: ${shown}.` };
}
