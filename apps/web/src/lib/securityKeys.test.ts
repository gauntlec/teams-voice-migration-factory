import { describe, expect, it } from 'vitest';
import { browserSupportsKeys, errorCode, keyPromptProblem, readSecondStep, recoveryCodesText } from './securityKeys';

describe('readSecondStep', () => {
  it('reads the second-step answer, with or without a key on the account', () => {
    expect(readSecondStep({ message: 'MFA code required', code: 'mfa_required', securityKeys: true })).toEqual({ securityKeys: true });
    expect(readSecondStep({ message: 'MFA code required', code: 'mfa_required', securityKeys: false })).toEqual({ securityKeys: false });
    // An older server: the message alone, no key offered.
    expect(readSecondStep({ message: 'MFA code required', statusCode: 401 })).toEqual({ securityKeys: false });
  });
  it('is null for anything else', () => {
    expect(readSecondStep({ message: 'Invalid credentials' })).toBeNull();
    expect(readSecondStep(undefined)).toBeNull();
    expect(readSecondStep('MFA code required')).toBeNull();
  });
});

describe('errorCode', () => {
  it('returns the code string only', () => {
    expect(errorCode({ code: 'key_not_accepted' })).toBe('key_not_accepted');
    expect(errorCode({ code: 3 })).toBeNull();
    expect(errorCode(null)).toBeNull();
  });
});

describe('keyPromptProblem', () => {
  const err = (name: string, code?: string) => Object.assign(new Error('x'), { name, ...(code ? { code } : {}) });
  it('treats a closed or timed-out prompt as a cancel and points back to the code', () => {
    const p = keyPromptProblem(err('NotAllowedError'), false);
    expect(p.cancelled).toBe(true);
    expect(p.message).toMatch(/authenticator app/);
    expect(keyPromptProblem(err('AbortError'), true)).toMatchObject({ cancelled: true, message: expect.stringMatching(/not added/) });
    expect(keyPromptProblem(err('Error', 'ERROR_CEREMONY_ABORTED'), true).cancelled).toBe(true);
  });
  it('explains the other failures in plain words', () => {
    expect(keyPromptProblem(err('InvalidStateError'), true).message).toMatch(/already registered/);
    expect(keyPromptProblem(err('SecurityError'), false).message).toMatch(/own web address/);
    expect(keyPromptProblem(err('NotSupportedError'), false).message).toMatch(/does not support/);
    expect(keyPromptProblem('weird', false)).toEqual({ cancelled: false, message: 'The security key did not answer.' });
  });
});

describe('browserSupportsKeys', () => {
  it('needs a secure page and the WebAuthn API', () => {
    const PublicKeyCredential = function () {};
    expect(browserSupportsKeys({ isSecureContext: true, PublicKeyCredential })).toBe(true);
    expect(browserSupportsKeys({ isSecureContext: false, PublicKeyCredential })).toBe(false);
    expect(browserSupportsKeys({ isSecureContext: true })).toBe(false);
    expect(browserSupportsKeys(undefined)).toBe(false);
  });
});

describe('recoveryCodesText', () => {
  it('lists every code with where and for whom they are', () => {
    const text = recoveryCodesText(['ABCDE-FGHJK', 'MNPQR-STUVW'], 'https://www.voxshift.io', 'alex@contoso.test', new Date('2026-12-21T10:00:00Z'));
    expect(text).toContain('alex@contoso.test');
    expect(text).toContain('https://www.voxshift.io');
    expect(text).toContain('2026-12-21');
    expect(text.split('\n').filter((l) => /^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(l))).toEqual(['ABCDE-FGHJK', 'MNPQR-STUVW']);
  });
});
