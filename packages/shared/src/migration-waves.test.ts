import { describe, expect, it } from 'vitest';
import { migrationWaveNumber, nextMigrationWave } from './migration-waves';

describe('migration waves', () => {
  it('reads the number from "WaveN" in any case, with or without a space, and nothing else', () => {
    expect(migrationWaveNumber('Wave2')).toBe(2);
    expect(migrationWaveNumber('wave 12')).toBe(12);
    expect(migrationWaveNumber(' WAVE3 ')).toBe(3);
    expect(migrationWaveNumber('Phase 2')).toBeNull();
    expect(migrationWaveNumber('Wave2b')).toBeNull();
    expect(migrationWaveNumber('')).toBeNull();
    expect(migrationWaveNumber(null)).toBeNull();
  });

  it('starts at Wave1 and otherwise goes one past the highest wave in use', () => {
    expect(nextMigrationWave([])).toBe('Wave1');
    expect(nextMigrationWave([null, 'Pilot', ''])).toBe('Wave1');
    expect(nextMigrationWave(['Wave1', 'Wave1'])).toBe('Wave2');
    expect(nextMigrationWave(['Wave1', 'wave 3', 'Wave2', null])).toBe('Wave4');
  });
});
