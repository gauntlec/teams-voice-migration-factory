import { describe, expect, it } from 'vitest';
import { cleanPatch } from './clean-patch';

describe('cleanPatch', () => {
  it("drops undefined and turns '' into null", () => {
    expect(cleanPatch({ a: 'x', b: '', c: undefined, d: 0 })).toEqual({ a: 'x', b: null, d: 0 });
  });

  it("keeps a '__proto__' key as plain data, not as the result's prototype", () => {
    const out = cleanPatch(JSON.parse('{"__proto__":{"polluted":true},"name":"Site"}'));
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect((out as { polluted?: unknown }).polluted).toBeUndefined();
  });
});
