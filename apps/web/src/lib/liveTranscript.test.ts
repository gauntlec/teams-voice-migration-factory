import { describe, expect, it } from 'vitest';
import { canStopRun, elapsedText, lastSeq, mergeBySeq } from './liveTranscript';

describe('the Live window', () => {
  it('adds each change once, in order, when answers overlap or arrive late', () => {
    const have = [{ seq: 1 }, { seq: 2 }];
    expect(mergeBySeq(have, [{ seq: 2 }, { seq: 4 }, { seq: 3 }])).toEqual([{ seq: 1 }, { seq: 2 }, { seq: 3 }, { seq: 4 }]);
    expect(mergeBySeq(have, [{ seq: 1 }])).toBe(have);
    expect(mergeBySeq([], [{ seq: 5 }, { seq: 5 }])).toEqual([{ seq: 5 }]);
    expect(lastSeq([{ seq: 3 }, { seq: 9 }, { seq: 4 }])).toBe(9);
    expect(lastSeq([])).toBe(0);
  });

  it('offers Stop only on a running run, to whoever started it or a Super Admin', () => {
    const run = { status: 'running', created_by: 'u1' };
    expect(canStopRun(run, { id: 'u1', role: 'ENGINEER' }, true)).toBe(true);
    expect(canStopRun(run, { id: 'u2', role: 'ENGINEER' }, true)).toBe(false);
    expect(canStopRun(run, { id: 'u2', role: 'SUPER_ADMIN' }, true)).toBe(true);
    expect(canStopRun(run, { id: 'u1', role: 'ENGINEER' }, false)).toBe(false);
    expect(canStopRun({ ...run, status: 'completed' }, { id: 'u1', role: 'ENGINEER' }, true)).toBe(false);
    expect(canStopRun(run, null, true)).toBe(false);
  });

  it('says how long the command has been running', () => {
    const now = Date.parse('2026-12-21T10:00:00Z');
    expect(elapsedText('2026-12-21T09:59:48Z', now)).toBe('12 s');
    expect(elapsedText('2026-12-21T09:57:55Z', now)).toBe('2 min 05 s');
  });
});
