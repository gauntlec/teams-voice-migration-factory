import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { platformDb } from '@tvmf/db';
import type { AccountSecurity, SecurityKeyInfo } from '@tvmf/shared';
import { APP_CONFIG, type AppConfig } from '../common/config';
import { AuditService } from '../common/audit.service';
import type { AuthedUser } from '../common/request';
import { InjectDb, type Db } from '../db/db.module';
import { AuthService } from './auth.service';
import { keyUsableFrom, originOf, registrationAddress, type KeyAddress } from './key-address';
import { recoveryCodeStatus, replaceRecoveryCodes } from './recovery-codes';

interface Meta {
  userAgent?: string;
  ip?: string;
}

/** How long the browser has to answer: the key prompt itself times out after two minutes. */
const REGISTER_SECONDS = 5 * 60;
const SIGN_IN_SECONDS = 3 * 60;
const KEY_PROMPT_MS = 120_000;
/** Plenty for anyone; stops an account filling up with keys. */
export const MAX_KEYS_PER_USER = 10;

type KeyRow = {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: Buffer;
  sign_count: string;
  transports: string[];
  name: string;
  rp_id: string;
  origin: string;
  created_at: unknown;
  last_used_at: unknown;
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());

/**
 * Security keys and passkeys (WebAuthn / FIDO2) as a second factor for local sign-in, next to the authenticator app, and the
 * Account > Security actions around them (docs/SECURITY.md, "Security keys and recovery codes").
 *
 * - Adding or removing a key, or making new recovery codes, needs a full local session plus the password or a current code again.
 * - Signing in with a key replaces only the authenticator code: the password step is unchanged, and a key that is not accepted counts
 *   toward the same lock-out as a wrong password or code.
 * - Every WebAuthn challenge is a database row: single use (deleted when answered), short-lived, bound to one person and one purpose.
 *   A sign-in challenge is only made after the password was right, so it is the pending sign-in.
 * - Which address a key works at is decided in key-address.ts.
 */
@Injectable()
export class SecurityKeysService {
  constructor(
    @InjectDb() private readonly db: Db,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly audit: AuditService,
    private readonly auth: AuthService,
  ) {}

  /** The installation's web address now (Administration > Web address, else WEB_ORIGIN; kept current by PlatformSettingsService). */
  private webAddress(): string {
    return this.cfg.WEB_ORIGIN.replace(/\/+$/, '');
  }

  private keys(userId: string) {
    return platformDb(this.db)
      .selectFrom('security_keys')
      .selectAll()
      .where('user_id', '=', userId)
      .orderBy('created_at')
      .execute() as unknown as Promise<KeyRow[]>;
  }

  private info(k: KeyRow, browserOrigin: string | null): SecurityKeyInfo {
    return {
      id: k.id,
      name: k.name,
      createdAt: iso(k.created_at)!,
      lastUsedAt: iso(k.last_used_at),
      registeredAt: k.origin,
      usableHere: !!browserOrigin && keyUsableFrom({ rpId: k.rp_id, origin: k.origin }, browserOrigin, this.webAddress()),
    };
  }

  /** Only a full local session manages keys and codes. A single sign-on session has its provider's second factor instead. */
  private requireLocalSession(user: AuthedUser) {
    if (user.idp) {
      throw new ForbiddenException('You signed in through single sign-on, so your provider asks for the second step. Security keys and recovery codes here are for signing in with a password.');
    }
    if (user.enrolOnly || user.pwresetOnly || !user.totpEnrolled) {
      throw new ForbiddenException('Finish signing in first.');
    }
  }

  /** Account > Security. `browserOrigin` is the address the page is open at (only used to say which keys work there). */
  async overview(user: AuthedUser, browserOrigin: string | null, ssoProviderName: string | null): Promise<AccountSecurity> {
    const here = originOf(browserOrigin);
    const address = registrationAddress(this.webAddress(), this.cfg.WEBAUTHN_RP_ID);
    if (user.idp) {
      return {
        signInMethod: 'sso',
        ssoProviderName,
        totpEnrolled: user.totpEnrolled,
        keys: [],
        recoveryCodes: { remaining: 0, generatedAt: null },
        canAddKeyHere: false,
        addKeyProblem: null,
        keyAddress: this.webAddress(),
      };
    }
    let addKeyProblem: string | null = null;
    if (!address.ok) addKeyProblem = address.reason;
    else if (here && here !== address.origin) {
      addKeyProblem = `Add security keys at ${address.origin}. A key belongs to the address it is added at, and this page is open at ${here}.`;
    }
    return {
      signInMethod: 'local',
      ssoProviderName: null,
      totpEnrolled: user.totpEnrolled,
      keys: (await this.keys(user.id)).map((k) => this.info(k, here)),
      recoveryCodes: await recoveryCodeStatus(this.db, user.id),
      canAddKeyHere: !addKeyProblem,
      addKeyProblem,
      keyAddress: address.ok ? address.origin : this.webAddress(),
    };
  }

