/**
 * Design & Build's "Deploy with what it needs" opens the Deployment page with the rows to deploy in `?select=` (comma-separated row
 * ids). These two helpers turn that into the rows the Deployment page ticks on arrival.
 */

/** The row ids in a `?select=` value, without blanks or repeats. */
export function rowIdsFromSelectParam(value: string | null | undefined): string[] {
  if (!value) return [];
  return [...new Set(value.split(',').map((s) => s.trim()).filter(Boolean))];
}

/**
 * The wanted rows that can be ticked: only those in the page's list of changes that are selectable now. A row with nothing to
 * change is not in the list, and one still being sent or read back can't be selected, so neither is ticked.
 */
export function rowsToTick(wanted: readonly string[], selectable: readonly { rowId: string }[]): string[] {
  const here = new Set(selectable.map((r) => r.rowId));
  return wanted.filter((id) => here.has(id));
}
