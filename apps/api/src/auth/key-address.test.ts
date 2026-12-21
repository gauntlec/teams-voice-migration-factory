import { describe, expect, it } from 'vitest';
import { keyUsableFrom, originOf, registrationAddress } from './key-address';

describe('registrationAddress: which address a new security key belongs to', () => {
  it('uses the host name of the web address', () => {
    expect(registrationAddress('https://www.voxshift.io', '')).toEqual({ ok: true, rpId: 'www.voxshift.io', origin: 'https://www.voxshift.io' });
    expect(registrationAddress('https://voice.contoso.test:8443', '')).toEqual({ ok: true, rpId: 'voice.contoso.test', origin: 'https://voice.contoso.test:8443' });
  });

  it('uses WEBAUTHN_RP_ID only when the web address is that name or under it', () => {
    expect(registrationAddress('https://www.voxshift.io', 'voxshift.io')).toMatchObject({ ok: true, rpId: 'voxshift.io' });
    expect(registrationAddress('https://www.voxshift.io', 'VOXSHIFT.IO.')).toMatchObject({ ok: true, rpId: 'voxshift.io' });
    // A setting that does not fit the address is ignored, never used to claim another site.
    expect(registrationAddress('https://www.voxshift.io', 'contoso.test')).toMatchObject({ ok: true, rpId: 'www.voxshift.io' });
    expect(registrationAddress('https://www.voxshift.io', 'shift.io')).toMatchObject({ ok: true, rpId: 'www.voxshift.io' });
    expect(registrationAddress('https://www.voxshift.io', 'io')).toMatchObject({ ok: true, rpId: 'www.voxshift.io' });
  });

  it('refuses addresses where browsers do not allow keys', () => {
    expect(registrationAddress('http://voice.contoso.test', '')).toMatchObject({ ok: false, reason: expect.stringMatching(/https/) });
    expect(registrationAddress('https://192.0.2.10', '')).toMatchObject({ ok: false, reason: expect.stringMatching(/IP address/) });
    expect(registrationAddress('https://[2001:db8::1]', '')).toMatchObject({ ok: false });
    expect(registrationAddress('not an address', '')).toMatchObject({ ok: false });
  });

  it('allows plain http for localhost (development)', () => {
    expect(registrationAddress('http://localhost:5173', '')).toEqual({ ok: true, rpId: 'localhost', origin: 'http://localhost:5173' });
  });
});

describe('keyUsableFrom: where a registered key may be used', () => {
  const key = { rpId: 'voice.contoso.test', origin: 'https://voice.contoso.test' };

  it('works at the address it was registered at, whatever the web address is now', () => {
    expect(keyUsableFrom(key, 'https://voice.contoso.test', 'https://voice.contoso.test')).toBe(true);
    expect(keyUsableFrom(key, 'https://voice.contoso.test', 'https://teams.fabrikam.test')).toBe(true);
  });

  it('works at a new web address under the same id, and only that one', () => {
    const parent = { rpId: 'contoso.test', origin: 'https://voice.contoso.test' };
    expect(keyUsableFrom(parent, 'https://calls.contoso.test', 'https://calls.contoso.test')).toBe(true);
    // Under the same name but not the web address: refused (another site under that name could be someone else's installation).
    expect(keyUsableFrom(parent, 'https://other.contoso.test', 'https://calls.contoso.test')).toBe(false);
    // The web address moved to a different name: the browser would refuse anyway.
    expect(keyUsableFrom(key, 'https://teams.fabrikam.test', 'https://teams.fabrikam.test')).toBe(false);
  });

  it('is never usable through the hub relay address or a look-alike', () => {
    expect(keyUsableFrom(key, 'https://contoso.hub.voxshift.io', 'https://voice.contoso.test')).toBe(false);
    expect(keyUsableFrom(key, 'https://voice.contoso.test.evil.test', 'https://voice.contoso.test')).toBe(false);
    expect(keyUsableFrom(key, 'http://voice.contoso.test', 'https://voice.contoso.test')).toBe(false);
    expect(keyUsableFrom(key, 'garbage', 'https://voice.contoso.test')).toBe(false);
  });

  it('originOf normalises to scheme://host[:port]', () => {
    expect(originOf('https://Voice.Contoso.test/path?q=1')).toBe('https://voice.contoso.test');
    expect(originOf('https://voice.contoso.test:443')).toBe('https://voice.contoso.test');
    expect(originOf('ftp://x.test')).toBeNull();
    expect(originOf(undefined)).toBeNull();
  });
});