  /* ------------------------------------------------ adding a key ------------------------------------------------ */

  async startRegistration(
    user: AuthedUser,
    proof: { password?: string; totp?: string },
    browserOrigin: string | null,
    meta: Meta,
  ): Promise<{ pendingId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
    this.requireLocalSession(user);
    const address = registrationAddress(this.webAddress(), this.cfg.WEBAUTHN_RP_ID);
    if (!address.ok) throw new BadRequestException(address.reason);
    const here = originOf(browserOrigin) ?? address.origin;
    if (here !== address.origin) {
      throw new BadRequestException(`Add security keys at ${address.origin}. A key belongs to the address it is added at, and this page is open at ${here}.`);
    }
    await this.auth.verifyStepUp(user.id, user.email, proof, meta);

    const existing = await this.keys(user.id);
    if (existing.length >= MAX_KEYS_PER_USER) {
      throw new BadRequestException(`You already have ${MAX_KEYS_PER_USER} security keys. Remove one you no longer use first.`);
    }
    const options = await generateRegistrationOptions({
      rpName: 'Voxshift',
      rpID: address.rpId,
      userName: user.email,
      userDisplayName: user.displayName || user.email,
      userID: new TextEncoder().encode(user.id),
      attestationType: 'none',
      // The same key twice would only confuse the list; the browser says "already registered" instead.
      excludeCredentials: existing.filter((k) => k.rp_id === address.rpId).map((k) => ({ id: k.credential_id, transports: k.transports as AuthenticatorTransport[] })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
      timeout: KEY_PROMPT_MS,
    });
    const pendingId = await this.saveChallenge(user.id, 'register', options.challenge, address, REGISTER_SECONDS);
    return { pendingId, options };
  }

  async finishRegistration(user: AuthedUser, pendingId: string, name: string, response: RegistrationResponseJSON, meta: Meta): Promise<SecurityKeyInfo> {
    this.requireLocalSession(user);
    const pending = await this.takeChallenge(pendingId, 'register');
    if (!pending || pending.user_id !== user.id) {
      throw new BadRequestException('This request to add a key has run out or was already used. Start again.');
    }
    let verified: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verified = await verifyRegistrationResponse({
        response,
        expectedChallenge: pending.challenge,
        expectedOrigin: pending.origin,
        expectedRPID: pending.rp_id,
        requireUserVerification: false,
      });
    } catch (err) {
      await this.audit.platform('auth.security_key.register_failed', { actor: { id: user.id, email: user.email, ip: meta.ip }, detail: { error: (err as Error).message.slice(0, 200) } });
      throw new BadRequestException('The key\'s answer could not be checked, so it was not added. Try again.');
    }
    if (!verified.verified) throw new BadRequestException('The key\'s answer could not be checked, so it was not added. Try again.');
    const { credential, credentialBackedUp } = verified.registrationInfo;

    let row: { id: string };
    try {
      row = await platformDb(this.db)
        .insertInto('security_keys')
        .values({
          user_id: user.id,
          credential_id: credential.id,
          public_key: Buffer.from(credential.publicKey),
          sign_count: credential.counter,
          transports: (credential.transports ?? []).map(String),
          name: name.trim(),
          rp_id: pending.rp_id,
          origin: pending.origin,
          backed_up: credentialBackedUp,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new ConflictException('That key is already registered.');
      throw err;
    }
    await this.audit.platform('auth.security_key.registered', {
      actor: { id: user.id, email: user.email, ip: meta.ip },
      targetType: 'security_key',
      targetId: row.id,
      detail: { name: name.trim(), address: pending.origin },
    });
    const saved = (await this.keys(user.id)).find((k) => k.id === row.id)!;
    return this.info(saved, pending.origin);
  }

  async remove(user: AuthedUser, keyId: string, proof: { password?: string; totp?: string }, meta: Meta): Promise<{ ok: true }> {
    this.requireLocalSession(user);
    await this.auth.verifyStepUp(user.id, user.email, proof, meta);
    const gone = await platformDb(this.db)
      .deleteFrom('security_keys')
      .where('id', '=', keyId)
      .where('user_id', '=', user.id)
      .returning(['id', 'name'])
      .executeTakeFirst();
    if (!gone) throw new NotFoundException('That key is not on your account.');
    await this.audit.platform('auth.security_key.removed', {
      actor: { id: user.id, email: user.email, ip: meta.ip },
      targetType: 'security_key',
      targetId: gone.id,
      detail: { name: gone.name },
    });
    return { ok: true };
  }

  /* ------------------------------------------------ recovery codes ------------------------------------------------ */

  async regenerateRecoveryCodes(user: AuthedUser, proof: { password?: string; totp?: string }, meta: Meta): Promise<{ codes: string[] }> {
    this.requireLocalSession(user);
    await this.auth.verifyStepUp(user.id, user.email, proof, meta);
    const { codes, replaced } = await replaceRecoveryCodes(this.db, user.id);
    await this.audit.platform('auth.recovery_codes.generated', {
      actor: { id: user.id, email: user.email, ip: meta.ip },
      targetType: 'user',
      targetId: user.id,
      detail: { count: codes.length, replaced },
    });
    return { codes };
  }

  /* ------------------------------------------------ signing in with a key ------------------------------------------------ */

  /**
   * Step 1: the email and password as on the normal form. Ends early exactly like a password sign-in (new password or first MFA
   * set-up needed); otherwise makes the pending sign-in and the options for the browser's key prompt.
   */
  async startSignIn(email: string, password: string, browserOrigin: string | null, meta: Meta) {
    const step = await this.auth.passwordStep(email, password, meta);
    if (step.kind !== 'second') return step.result;
    const { user } = step;

    const all = await this.keys(user.id);
    if (!all.length) {
      throw new BadRequestException({ code: 'no_security_keys', message: 'There is no security key on this account. Use the code from your authenticator app.' });
    }
    const here = originOf(browserOrigin) ?? this.webAddress();
    const usable = all.filter((k) => keyUsableFrom({ rpId: k.rp_id, origin: k.origin }, here, this.webAddress()));
    if (!usable.length) {
      throw new BadRequestException({
        code: 'no_keys_here',
        message: `Your security keys work at ${all[0]!.origin}, not at this address. Here, use the code from your authenticator app or a recovery code.`,
      });
    }
    // One prompt asks for one relying-party id. Keys made before and after a WEBAUTHN_RP_ID change can differ: ask for the group of the
    // key used most recently (the others still work from their own address).
    const latest = [...usable].sort((a, b) => stamp(b) - stamp(a))[0]!;
    const allow = usable.filter((k) => k.rp_id === latest.rp_id);
    const options = await generateAuthenticationOptions({
      rpID: latest.rp_id,
      allowCredentials: allow.map((k) => ({ id: k.credential_id, transports: k.transports as AuthenticatorTransport[] })),
      userVerification: 'preferred',
      timeout: KEY_PROMPT_MS,
    });
    const pendingId = await this.saveChallenge(user.id, 'sign_in', options.challenge, { rpId: latest.rp_id, origin: here }, SIGN_IN_SECONDS);
    return { pendingId, options } as { pendingId: string; options: PublicKeyCredentialRequestOptionsJSON };
  }

  /** Step 2: the key's answer. A full session on success; a wrong, unknown or cloned key counts toward the lock-out. */
  async finishSignIn(pendingId: string, response: AuthenticationResponseJSON, meta: Meta) {
    const pending = await this.takeChallenge(pendingId, 'sign_in');
    if (!pending) {
      throw new UnauthorizedException({ code: 'key_sign_in_expired', message: 'That sign-in has run out. Sign in again.' });
    }
    const user = await platformDb(this.db)
      .selectFrom('users')
      .select(['id', 'email', 'role', 'status', 'failed_logins', 'locked_until', 'break_glass', 'totp_enrolled', 'must_change_password'])
      .where('id', '=', pending.user_id)
      .executeTakeFirst();
    if (!user || user.status !== 'active' || !user.totp_enrolled || user.must_change_password) {
      throw new UnauthorizedException('Invalid credentials');
    }
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      throw new UnauthorizedException({ code: 'locked', message: 'Your account is temporarily locked after too many wrong attempts. Try again in a few minutes.' });
    }
    await this.auth.requireLocalPasswordsAllowed(user, meta);

    const fail = async (reason: string, keyId?: string): Promise<never> => {
      await this.auth.recordFailedAttempt(user.id, user.failed_logins);
      await this.audit.platform('auth.login.failed', {
        actor: { id: user.id, email: user.email, ip: meta.ip },
        detail: { reason, method: 'security_key', ...(keyId ? { keyId } : {}) },
      });
      throw new UnauthorizedException({ code: 'key_not_accepted', message: 'That security key was not accepted. Try again, or use the code from your authenticator app.' });
    };

    const key = (await this.keys(user.id)).find((k) => k.credential_id === response.id && k.rp_id === pending.rp_id);
    if (!key) return fail('unknown-key');
    if (!keyUsableFrom({ rpId: key.rp_id, origin: key.origin }, pending.origin, this.webAddress())) return fail('key-wrong-address', key.id);

    const stored = Number(key.sign_count);
    let result: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      result = await verifyAuthenticationResponse({
        response,
        expectedChallenge: pending.challenge,
        expectedOrigin: pending.origin,
        expectedRPID: pending.rp_id,
        credential: { id: key.credential_id, publicKey: new Uint8Array(key.public_key), counter: stored, transports: key.transports as AuthenticatorTransport[] },
        requireUserVerification: false,
      });
    } catch (err) {
      // The library refuses a signature counter that did not go up (the sign of a copied key) with its own message.
      return fail(/counter/i.test((err as Error).message) ? 'key-counter-went-back' : 'bad-key', key.id);
    }
    if (!result.verified) return fail('bad-key', key.id);

    // Save the new counter only if nobody else used the key meanwhile: two answers with the same counter cannot both get in.
    const next = result.authenticationInfo.newCounter;
    const saved = await platformDb(this.db)
      .updateTable('security_keys')
      .set({ sign_count: next, last_used_at: new Date().toISOString() })
      .where('id', '=', key.id)
      .where('sign_count', '=', key.sign_count)
      .executeTakeFirst();
    if (Number(saved.numUpdatedRows ?? 0) !== 1 && (next > 0 || stored > 0)) return fail('key-counter-went-back', key.id);

    await this.auth.clearFailedAttempts(user.id, user.failed_logins);
    await this.audit.platform('auth.security_key.used', {
      actor: { id: user.id, email: user.email, ip: meta.ip },
      targetType: 'security_key',
      targetId: key.id,
      detail: { name: key.name },
    });
    return this.auth.issueLogin(user.id, user.role, user.email, meta, 'security_key');
  }

