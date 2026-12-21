// Security keys (WebAuthn / FIDO2) and recovery codes as second factors for local sign-in (docs/SECURITY.md, "Security keys and
// recovery codes"). A software key (soft-key.ts) stands in for a hardware one; the server's real WebAuthn library checks its answers.
import { describe, expect, it } from 'vitest';
import { platformDb } from '@tvmf/db';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import type { AppConfig } from '../../../../apps/api/src/common/config';
import type { AuthedUser } from '../../../../apps/api/src/common/request';
import { SecurityKeysService } from '../../../../apps/api/src/auth/security-keys.service';
import { UsersService } from '../../../../apps/api/src/users/users.service';
import { PASSWORD, TEST_CONFIG, makeAuth, seedLocalUser } from '../sso/helpers';
import { useDb, useGlobalSsoLock } from '../helpers';
import { SoftKey } from './soft-key';

const handle = useDb();
// Another file may switch local passwords off for a while (sso_providers); hold the same lock as the other sign-in tests.
useGlobalSsoLock(handle);
const db = platformDb(handle.db);
const META = { ip: '203.0.113.7', userAgent: 'vitest' };
const ORIGIN = 'https://voxshift.test'; // TEST_CONFIG.WEB_ORIGIN

function services(over: Partial<AppConfig> = {}) {
  const cfg = { ...TEST_CONFIG, WEBAUTHN_RP_ID: '', ...over } as AppConfig;
  const base = makeAuth(handle, cfg);
  return { ...base, cfg, keys: new SecurityKeysService(handle.db, cfg, base.audit, base.auth) };
}
const { auth, keys, audit } = services();

const asUser = (u: { id: string; email: string }, over: Partial<AuthedUser> = {}): AuthedUser => ({
  id: u.id,
  email: u.email,
  displayName: u.email,
  role: 'ENGINEER',
  totpEnrolled: true,
  enrolOnly: false,
  pwresetOnly: false,
  ...over,
});

const reg = (r: unknown) => r as RegistrationResponseJSON;
const ans = (r: unknown) => r as AuthenticationResponseJSON;

async function actions(email: string) {
  return (await db.selectFrom('platform_audit_log').select(['action', 'detail']).where('actor_email', '=', email).orderBy('at').execute()).map((r) => ({
    action: r.action,
    detail: (r.detail ?? {}) as Record<string, unknown>,
  }));
}
const failedLogins = async (id: string) => (await db.selectFrom('users').select(['failed_logins', 'locked_until']).where('id', '=', id).executeTakeFirstOrThrow());

/** A user with one software key registered at ORIGIN. */
async function userWithKey(opts: { counts?: boolean } = {}, svc = keys) {
  const u = await seedLocalUser(handle, 'ENGINEER');
  const key = new SoftKey({ counts: opts.counts ?? true });
  const { pendingId, options } = await svc.startRegistration(asUser(u), { totp: u.code() }, ORIGIN, META);
  const info = await svc.finishRegistration(asUser(u), pendingId, 'My key', reg(key.register(options, ORIGIN)), META);
  return { u, key, info };
}

async function signInWithKey(u: { email: string }, key: SoftKey, origin = ORIGIN, over: Parameters<SoftKey['answer']>[2] = {}, svc = keys) {
  const started = await svc.startSignIn(u.email, PASSWORD, origin, META);
  if (!('pendingId' in started)) throw new Error('expected a pending sign-in');
  return { started, finish: () => svc.finishSignIn(started.pendingId, ans(key.answer(started.options, origin, over)), META) };
}

