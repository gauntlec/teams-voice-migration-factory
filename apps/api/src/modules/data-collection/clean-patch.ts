/** Drop undefined keys and normalise '' to null for a partial update. */
export function cleanPatch<T extends Record<string, unknown>>(patch: T): Record<string, unknown> {
  // Object.fromEntries keeps every key as plain data, so a key such as '__proto__' can't change the result's prototype.
  return Object.fromEntries(
    Object.entries(patch)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, v === '' ? null : v]),
  );
}