  /* ------------------------------------------------ challenges ------------------------------------------------ */

  private async saveChallenge(userId: string, purpose: 'register' | 'sign_in', challenge: string, at: KeyAddress, seconds: number): Promise<string> {
    // Tidy as we go: answered challenges are deleted when used, unanswered ones once they are well past their time.
    await platformDb(this.db).deleteFrom('webauthn_challenges').where('expires_at', '<', new Date(Date.now() - 3600_000).toISOString()).execute();
    const row = await platformDb(this.db)
      .insertInto('webauthn_challenges')
      .values({ user_id: userId, purpose, challenge, rp_id: at.rpId, origin: at.origin, expires_at: new Date(Date.now() + seconds * 1000).toISOString() })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  /** Takes a challenge for good: whatever happens next it cannot be answered twice. Null if unknown, used or out of time. */
  private async takeChallenge(id: string, purpose: 'register' | 'sign_in') {
    const row = await platformDb(this.db)
      .deleteFrom('webauthn_challenges')
      .where('id', '=', id)
      .where('purpose', '=', purpose)
      .returningAll()
      .executeTakeFirst();
    if (!row || new Date(row.expires_at).getTime() <= Date.now()) return null;
    return row;
  }
}

const stamp = (k: KeyRow) => new Date((k.last_used_at ?? k.created_at) as string).getTime();