describe('adding a security key', () => {
  it('needs the password or a current code, and a wrong one counts toward the lock-out', async () => {
    const u = await seedLocalUser(handle, 'ENGINEER');
    await expect(keys.startRegistration(asUser(u), { password: 'not the password' }, ORIGIN, META)).rejects.toMatchObject({ response: { code: 'step_up_incorrect' } });
    await expect(keys.startRegistration(asUser(u), { totp: '000000' }, ORIGIN, META)).rejects.toMatchObject({ response: { code: 'step_up_incorrect' } });
    expect((await failedLogins(u.id)).failed_logins).toBe(2);
    expect((await actions(u.email)).filter((a) => a.action === 'auth.step_up.failed')).toHaveLength(2);

    const { options } = await keys.startRegistration(asUser(u), { password: PASSWORD }, ORIGIN, META);
    expect(options.rp.id).toBe('voxshift.test');
    expect(options.attestation).toBe('none');
    expect((await failedLogins(u.id)).failed_logins).toBe(0); // a full proof clears the count, like a full sign-in
  });

  it('registers, names and lists a key, and audits it', async () => {
    const { u, info } = await userWithKey();
    expect(info).toMatchObject({ name: 'My key', registeredAt: ORIGIN, usableHere: true, lastUsedAt: null });
    const overview = await keys.overview(asUser(u), ORIGIN, null);
    expect(overview).toMatchObject({ signInMethod: 'local', canAddKeyHere: true, keyAddress: ORIGIN, recoveryCodes: { remaining: 0, generatedAt: null } });
    expect(overview.keys.map((k) => k.name)).toEqual(['My key']);
    const row = await db.selectFrom('security_keys').selectAll().where('user_id', '=', u.id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ rp_id: 'voxshift.test', origin: ORIGIN, transports: ['usb'] });
    expect(row.public_key.length).toBeGreaterThan(60);
    const reg = (await actions(u.email)).find((a) => a.action === 'auth.security_key.registered');
    expect(reg?.detail).toMatchObject({ name: 'My key', address: ORIGIN });
  });

  it('refuses an answer for another site or page address, and each request can be answered once', async () => {
    const u = await seedLocalUser(handle, 'ENGINEER');
    const key = new SoftKey();
    const a = await keys.startRegistration(asUser(u), { totp: u.code() }, ORIGIN, META);
    await expect(keys.finishRegistration(asUser(u), a.pendingId, 'K', reg(key.register(a.options, ORIGIN, { rpId: 'evil.test' })), META)).rejects.toThrow(/could not be checked/);
    // used up by the failed try
    await expect(keys.finishRegistration(asUser(u), a.pendingId, 'K', reg(key.register(a.options, ORIGIN)), META)).rejects.toThrow(/run out or was already used/);

    const b = await keys.startRegistration(asUser(u), { password: PASSWORD }, ORIGIN, META);
    await expect(keys.finishRegistration(asUser(u), b.pendingId, 'K', reg(key.register(b.options, 'https://evil.test')), META)).rejects.toThrow(/could not be checked/);

    // Another person cannot finish someone else's request.
    const other = await seedLocalUser(handle, 'ENGINEER');
    const c = await keys.startRegistration(asUser(u), { password: PASSWORD }, ORIGIN, META);
    await expect(keys.finishRegistration(asUser(other), c.pendingId, 'K', reg(key.register(c.options, ORIGIN)), META)).rejects.toThrow(/run out/);

    expect(await db.selectFrom('security_keys').select('id').where('user_id', '=', u.id).execute()).toHaveLength(0);
    expect((await actions(u.email)).filter((x) => x.action === 'auth.security_key.register_failed')).toHaveLength(2);
  });

  it('is refused at any address but the web address (the hub relay, an IP, plain http)', async () => {
    const u = await seedLocalUser(handle, 'ENGINEER');
    await expect(keys.startRegistration(asUser(u), { totp: u.code() }, 'https://contoso.hub.voxshift.io', META)).rejects.toThrow(/Add security keys at https:\/\/voxshift.test/);
    const overview = await keys.overview(asUser(u), 'https://contoso.hub.voxshift.io', null);
    expect(overview.canAddKeyHere).toBe(false);
    for (const web of ['http://voice.contoso.test', 'https://192.0.2.10']) {
      const s = services({ WEB_ORIGIN: web });
      await expect(s.keys.startRegistration(asUser(u), { totp: u.code() }, web, META)).rejects.toThrow(/https|IP address/);
    }
  });

  it('is only for a full local session, not single sign-on or a limited token', async () => {
    const u = await seedLocalUser(handle, 'ENGINEER');
    await expect(keys.startRegistration(asUser(u, { idp: 'some-provider' }), { totp: u.code() }, ORIGIN, META)).rejects.toThrow(/single sign-on/);
    await expect(keys.startRegistration(asUser(u, { enrolOnly: true }), { totp: u.code() }, ORIGIN, META)).rejects.toThrow(/Finish signing in/);
    await expect(keys.regenerateRecoveryCodes(asUser(u, { idp: 'p' }), { password: PASSWORD }, META)).rejects.toThrow(/single sign-on/);
    expect((await keys.overview(asUser(u, { idp: 'p' }), ORIGIN, 'Contoso Entra')).signInMethod).toBe('sso');
  });

  it('removes a key only with the password or a code, and audits it', async () => {
    const { u, info } = await userWithKey();
    await expect(keys.remove(asUser(u), info.id, { password: 'wrong' }, META)).rejects.toMatchObject({ response: { code: 'step_up_incorrect' } });
    const other = await seedLocalUser(handle, 'ENGINEER');
    await expect(keys.remove(asUser(other), info.id, { totp: other.code() }, META)).rejects.toThrow(/not on your account/);
    await keys.remove(asUser(u), info.id, { totp: u.code() }, META);
    expect(await db.selectFrom('security_keys').select('id').where('user_id', '=', u.id).execute()).toHaveLength(0);
    expect((await actions(u.email)).find((a) => a.action === 'auth.security_key.removed')?.detail).toMatchObject({ name: 'My key' });
  });
});

