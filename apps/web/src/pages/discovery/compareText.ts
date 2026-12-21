/* Small pure helpers for the voice comparisons (compareUsers.tsx, compareWith.tsx, build/compareWithTeams.tsx). */

/** "Nothing differs." / "1 thing differs." / "3 things differ." */
export function differsSentence(n: number): string {
  return n === 0 ? 'Nothing differs.' : `${n} ${n === 1 ? 'thing differs' : 'things differ'}.`;
}

/** How a person is named in a picker or heading: "Alex Example (alex@contoso.test)", or the address alone. */
export function personLabel(p: { displayName?: string | null; upn: string }): string {
  const name = p.displayName?.trim();
  return name && name.toLowerCase() !== p.upn.toLowerCase() ? `${name} (${p.upn})` : p.upn;
}

/** The rows to show: all of them, or only those that differ. */
export function visibleCompareRows<R extends { differs: boolean }>(rows: R[], onlyDiffs: boolean): R[] {
  return onlyDiffs ? rows.filter((r) => r.differs) : rows;
}
