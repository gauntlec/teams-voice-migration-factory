import type { CmdletInvocation } from './deployment';

/*
 * A number that is still held in Teams by someone else (docs/DEPLOYMENT.md, "A number still held by someone else").
 *
 * Teams refuses Set-CsPhoneNumberAssignment for a number another user, common area phone or resource account still has
 * ("has already been assigned to another target"). When the design moves that other holder to a different number in the same
 * run, the holder has to go first. When nothing in the run moves the holder off the number, the row that wants it is held back
 * (Not deployed, with why) instead of failing part way through.
 *
 * Shared by Planned changes (packages/db/src/preview.ts) and the deployment run (apps/worker/src/main.ts), so both say and do the same.
 */

/** One user, common area phone or resource account row, as planned against the stored live state. */
export interface NumberHandoffRow {
  id: string;
  objectType: 'user' | 'cap' | 'resource_account';
  upn: string;
  calls: CmdletInvocation[];
  /** In this deployment. False for a holder's row that is not (not selected, or on another site): only its plan is looked at. */
  inRun: boolean;
  /** Left out of this deployment for its own reasons (its blocking problems), so it frees nothing. */
  skipped?: boolean;
  /** On the deployment's site. A row on another site can't be included in this deployment. */
  sameSite?: boolean;
}

/** Who Teams has a number on, as of the last Discovery sync (or a check of the user since). */
export interface LiveNumberHolder {
  upn: string | null;
  name: string | null;
  kind: 'user' | 'resource_account' | 'other';
}

export interface NumberHandoffPlan {
  /** The deployment's rows (inRun), in the order to deploy them: a row that gives up a number goes before the row that takes it. */
  order: string[];
  /** Rows held back, and why: their number is still held in Teams and nothing in this deployment frees it first. */
  held: Map<string, string>;
  /** Rows that go ahead because another row in this deployment frees their number first, and what Planned changes says about it. */
  notes: Map<string, string>;
  /** Row id -> the row in this deployment that must free its number first (the run holds this row back if that one doesn't). */
  waitsFor: Map<string, { rowId: string; number: string; holder: string }>;
  /** Row id -> the number it is given and who Teams has it on now, for every row whose number someone else still holds. */
  takenFrom: Map<string, { number: string; holder: LiveNumberHolder }>;
}

/** Last 10 significant digits of a number or line URI (without any extension): how numbers are matched across Voxshift. */
export function numberMatchKey(v: string | null | undefined): string {
  const bare = String(v ?? '').replace(/^tel:/i, '').split(';')[0] ?? '';
  return bare.replace(/\D/g, '').slice(-10);
}

/** The call that gives this row a number (Set-CsPhoneNumberAssignment -Identity -PhoneNumber), if it has one. */
export function numberAssignmentCall(calls: CmdletInvocation[]): CmdletInvocation | undefined {
  return calls.find((c) => c.cmdlet === 'Set-CsPhoneNumberAssignment' && !!c.parameters.Identity && !!c.parameters.PhoneNumber);
}

/**
 * Whether this row's plan takes it off `number` (which Teams has on it now): a different number assigned (Teams replaces the old one),
 * or its numbers removed. Returns where it goes (null = no number), or undefined when it keeps the number.
 */
export function movesOffNumber(row: Pick<NumberHandoffRow, 'calls'>, number: string): { to: string | null } | undefined {
  const key = numberMatchKey(number);
  for (const c of row.calls) {
    if (c.cmdlet === 'Remove-CsPhoneNumberAssignment' && c.parameters.Identity && (c.parameters.RemoveAll === true || numberMatchKey(String(c.parameters.PhoneNumber ?? '')) === key)) {
      return { to: null };
    }
  }
  const set = numberAssignmentCall(row.calls);
  if (set && numberMatchKey(String(set.parameters.PhoneNumber)) !== key) return { to: String(set.parameters.PhoneNumber) };
  return undefined;
}

/** How a holder is named in a message: "Name (upn)", or whichever of the two Teams gave. */
export function holderLabel(h: LiveNumberHolder): string {
  if (h.name && h.upn && h.name.toLowerCase() !== h.upn.toLowerCase()) return `${h.name} (${h.upn})`;
  return h.upn ?? h.name ?? (h.kind === 'resource_account' ? 'a resource account' : 'something else');
}

/**
 * Works out, for the rows of one deployment, which numbers are still held in Teams by someone else, and what to do about each:
 * go ahead after the row that frees it (and deploy in that order), or hold the row back and say why.
 * `holders` is keyed by numberMatchKey of the number. `rows` holds the deployment's rows (inRun) and, for holders that are not in it,
 * their own design rows (inRun false), when they have one.
 */
