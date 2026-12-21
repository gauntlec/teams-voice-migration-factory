/**
 * Migration waves on Design & Build users and common area phones. Populate from Site Data puts everything it adds in one wave:
 * "Wave1" on the first load, then the next number after the highest wave the site's rows already use. The engineer can change any
 * row's wave afterwards; a value that isn't "Wave" and a number (any case, a space allowed) is left alone and not counted.
 */
const WAVE = /^\s*wave\s*(\d+)\s*$/i;

/** The wave number in a value like "Wave2" or "wave 2"; null for anything else. */
export function migrationWaveNumber(value: string | null | undefined): number | null {
  const m = WAVE.exec(value ?? '');
  return m ? Number(m[1]) : null;
}

/** The wave the next Populate uses, given the waves of the rows already on the site (users and common area phones count separately). */
export function nextMigrationWave(existing: readonly (string | null | undefined)[]): string {
  let highest = 0;
  for (const v of existing) {
    const n = migrationWaveNumber(v);
    if (n !== null && n > highest) highest = n;
  }
  return `Wave${highest + 1}`;
}
