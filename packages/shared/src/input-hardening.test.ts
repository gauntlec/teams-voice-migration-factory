import { describe, expect, it } from 'vitest';
import { trimChar, trimCharEnd } from './trim-char';
import { suggestCapUpn } from './service-request-build';
import { isPolicyKey } from './domain';

describe('trimCharEnd', () => {
  it('removes every trailing copy of the character and nothing else', () => {
    expect(trimCharEnd('https://idp.example.com/', '/')).toBe('https://idp.example.com');
    expect(trimCharEnd('https://idp.example.com///', '/')).toBe('https://idp.example.com');
    expect(trimCharEnd('https://idp.example.com', '/')).toBe('https://idp.example.com');
    expect(trimCharEnd('///', '/')).toBe('');
    expect(trimCharEnd('', '/')).toBe('');
  });

  it('stays fast on a long run of the character that is not at the end', () => {
    const hostile = `${'/'.repeat(200_000)}x`;
    const started = Date.now();
    expect(trimCharEnd(hostile, '/')).toBe(hostile);
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe('trimChar', () => {
  it('removes the character from both ends only', () => {
    expect(trimChar('..reception.desk..', '.')).toBe('reception.desk');
    expect(trimChar('reception.desk', '.')).toBe('reception.desk');
    expect(trimChar('....', '.')).toBe('');
  });
});

describe('suggestCapUpn', () => {
  it('still makes the same suggestion', () => {
    expect(suggestCapUpn('Reception desk', 'contoso.com')).toBe('reception.desk@contoso.com');
    expect(suggestCapUpn('  -- Lobby phone! --', 'contoso.com')).toBe('lobby.phone@contoso.com');
    expect(suggestCapUpn('!!!', 'contoso.com')).toBeNull();
    expect(suggestCapUpn('Lobby', null)).toBeNull();
  });

  it('stays fast on a very long name', () => {
    const started = Date.now();
    suggestCapUpn(`${'. '.repeat(100_000)}x`, 'contoso.com');
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('isPolicyKey', () => {
  it('accepts the policy kinds only', () => {
    expect(isPolicyKey('calling_policy')).toBe(true);
    expect(isPolicyKey('voice_routing_policy')).toBe(true);
    expect(isPolicyKey('__proto__')).toBe(false);
    expect(isPolicyKey('constructor')).toBe(false);
    expect(isPolicyKey('made_up_policy')).toBe(false);
  });
});