export function planNumberHandoffs(rows: NumberHandoffRow[], holders: Map<string, LiveNumberHolder>): NumberHandoffPlan {
  const run = rows.filter((r) => r.inRun);
  const held = new Map<string, string>();
  const notes = new Map<string, string>();
  const waitsFor = new Map<string, { rowId: string; number: string; holder: string }>();
  const takenFrom = new Map<string, { number: string; holder: LiveNumberHolder }>();
  const byUpn = (upn: string | null) => {
    if (!upn) return undefined;
    const u = upn.toLowerCase();
    const matches = rows.filter((r) => r.upn.toLowerCase() === u);
    return matches.find((r) => r.inRun) ?? matches.find((r) => r.sameSite !== false) ?? matches[0];
  };

  for (const row of run) {
    if (row.skipped) continue;
    const set = numberAssignmentCall(row.calls);
    if (!set) continue;
    const number = String(set.parameters.PhoneNumber);
    const holder = holders.get(numberMatchKey(number));
    if (!holder) continue;
    if (holder.upn && holder.upn.toLowerCase() === row.upn.toLowerCase()) continue; // it already has it
    takenFrom.set(row.id, { number, holder });
    const who = holderLabel(holder);
    const start = `${number} is still held in Teams by ${who}.`;
    const holderRow = byUpn(holder.upn);
    const move = holderRow ? movesOffNumber(holderRow, number) : undefined;
    if (holderRow && move && holderRow.inRun && !holderRow.skipped) {
      waitsFor.set(row.id, { rowId: holderRow.id, number, holder: who });
      notes.set(row.id, move.to ? `${start} It moves to ${move.to} in this deployment, so that runs first.` : `${start} Its number is removed in this deployment, so that runs first.`);
    } else if (holderRow && move && holderRow.inRun) {
      held.set(row.id, `${start} Its own change is left out of this deployment (see its row), so this number can't be given yet. Fix that and deploy it first.`);
    } else if (holderRow && move && holderRow.sameSite !== false) {
      held.set(row.id, `${start} Deploy ${who} first, or include it in this deployment.`);
    } else if (holderRow && move) {
      held.set(row.id, `${start} Deploy ${who} first: their change is on another site.`);
    } else if (holderRow) {
      held.set(row.id, `${start} Nothing in the design moves it off this number. Change one of the two designs.`);
    } else {
      held.set(row.id, `${start} Nothing in the design moves it off this number. Free the number in Teams, or give this row a different number.`);
    }
  }

  // Two or more rows that each wait for the next (a swap): Teams can't do it in one step, so they are all held back.
  for (const start of waitsFor.keys()) {
    const path: string[] = [];
    let at: string | undefined = start;
    while (at && waitsFor.has(at) && !path.includes(at) && !held.has(at)) {
      path.push(at);
      at = waitsFor.get(at)!.rowId;
    }
    if (!at || !path.includes(at)) continue;
    const cycle = path.slice(path.indexOf(at));
    for (const id of cycle) {
      const w = waitsFor.get(id)!;
      held.set(id, `${w.number} is still held in Teams by ${w.holder}, who is to take this row's number in the same deployment. Teams can't swap numbers in one step: give one of them a spare number first and deploy it, then finish the swap.`);
      notes.delete(id);
    }
  }

  // A row waiting for one that is held back can't go either.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, w] of waitsFor) {
      if (held.has(id) || !held.has(w.rowId)) continue;
      held.set(id, `${w.number} is still held in Teams by ${w.holder}, whose own change is held back in this deployment, so this number can't be given yet.`);
      notes.delete(id);
      changed = true;
    }
  }

  // Deploy order: the deployment's own order, except that a row freeing a number goes just before the first row that takes it.
  const order: string[] = [];
  const placed = new Set<string>();
  const place = (id: string, depth = 0) => {
    if (placed.has(id) || depth > run.length) return;
    const w = waitsFor.get(id);
    if (w && !held.has(id)) place(w.rowId, depth + 1);
    if (placed.has(id)) return;
    placed.add(id);
    order.push(id);
  };
  for (const r of run) place(r.id);

  return { order, held, notes, waitsFor, takenFrom };
}

/** Teams' refusal when a number is still on another user or resource account. */
export function isNumberHeldByAnotherError(message: string | null | undefined): boolean {
  return /already (been )?assigned to another target/i.test(message ?? '');
}

/** The Not deployed reason for a row whose number Teams refused because someone else still has it. */
export function numberRefusedReason(number: string, laterCommands: number, objectType: string): string {
  const what = objectType === 'cap' ? 'common area phone' : objectType === 'resource_account' ? 'resource account' : 'user';
  const left = laterCommands > 0 ? ` ${laterCommands} later command${laterCommands === 1 ? ' was' : 's were'} not run for this ${what}.` : '';
  return `${number} is still held in Teams by another user or resource account, so Teams refused it.${left} Free the number, or deploy whoever holds it first, then deploy this ${what} again.`;
}