describe('signing in with a security key', () => {
  it('the password step says a key is there, then the key completes the sign-in', async () => {
    const { u, key, info } = await userWithKey();
    await expect(auth.login(u.email, PASSWORD, undefined, META)).rejects.toMatchObject({ response: { code: 'mfa_required', securityKeys: true } });
    const { started, finish } = await signInWithKey(u, key);
    expect(started.options.rpId).toBe('voxshift.test');
    expect(started.options.allowCredentials?.map((c) => c.id)).toEqual([key.id]);
    const session = await finish();
    expect(session.accessToken).toBeTruthy();
    expect(session.refreshCookieValue).toBeTruthy();

    const row = await db.selectFrom('security_keys').select(['sign_count', 'last_used_at']).where('id', '=', info.id).executeTakeFirstOrThrow();
    expect(Number(row.sign_count)).toBe(1);
    expect(row.last_used_at).not.toBeNull();
    const log = await actions(u.email);
    expect(log.find((a) => a.action === 'auth.security_key.used')?.detail).toMatchObject({ name: 'My key' });
    expect(log.filter((a) => a.action === 'auth.login.ok').at(-1)?.detail).toMatchObject({ method: 'security_key' });
  });

  it('says there is no key when there is none (the page shows only the code box)', async () => {
    const u = await seedLocalUser(handle, 'ENGINEER');
    await expect(auth.login(u.email, PASSWORD, undefined, META)).rejects.toMatchObject({ response: { code: 'mfa_required', securityKeys: false } });
    await expect(keys.startSignIn(u.email, PASSWORD, ORIGIN, META)).rejects.toMatchObject({ response: { code: 'no_security_keys' } });
  });

  it('a wrong password at the key step is a wrong password', async () => {
    const { u } = await userWithKey();
    await expect(keys.startSignIn(u.email, 'wrong', ORIGIN, META)).rejects.toThrow(/Invalid credentials/);
    expect((await failedLogins(u.id)).failed_logins).toBe(1);
  });

  it('refuses a signature counter that did not go up (a copied key)', async () => {
    const { u, key } = await userWithKey();
    await (await signInWithKey(u, key)).finish(); // counter 1 saved
    const replay = await signInWithKey(u, key, ORIGIN, { counter: 1 });
    await expect(replay.finish()).rejects.toMatchObject({ response: { code: 'key_not_accepted' } });
    const back = await signInWithKey(u, key, ORIGIN, { counter: 0 });
    await expect(back.finish()).rejects.toMatchObject({ response: { code: 'key_not_accepted' } });
    const reasons = (await actions(u.email)).filter((a) => a.action === 'auth.login.failed').map((a) => a.detail.reason);
    expect(reasons).toEqual(['key-counter-went-back', 'key-counter-went-back']);
    expect((await failedLogins(u.id)).failed_logins).toBe(2);
    // A key that does not count (most passkeys report 0 every time) is fine.
    const passkey = await userWithKey({ counts: false });
    await (await signInWithKey(passkey.u, passkey.key)).finish();
    await (await signInWithKey(passkey.u, passkey.key)).finish();
  });

  it('refuses an answer made for another site, another page address or another challenge', async () => {
    const { u, key } = await userWithKey();
    for (const over of [{ rpId: 'evil.test' }, { challenge: 'bm90LXRoZS1jaGFsbGVuZ2U' }]) {
      const t = await signInWithKey(u, key, ORIGIN, over);
      await expect(t.finish()).rejects.toMatchObject({ response: { code: 'key_not_accepted' } });
    }
    // Signed on a phishing page: the browser puts that page's address in what the key signs.
    const started = await keys.startSignIn(u.email, PASSWORD, ORIGIN, META);
    if (!('pendingId' in started)) throw new Error('expected a pending sign-in');
    await expect(keys.finishSignIn(started.pendingId, ans(key.answer(started.options, 'https://voxshift.test.evil.test')), META)).rejects.toMatchObject({
      response: { code: 'key_not_accepted' },
    });
    expect((await failedLogins(u.id)).failed_logins).toBe(3);
  });

  it('refuses a key that is not on this account', async () => {
    const { u } = await userWithKey();
    const stranger = new SoftKey();
    const started = await keys.startSignIn(u.email, PASSWORD, ORIGIN, META);
    if (!('pendingId' in started)) throw new Error('expected a pending sign-in');
    await expect(keys.finishSignIn(started.pendingId, ans(stranger.answer(started.options, ORIGIN)), META)).rejects.toMatchObject({ response: { code: 'key_not_accepted' } });
    expect((await actions(u.email)).filter((a) => a.action === 'auth.login.failed').at(-1)?.detail).toMatchObject({ reason: 'unknown-key' });
  });

  it('each pending sign-in can be answered once, and only in time', async () => {
    const { u, key } = await userWithKey();
    const t = await signInWithKey(u, key);
    await t.finish();
    await expect(keys.finishSignIn(t.started.pendingId, ans(key.answer(t.started.options, ORIGIN)), META)).rejects.toMatchObject({ response: { code: 'key_sign_in_expired' } });

    const late = await signInWithKey(u, key);
    await db.updateTable('webauthn_challenges').set({ expires_at: new Date(Date.now() - 1000).toISOString() }).where('id', '=', late.started.pendingId).execute();
    await expect(late.finish()).rejects.toMatchObject({ response: { code: 'key_sign_in_expired' } });
  });

  it('a cancelled or refused key falls back to the authenticator code', async () => {
    const { u, key } = await userWithKey();
    await keys.startSignIn(u.email, PASSWORD, ORIGIN, META); // the person cancels the browser's key prompt: nothing comes back
    const bad = await signInWithKey(u, key, ORIGIN, { rpId: 'evil.test' });
    await expect(bad.finish()).rejects.toMatchObject({ response: { code: 'key_not_accepted' } });
    const session = await auth.login(u.email, PASSWORD, u.code(), META);
    expect('accessToken' in session && session.enrolRequired === false).toBe(true);
    expect((await failedLogins(u.id)).failed_logins).toBe(0);
  });

  it('key failures count toward the same lock-out as passwords and codes', async () => {
    const { u, key } = await userWithKey();
    await db.updateTable('users').set({ failed_logins: 9 }).where('id', '=', u.id).execute();
    const bad = await signInWithKey(u, key, ORIGIN, { rpId: 'evil.test' });
    await expect(bad.finish()).rejects.toMatchObject({ response: { code: 'key_not_accepted' } });
    const after = await failedLogins(u.id);
    expect(after.failed_logins).toBe(10);
    expect(after.locked_until).not.toBeNull();
    // Locked: neither a key nor the right code gets in now.
    await expect(keys.startSignIn(u.email, PASSWORD, ORIGIN, META)).rejects.toThrow(/Invalid credentials/);
    await expect(auth.login(u.email, PASSWORD, u.code(), META)).rejects.toThrow(/Invalid credentials/);
  });

  it('keeps working at the address it was added at after the web address changes, and nowhere else', async () => {
    const { u, key } = await userWithKey();
    const moved = services({ WEB_ORIGIN: 'https://teams.fabrikam.test' });
    const t = await signInWithKey(u, key, ORIGIN, {}, moved.keys);
    expect((await t.finish()).accessToken).toBeTruthy();
    await expect(moved.keys.startSignIn(u.email, PASSWORD, 'https://teams.fabrikam.test', META)).rejects.toMatchObject({ response: { code: 'no_keys_here' } });
    await expect(keys.startSignIn(u.email, PASSWORD, 'https://contoso.hub.voxshift.io', META)).rejects.toMatchObject({ response: { code: 'no_keys_here' } });
    const overview = await moved.keys.overview(asUser(u), 'https://teams.fabrikam.test', null);
    expect(overview.keys[0]).toMatchObject({ registeredAt: ORIGIN, usableHere: false });
  });

  it('with WEBAUTHN_RP_ID set to the parent name, a key also works at a new web address under it', async () => {
    const parent = services({ WEB_ORIGIN: 'https://www.contoso.test', WEBAUTHN_RP_ID: 'contoso.test' });
    const u = await seedLocalUser(handle, 'ENGINEER');
    const key = new SoftKey();
    const r = await parent.keys.startRegistration(asUser(u), { totp: u.code() }, 'https://www.contoso.test', META);
    expect(r.options.rp.id).toBe('contoso.test');
    await parent.keys.finishRegistration(asUser(u), r.pendingId, 'K', reg(key.register(r.options, 'https://www.contoso.test')), META);
    const moved = services({ WEB_ORIGIN: 'https://voice.contoso.test', WEBAUTHN_RP_ID: 'contoso.test' });
    const t = await signInWithKey(u, key, 'https://voice.contoso.test', {}, moved.keys);
    expect(t.started.options.rpId).toBe('contoso.test');
    expect((await t.finish()).accessToken).toBeTruthy();
  });
});

