/**
 * Small, testable pieces of the security key and recovery code screens (Login, Account > Security). docs/SECURITY.md, "Security keys
 * and recovery codes".
 */

/** What the server's "second step needed" answer says about the person's options (POST /auth/login without a code). */
export interface SecondStep {
  /** The account has at least one security key: offer "Use a security key". */
  securityKeys: boolean;
}

/** Reads the 401 body of a sign-in that needs its second step, or null if the body is something else. */
export function readSecondStep(body: unknown): SecondStep | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as { code?: unknown; message?: unknown; securityKeys?: unknown };
  if (b.code === 'mfa_required' || (typeof b.message === 'string' && /MFA code required/i.test(b.message))) {
    return { securityKeys: b.securityKeys === true };
  }
  return null;
}

/** The server's `code` on an error body, if any. */
export function errorCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const c = (body as { code?: unknown }).code;
  return typeof c === 'string' ? c : null;
}

/**
 * Plain words for what went wrong in the browser's own key prompt. A cancelled or timed-out prompt is not an error worth alarming
 * anyone about: the page simply offers the code again.
 */
export function keyPromptProblem(err: unknown, adding: boolean): { cancelled: boolean; message: string } {
  const name = err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
  const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
  if (name === 'NotAllowedError' || name === 'AbortError' || code === 'ERROR_CEREMONY_ABORTED') {
    return {
      cancelled: true,
      message: adding ? 'The key was not added: the prompt was closed or timed out.' : 'The key was not used: the prompt was closed or timed out. Enter the code from your authenticator app instead, or try the key again.',
    };
  }
  if (name === 'InvalidStateError' || code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') {
    return { cancelled: false, message: 'That key is already registered on your account.' };
  }
  if (name === 'SecurityError' || code === 'ERROR_INVALID_DOMAIN' || code === 'ERROR_INVALID_RP_ID') {
    return { cancelled: false, message: 'Your browser will not use a security key at this address. Open Voxshift at its own web address and try again.' };
  }
  if (name === 'NotSupportedError') {
    return { cancelled: false, message: 'This browser or key does not support what is needed. Try another browser or key.' };
  }
  return { cancelled: false, message: err instanceof Error && err.message ? err.message : 'The security key did not answer.' };
}

/** Whether this browser can use security keys at all on this page (a secure page and the WebAuthn API). */
export function browserSupportsKeys(w: { isSecureContext?: boolean; PublicKeyCredential?: unknown } | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  return !!w && !!w.isSecureContext && typeof w.PublicKeyCredential === 'function';
}

/** The text file a person saves their recovery codes in. */
export function recoveryCodesText(codes: string[], address: string, email: string, when: Date = new Date()): string {
  return [
    'Voxshift recovery codes',
    `Account: ${email}`,
    `Address: ${address}`,
    `Made: ${when.toISOString().slice(0, 10)}`,
    '',
    'Each code works once, instead of the code from your authenticator app or a security key.',
    'Keep them somewhere safe. Making new codes stops these from working.',
    '',
    ...codes,
    '',
  ].join('\n');
}