describe('recovery codes', () => {
  it('makes ten single-use codes, stores only hashes, and lets each sign in once', async () => {
    const u = await seedLocalUser(handle, 'ENGINEER');
    await expect(keys.regenerateRecoveryCodes(asUser(u), { password: 'wrong' }, META)).rejects.toMatchObject({ response: { code: 'step_up_incorrect' } });
    const { codes } = await keys.regenerateRecoveryCodes(asUser(u), { password: PASSWORD }, META);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
    const rows = await db.selectFrom('recovery_codes').select('code_hash').where('user_id', '=', u.id).execute();
    expect(rows).toHaveLength(10);
    for (const r of rows) {
      expect(r.code_hash.startsWith('$argon2id$')).toBe(true);
      for (const c of codes) expect(r.code_hash).not.toContain(c.replace('-', ''));
    }

    // Typed in lower case with a space: still the same code.
    const typed = codes[3]!.toLowerCase().replace('-', ' ');
    const session = await auth.login(u.email, PASSWORD, undefined, META, typed);
    expect('accessToken' in session && session.enrolRequired === false).toBe(true);
    await expect(auth.login(u.email, PASSWORD, undefined, META, codes[3]!)).rejects.toMatchObject({ response: { code: 'recovery_code_incorrect' } });
    await expect(auth.login(u.email, PASSWORD, undefined, META, 'AAAAA-BBBBB')).rejects.toMatchObject({ response: { code: 'recovery_code_incorrect' } });
    expect((await failedLogins(u.id)).failed_logins).toBe(2);
    expect((await keys.overview(asUser(u), ORIGIN, null)).recoveryCodes.remaining).toBe(9);

    const log = await actions(u.email);
    expect(log.find((a) => a.action === 'auth.recovery_codes.generated')?.detail).toMatchObject({ count: 10, replaced: 0 });
    expect(log.find((a) => a.action === 'auth.recovery_code.used')?.detail).toMatchObject({ remaining: 9 });
    expect(log.filter((a) => a.action === 'auth.login.ok').at(-1)?.detail).toMatchObject({ method: 'recovery_code' });
    expect(log.filter((a) => a.action === 'auth.login.failed').map((a) => a.detail.reason)).toEqual(['bad-recovery-code', 'bad-recovery-code']);
  });

  it('a new set replaces the old one, used codes and all', async () => {
    const u = await seedLocalUser(handle, 'ENGINEER');
    const first = await keys.regenerateRecoveryCodes(asUser(u), { totp: u.code() }, META);
    const second = await keys.regenerateRecoveryCodes(asUser(u), { password: PASSWORD }, META);
    await expect(auth.login(u.email, PASSWORD, undefined, META, first.codes[0]!)).rejects.toMatchObject({ response: { code: 'recovery_code_incorrect' } });
    await auth.login(u.email, PASSWORD, undefined, META, second.codes[0]!);
    expect((await actions(u.email)).filter((a) => a.action === 'auth.recovery_codes.generated').at(-1)?.detail).toMatchObject({ replaced: 10 });
  });

  it('a recovery code cannot be used without the password, and two sign-ins cannot both spend one code', async () => {
    const u = await seedLocalUser(handle, 'ENGINEER');
    const { codes } = await keys.regenerateRecoveryCodes(asUser(u), { password: PASSWORD }, META);
    await expect(auth.login(u.email, 'wrong', undefined, META, codes[0]!)).rejects.toThrow(/Invalid credentials/);
    const both = await Promise.allSettled([auth.login(u.email, PASSWORD, undefined, META, codes[1]!), auth.login(u.email, PASSWORD, undefined, META, codes[1]!)]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});

describe("an administrator's two-factor reset", () => {
  it('clears the authenticator, every key and every recovery code, and says how many', async () => {
    const { u, key } = await userWithKey();
    await keys.regenerateRecoveryCodes(asUser(u), { password: PASSWORD }, META);
    const pending = await keys.startSignIn(u.email, PASSWORD, ORIGIN, META);
    const admin = await seedLocalUser(handle, 'SUPER_ADMIN');
    const users = new UsersService(handle.db, audit, {} as never, TEST_CONFIG);
    await users.resetMfa(u.id, { id: admin.id, email: admin.email });

    expect(await db.selectFrom('security_keys').select('id').where('user_id', '=', u.id).execute()).toHaveLength(0);
    expect(await db.selectFrom('recovery_codes').select('id').where('user_id', '=', u.id).execute()).toHaveLength(0);
    expect(await db.selectFrom('totp_secrets').select('user_id').where('user_id', '=', u.id).execute()).toHaveLength(0);
    // A key sign-in started before the reset cannot be finished after it.
    if ('pendingId' in pending) {
      await expect(keys.finishSignIn(pending.pendingId, ans(key.answer(pending.options, ORIGIN)), META)).rejects.toMatchObject({ response: { code: 'key_sign_in_expired' } });
    }
    // Next sign-in: set up an authenticator again; a key alone is not enough.
    expect(await auth.login(u.email, PASSWORD, undefined, META)).toMatchObject({ enrolRequired: true });
    const resetRow = (await actions(admin.email)).find((a) => a.action === 'user.mfa_reset');
    expect(resetRow?.detail).toMatchObject({ securityKeysRemoved: 1, recoveryCodesRemoved: 10 });
  });
});
