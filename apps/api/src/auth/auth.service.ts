import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import { disabledFeatures, hasUsablePassword, localPasswordsAllowed, platformDb } from '@tvmf/db';
import { ceilingForIdentity, roleRank, type Branding, type Me, type PlatformFeature, type Role } from '@tvmf/shared';
import { AuditService } from '../common/audit.service';
import { decryptSecret, encryptSecret } from '../common/crypto';
import { resolveMspId } from '../common/msp-resolution.util';
import { InjectDb, type Db } from '../db/db.module';
import { TokenService, type FederatedSession } from './token.service';
import { TotpService } from './totp.service';
import { ARGON } from './argon';
import { spendRecoveryCode } from './recovery-codes';

const MAX_FAILED = 10;
const LOCK_MINUTES = 15;

interface Meta {
  userAgent?: string;
  ip?: string;
}

/** How the second step of a local sign-in was done, for the audit log. */
export type SecondFactor = 'totp' | 'security_key' | 'recovery_code';

/** The password step of a local sign-in, as every second step needs it (see AuthService.firstStep). */
export type FirstStep =
  | { kind: 'pwreset'; result: { passwordResetRequired: true; accessToken: string } }
  | { kind: 'enrol'; result: { enrolRequired: true; accessToken: string } }
  | { kind: 'second'; user: { id: string; email: string; role: string; failed_logins: number } };

@Injectable()
export class AuthService {
  constructor(
    @InjectDb() private readonly db: Db,
    private readonly tokens: TokenService,
    private readonly totp: TotpService,
    private readonly audit: AuditService,
  ) {}

  async login(email: string, password: string, totpCode: string | undefined, meta: Meta, recoveryCode?: string) {
    const step = await this.firstStep(email, password, meta);
    // Fresh literals, so the inferred result type stays the one callers (and tests) narrow with `'accessToken' in r && r.enrolRequired`.
    if (step.kind === 'pwreset') return { passwordResetRequired: true as const, accessToken: step.result.accessToken };
    if (step.kind === 'enrol') return { enrolRequired: true as const, accessToken: step.result.accessToken };
    const { user } = step;

    if (!totpCode && recoveryCode) return this.signInWithRecoveryCode(user, recoveryCode, meta);

    if (!totpCode) {
      // The password was right, so saying what else would do here leaks nothing; the page offers a key only when there is one.
      const keys = await platformDb(this.db).selectFrom('security_keys').select('id').where('user_id', '=', user.id).limit(1).execute();
      throw new UnauthorizedException({ message: 'MFA code required', code: 'mfa_required', securityKeys: keys.length > 0 });
    }
    const secretRow = await platformDb(this.db)
      .selectFrom('totp_secrets')
      .select('secret_enc')
      .where('user_id', '=', user.id)
      .executeTakeFirst();
    if (!secretRow || !this.totp.verify(totpCode, decryptSecret(secretRow.secret_enc))) {
      // Counts toward the same lockout as a bad password - otherwise a
      // stolen/reused password gives an attacker unlimited TOTP guesses.
      await this.recordFailedAttempt(user.id, user.failed_logins);
      // Password already verified, so a distinct message here leaks nothing and
      // lets the UI keep showing the code field.
      await this.audit.platform('auth.login.failed', {
        actor: { id: user.id, email, ip: meta.ip },
        detail: { reason: 'bad-totp' },
      });
      throw new UnauthorizedException('MFA code incorrect or expired');
    }

    await this.clearFailedAttempts(user.id, user.failed_logins);
    return this.issueLogin(user.id, user.role, user.email, meta, 'totp');
  }

  /**
   * A recovery code instead of the authenticator code: single use, and a wrong one counts toward the same lock-out as a wrong
   * password or code (docs/SECURITY.md, "Security keys and recovery codes").
   */
  private async signInWithRecoveryCode(user: { id: string; email: string; role: string; failed_logins: number }, code: string, meta: Meta) {
    const spent = await spendRecoveryCode(this.db, user.id, code);
    if (!spent.ok) {
      await this.recordFailedAttempt(user.id, user.failed_logins);
      await this.audit.platform('auth.login.failed', { actor: { id: user.id, email: user.email, ip: meta.ip }, detail: { reason: 'bad-recovery-code' } });
      throw new UnauthorizedException({ message: 'That recovery code is not right, or it has already been used.', code: 'recovery_code_incorrect' });
    }
    await this.clearFailedAttempts(user.id, user.failed_logins);
    await this.audit.platform('auth.recovery_code.used', {
      actor: { id: user.id, email: user.email, ip: meta.ip },
      targetType: 'user',
      targetId: user.id,
      detail: { remaining: spent.remaining },
    });
    return this.issueLogin(user.id, user.role, user.email, meta, 'recovery_code');
  }

  /**
   * The first step of every local sign-in: the account, the password, the lock-out and the "local passwords off" rule. Ends the
   * sign-in early (a new password or first MFA set-up is needed) or hands back the user for a second step: an authenticator code,
   * a security key or a recovery code. A wrong password counts toward the lock-out; a right one does not reset it.
   */
  async firstStep(email: string, password: string, meta: Meta): Promise<FirstStep> {
    const user = await platformDb(this.db)
      .selectFrom('users')
      .selectAll()
      .where('email', '=', email)
      .executeTakeFirst();

    // Uniform failure to avoid user enumeration.
    const fail = async (reason: string) => {
      await this.audit.platform('auth.login.failed', {
        actor: { email, ip: meta.ip },
        detail: { reason },
      });
      throw new UnauthorizedException('Invalid credentials');
    };

    if (!user) {
      await argon2.hash(password, ARGON).catch(() => undefined); // timing padding
      return fail('unknown-user');
    }
    if (user.status !== 'active') return fail('disabled');
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      return fail('locked');
    }
    // An account that exists only through a single sign-on provider has no password to try.
    if (!hasUsablePassword(user.password_hash)) {
      await argon2.hash(password, ARGON).catch(() => undefined); // timing padding
      return fail('federated-account');
    }

    const ok = await argon2.verify(user.password_hash, password).catch(() => false);
    if (!ok) {
      await this.recordFailedAttempt(user.id, user.failed_logins);
      return fail('bad-password');
    }

    // A provider can switch local passwords off (docs/SSO.md 4.2). Break-glass administrators are the way back in, so they are exempt.
    // Checked only after the password is right, so this does not tell anyone which accounts are break-glass.
    await this.requireLocalPasswordsAllowed(user, meta);

    // NB: failed_logins is deliberately NOT reset here. A correct password is
    // only half of a login when TOTP is enrolled - resetting the counter now
    // would let a stolen password grind the TOTP code with a fresh 10-attempt
    // budget on every single request. The counter is shared across both
    // factors and only cleared once the attempt fully succeeds (below, and in
    // the must-change-password / enrol-required branches, which don't gate on
    // a second secret so there's nothing left to brute-force there).

    // Invited users sign in with a one-time password and must choose a new one
    // before anything else (including MFA enrolment).
    if (user.must_change_password) {
      const { token } = this.tokens.signAccess({
        sub: user.id,
        role: user.role,
        email: user.email,
        typ: 'pwreset',
      });
      await this.clearFailedAttempts(user.id, user.failed_logins);
      await this.audit.platform('auth.login.pwreset_required', {
        actor: { id: user.id, email: user.email, ip: meta.ip },
      });
      return { kind: 'pwreset', result: { passwordResetRequired: true as const, accessToken: token } };
    }

    // An authenticator app is always the first second factor: security keys can only be added by someone fully signed in, and an
    // administrator's MFA reset removes keys and recovery codes with it. So an account without one enrols here, keys or not.
    if (!user.totp_enrolled) {
      const { token } = this.tokens.signAccess({
        sub: user.id,
        role: user.role,
        email: user.email,
        typ: 'enrol',
      });
      await this.clearFailedAttempts(user.id, user.failed_logins);
      await this.audit.platform('auth.login.enrol_required', {
        actor: { id: user.id, email: user.email, ip: meta.ip },
      });
      return { kind: 'enrol', result: { enrolRequired: true as const, accessToken: token } };
    }

    return { kind: 'second', user: { id: user.id, email: user.email, role: user.role, failed_logins: user.failed_logins } };
  }

  /** Refuses a password sign-in when a provider has switched local passwords off, unless the account is break-glass (docs/SSO.md 4.2). */
  async requireLocalPasswordsAllowed(user: { id: string; email: string; break_glass: boolean }, meta: Meta): Promise<void> {
    if (user.break_glass || (await localPasswordsAllowed(this.db))) return;
    await this.audit.platform('auth.login.failed', {
      actor: { id: user.id, email: user.email, ip: meta.ip },
      detail: { reason: 'local-passwords-off' },
    });
    throw new ForbiddenException('Signing in with a password is switched off on this installation. Use single sign-on instead.');
  }

  /**
   * Proof that the signed-in person is really at the keyboard before adding or removing a security key or making new recovery
   * codes: their password or a current authenticator code. Same failure counter and lock-out as signing in. Fails with 403 (a 401
   * would make the page renew the session and send it again) and `code: 'step_up_incorrect'`.
   */
  async verifyStepUp(userId: string, email: string, proof: { password?: string; totp?: string }, meta: Meta): Promise<void> {
    const user = await platformDb(this.db)
      .selectFrom('users')
      .select(['failed_logins', 'locked_until', 'password_hash', 'totp_enrolled'])
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!user) throw new UnauthorizedException('Account unavailable');
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      throw new ForbiddenException({ code: 'step_up_incorrect', message: 'Your account is temporarily locked after too many wrong attempts. Try again in a few minutes.' });
    }
    // Both are checked, each against an empty value when not given (never a match), so which proof was sent does not choose a path.
    const codeOk = await this.currentCodeMatches(userId, user.totp_enrolled, proof.totp ?? '');
    const passwordOk = hasUsablePassword(user.password_hash) && (await argon2.verify(user.password_hash, proof.password ?? '').catch(() => false));
    const ok = codeOk || passwordOk;
    if (!ok) {
      await this.recordFailedAttempt(userId, user.failed_logins);
      await this.audit.platform('auth.step_up.failed', { actor: { id: userId, email, ip: meta.ip }, detail: { with: proof.totp ? 'totp' : 'password' } });
      throw new ForbiddenException({
        code: 'step_up_incorrect',
        message: proof.totp ? 'That code is not right, or it has expired. Enter the current 6-digit code from your authenticator app.' : 'That password is not right.',
      });
    }
    await this.clearFailedAttempts(userId, user.failed_logins);
  }

  /**
   * "Recent MFA": asks for a current code from the person's own authenticator app right before a dangerous action (deleting a
   * customer). The signed-in session is not enough on its own. It uses the same failure counter and lock-out as signing in, so it
   * cannot be used to guess codes. Fails with 403 (not 401, which would make the page try to refresh the session) and a `code`
   * the page can react to: `mfa_not_set_up` or `mfa_incorrect`.
   */
  async requireFreshMfa(userId: string, email: string, code: string, meta: Meta): Promise<void> {
    const user = await platformDb(this.db)
      .selectFrom('users')
      .select(['failed_logins', 'locked_until', 'totp_enrolled'])
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!user) throw new UnauthorizedException('Account unavailable');
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      throw new ForbiddenException({ code: 'mfa_incorrect', message: 'Your account is temporarily locked after too many wrong codes. Try again in a few minutes.' });
    }
    const secretRow = await platformDb(this.db)
      .selectFrom('totp_secrets')
      .select('secret_enc')
      .where('user_id', '=', userId)
      .where('confirmed_at', 'is not', null)
      .executeTakeFirst();
    if (!user.totp_enrolled || !secretRow) {
      throw new ForbiddenException({
        code: 'mfa_not_set_up',
        message: 'This needs a code from your authenticator app, and none is set up on your account. Set one up under your account first, then try again.',
      });
    }
    if (!this.totp.verify(code, decryptSecret(secretRow.secret_enc))) {
      await this.recordFailedAttempt(userId, user.failed_logins);
      await this.audit.platform('auth.recent_mfa.failed', { actor: { id: userId, email, ip: meta.ip } });
      throw new ForbiddenException({ code: 'mfa_incorrect', message: 'That code is not right, or it has expired. Enter the current 6-digit code from your authenticator app.' });
    }
    await this.clearFailedAttempts(userId, user.failed_logins);
  }

  /** Whether `code` is a current code from the person's confirmed authenticator. An empty code never matches. */
  private async currentCodeMatches(userId: string, enrolled: boolean, code: string): Promise<boolean> {
    const secretRow = await platformDb(this.db)
      .selectFrom('totp_secrets')
      .select('secret_enc')
      .where('user_id', '=', userId)
      .where('confirmed_at', 'is not', null)
      .executeTakeFirst();
    return enrolled && !!secretRow && /^\d{6}$/.test(code) && this.totp.verify(code, decryptSecret(secretRow.secret_enc));
  }

  /** Increments the shared login-failure counter and locks the account once it hits MAX_FAILED. */
  async recordFailedAttempt(userId: string, currentFailed: number): Promise<void> {
    const failed = currentFailed + 1;
    await platformDb(this.db)
      .updateTable('users')
      .set({
        failed_logins: failed,
        locked_until:
          failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString() : null,
        updated_at: new Date().toISOString(),
      })
      .where('id', '=', userId)
      .execute();
  }

  /** Clears the login-failure counter once an attempt fully succeeds (or reaches a step with nothing left to guess). */
  async clearFailedAttempts(userId: string, currentFailed: number): Promise<void> {
    if (currentFailed === 0) return;
    await platformDb(this.db)
      .updateTable('users')
      .set({ failed_logins: 0, locked_until: null, updated_at: new Date().toISOString() })
      .where('id', '=', userId)
      .execute();
  }

  /**
   * Forced first-sign-in password change. Reachable only with a `pwreset` token.
   * On success the user still needs MFA, so this returns the same shape as
   * `login()` - an enrol token when TOTP is not set up, otherwise a full session.
   */
  async changePassword(
    userId: string,
    role: string,
    email: string,
    newPassword: string,
    meta: Meta,
  ) {
    const user = await platformDb(this.db)
      .selectFrom('users')
      .select(['id', 'password_hash', 'totp_enrolled'])
      .where('id', '=', userId)
      .executeTakeFirstOrThrow();

    const reused = await argon2.verify(user.password_hash, newPassword).catch(() => false);
    if (reused) {
      throw new ForbiddenException('Choose a password you have not used before');
    }

    const passwordHash = await argon2.hash(newPassword, ARGON);
    await platformDb(this.db)
      .updateTable('users')
      .set({
        password_hash: passwordHash,
        must_change_password: false,
        password_changed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .where('id', '=', userId)
      .execute();

    await platformDb(this.db)
      .updateTable('auth_sessions')
      .set({ revoked_at: new Date().toISOString() })
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .execute();

    await this.audit.platform('auth.password.changed', {
      actor: { id: userId, email, ip: meta.ip },
    });

    if (!user.totp_enrolled) {
      const { token } = this.tokens.signAccess({ sub: userId, role, email, typ: 'enrol' });
      return { enrolRequired: true as const, accessToken: token };
    }
    return this.issueLogin(userId, role, email, meta);
  }

  async beginTotpEnrol(userId: string, email: string, alreadyEnrolled: boolean, currentCode: string | undefined, meta: Meta) {
    if (alreadyEnrolled) {
      // Re-enrolment replaces the confirmed secret, so it needs the current
      // code first - same lockout counter as login() and confirmTotpEnrol(),
      // so this can't be used to grind codes either.
      const user = await platformDb(this.db)
        .selectFrom('users')
        .select(['failed_logins', 'locked_until'])
        .where('id', '=', userId)
        .executeTakeFirstOrThrow();
      if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
        throw new UnauthorizedException('Account temporarily locked - try again later');
      }
      if (!currentCode) throw new UnauthorizedException('Enter the code from your current authenticator to re-enrol MFA');
      const current = await platformDb(this.db)
        .selectFrom('totp_secrets')
        .select('secret_enc')
        .where('user_id', '=', userId)
        .where('confirmed_at', 'is not', null)
        .executeTakeFirst();
      if (!current || !this.totp.verify(currentCode, decryptSecret(current.secret_enc))) {
        await this.recordFailedAttempt(userId, user.failed_logins);
        await this.audit.platform('auth.totp.reenrol_failed', { actor: { id: userId, email, ip: meta.ip } });
        throw new UnauthorizedException('MFA code incorrect or expired');
      }
      await this.clearFailedAttempts(userId, user.failed_logins);
      await this.audit.platform('auth.totp.reenrol_started', { actor: { id: userId, email, ip: meta.ip } });
    }
    const secret = this.totp.generateSecret();
    if (alreadyEnrolled) {
      // Keep the confirmed secret in place - login keeps working on it until
      // the replacement is confirmed (confirmTotpEnrol promotes it). Abandoning
      // the re-enrol therefore leaves MFA exactly as it was.
      await platformDb(this.db)
        .updateTable('totp_secrets')
        .set({ pending_secret_enc: encryptSecret(secret) })
        .where('user_id', '=', userId)
        .execute();
    } else {
      await platformDb(this.db)
        .insertInto('totp_secrets')
        .values({ user_id: userId, secret_enc: encryptSecret(secret), pending_secret_enc: null, confirmed_at: null })
        .onConflict((oc) =>
          oc.column('user_id').doUpdateSet({ secret_enc: encryptSecret(secret), pending_secret_enc: null, confirmed_at: null }),
        )
        .execute();
    }
    const otpauthUrl = this.totp.otpauthUrl(email, secret);
    return { secret, otpauthUrl, qrDataUrl: await this.totp.qrDataUrl(otpauthUrl) };
  }

  async confirmTotpEnrol(userId: string, role: string, email: string, code: string, meta: Meta) {
    // Same lockout counter as login() - this can grant a full session on a
    // correct guess, so it needs the same guess-limiting a bad TOTP at login
    // gets, or an attacker who can't overwrite an already-confirmed secret
    // (see AuthController#totpStart) could just grind codes here instead.
    const user = await platformDb(this.db)
      .selectFrom('users')
      .select(['failed_logins', 'locked_until'])
      .where('id', '=', userId)
      .executeTakeFirstOrThrow();
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      throw new UnauthorizedException('Account temporarily locked - try again later');
    }
    const row = await platformDb(this.db)
      .selectFrom('totp_secrets')
      .select(['secret_enc', 'pending_secret_enc'])
      .where('user_id', '=', userId)
      .executeTakeFirst();
    // A pending secret means a re-enrol is in progress: that replacement is the
    // one being confirmed. Otherwise this is a first enrol on secret_enc.
    const candidate = row?.pending_secret_enc ?? row?.secret_enc;
    if (!candidate || !this.totp.verify(code, decryptSecret(candidate))) {
      await this.recordFailedAttempt(userId, user.failed_logins);
      throw new UnauthorizedException('Incorrect code');
    }
    await this.clearFailedAttempts(userId, user.failed_logins);
    await platformDb(this.db)
      .updateTable('totp_secrets')
      .set(
        row?.pending_secret_enc
          ? { secret_enc: row.pending_secret_enc, pending_secret_enc: null, confirmed_at: new Date().toISOString() }
          : { confirmed_at: new Date().toISOString() },
      )
      .where('user_id', '=', userId)
      .execute();
    await platformDb(this.db)
      .updateTable('users')
      .set({ totp_enrolled: true, updated_at: new Date().toISOString() })
      .where('id', '=', userId)
      .execute();
    await this.audit.platform('auth.totp.enrolled', { actor: { id: userId, email, ip: meta.ip } });
    return this.issueLogin(userId, role, email, meta);
  }

  /**
   * A new access token from the refresh cookie. `refreshCookieValue` is null when the cookie had been rotated a moment before by another
   * request from the same browser (TokenService.rotate): the browser already holds the new cookie, so none is set.
   */
  async refresh(cookieValue: string, meta: Meta) {
    const rotated = await this.tokens.rotate(cookieValue, meta);
    const user = await platformDb(this.db)
      .selectFrom('users')
      .select(['id', 'role', 'email', 'status'])
      .where('id', '=', rotated.userId)
      .executeTakeFirst();
    if (rotated.federated) {
      // A person who came in through a provider is checked again at every refresh (every 15 minutes): the provider may have been
      // switched off, the identity removed, the person disabled or the ceiling lowered since (docs/SSO.md 4.7).
      const why = await this.federatedSessionProblem(user, rotated.federated.idp);
      if (why) {
        await this.tokens.revokeFamily(rotated.familyId);
        await this.audit.platform('sso.revoked', {
          actor: { id: rotated.userId, email: user?.email, ip: meta.ip },
          targetType: 'user',
          targetId: rotated.userId,
          detail: { reason: why, providerId: rotated.federated.idp },
        });
        throw new UnauthorizedException('You have been signed out. Sign in again.');
      }
    }
    if (!user || user.status !== 'active') throw new ForbiddenException('Account unavailable');
    const access = this.tokens.signAccess({
      sub: user.id,
      role: user.role,
      email: user.email,
      typ: 'access',
      ...(rotated.federated ? { idp: rotated.federated.idp, amr: rotated.federated.amr } : {}),
    });
    return {
      accessToken: access.token,
      accessExpiresIn: access.expiresIn,
      refreshCookieValue: rotated.cookieValue,
      refreshExpiresAt: rotated.expiresAt,
    };
  }

  /** Why a federated session may not continue, or null. Reason codes go to the audit log. */
  private async federatedSessionProblem(
    user: { id: string; role: Role; status: string } | undefined,
    providerId: string,
  ): Promise<string | null> {
    if (!user || user.status !== 'active') return 'user-disabled';
    const provider = await platformDb(this.db)
      .selectFrom('sso_providers')
      .select(['kind', 'enabled', 'role_ceiling', 'role_ceiling_staff', 'role_ceiling_customer'])
      .where('id', '=', providerId)
      .executeTakeFirst();
    if (!provider || !provider.enabled) return 'provider-off';
    const identity = await platformDb(this.db)
      .selectFrom('external_identities')
      .select(['account_kind', 'access_until'])
      .where('user_id', '=', user.id)
      .where('provider_id', '=', providerId)
      .executeTakeFirst();
    if (!identity) return 'identity-removed';
    if (identity.access_until && new Date(identity.access_until).getTime() <= Date.now()) return 'access-window-ended';
    if (roleRank(user.role) > roleRank(ceilingForIdentity(provider, identity.account_kind))) return 'ceiling-lowered';
    return null;
  }

  async logout(cookieValue: string | undefined) {
    if (cookieValue) await this.tokens.revoke(cookieValue);
  }

  async me(userId: string, idp?: string | null): Promise<Me> {
    const user = await platformDb(this.db)
      .selectFrom('users')
      .select(['id', 'email', 'display_name', 'role', 'totp_enrolled', 'msp_id'])
      .where('id', '=', userId)
      .executeTakeFirstOrThrow();

    const resolvedMsp =
      user.role === 'ENGINEER' || user.role === 'PROJECT_MANAGER'
        ? await this.resolveMspBranding(user.email, user.msp_id)
        : null;

    let tenants: Me['tenants'];
    if (user.role === 'SUPER_ADMIN') {
      const rows = await platformDb(this.db)
        .selectFrom('tenants')
        .select(['id', 'slug', 'name', 'branding', 'managed_services_enabled', 'monitoring_enabled', 'sandbox'])
        .where('status', '=', 'active')
        .orderBy('name')
        .execute();
      tenants = rows.map((r) => ({
        id: r.id,
        slug: r.slug,
        name: r.name,
        siteScoped: false,
        siteIds: [],
        branding: r.branding ?? null,
        managedServices: r.managed_services_enabled,
        monitoring: r.monitoring_enabled,
        sandbox: r.sandbox,
      }));
    } else {
      const rows = await platformDb(this.db)
        .selectFrom('tenant_memberships as m')
        .innerJoin('tenants as t', 't.id', 'm.tenant_id')
        .select(['t.id as id', 't.slug as slug', 't.name as name', 'm.site_ids as siteIds', 't.branding as branding', 't.managed_services_enabled as managedServices', 't.monitoring_enabled as monitoring', 't.sandbox as sandbox'])
        .where('m.user_id', '=', userId)
        .where('t.status', '=', 'active')
        .orderBy('t.name')
        .execute();
      tenants = rows.map((r) => {
        const siteIds = Array.isArray(r.siteIds) ? r.siteIds : [];
        return { id: r.id, slug: r.slug, name: r.name, siteScoped: siteIds.length > 0, siteIds, branding: r.branding ?? null, managedServices: r.managedServices, monitoring: r.monitoring, sandbox: r.sandbox };
      });
    }

    return {
      id: user.id,
      email: user.email,
      displayName: user.display_name,
      role: user.role,
      totpEnrolled: user.totp_enrolled,
      tenants,
      mspId: resolvedMsp?.id ?? null,
      mspBranding: resolvedMsp?.branding ?? null,
      disabledFeatures: (await disabledFeatures(this.db)) as PlatformFeature[],
      signInMethod: idp ? 'sso' : 'local',
      ssoProviderName: idp ? ((await platformDb(this.db).selectFrom('sso_providers').select('name').where('id', '=', idp).executeTakeFirst())?.name ?? null) : null,
    };
  }

  /**
   * Which MSP staff (ENGINEER/PROJECT_MANAGER) belong to, for branding in
   * the app chrome regardless of which customer tenant they're currently
   * looking at. Domain match is the primary mechanism (an org's engineers
   * all share a corporate email domain); the explicit per-user override is
   * only a fallback for personal/shared domains a domain match can't
   * resolve - see the MSP branding plan.
   */
  private async resolveMspBranding(
    email: string,
    mspIdOverride: string | null,
  ): Promise<{ id: string; branding: Branding | null } | null> {
    const id = await resolveMspId(this.db, email, mspIdOverride);
    if (!id) return null;
    const msp = await platformDb(this.db).selectFrom('msps').select('branding').where('id', '=', id).executeTakeFirst();
    return { id, branding: msp?.branding ?? null };
  }

  /**
   * A session for someone who has just signed in through a single sign-on provider (apps/api/src/sso): the same access token and
   * rotating refresh cookie as a password sign-in, marked with the provider and the methods it reported. No local authenticator is asked
   * for (the provider did that step); the session ends at `federated.absoluteExpiresAt` whatever refreshing does.
   */
  async issueFederatedLogin(userId: string, role: string, email: string, federated: FederatedSession, meta: Meta) {
    const access = this.tokens.signAccess({ sub: userId, role, email, typ: 'access', idp: federated.idp, amr: federated.amr });
    const session = await this.tokens.issueSession(userId, { ...meta, federated });
    return {
      accessToken: access.token,
      accessExpiresIn: access.expiresIn,
      refreshCookieValue: session.cookieValue,
      refreshExpiresAt: session.expiresAt,
    };
  }

  /** A full session after a local sign-in. `method` is how the second step was done (none for first MFA set-up and password change). */
  async issueLogin(userId: string, role: string, email: string, meta: Meta, method?: SecondFactor) {
    const access = this.tokens.signAccess({ sub: userId, role, email, typ: 'access' });
    const session = await this.tokens.issueSession(userId, meta);
    await this.audit.platform('auth.login.ok', { actor: { id: userId, email, ip: meta.ip }, ...(method ? { detail: { method } } : {}) });
    return {
      enrolRequired: false as const,
      accessToken: access.token,
      accessExpiresIn: access.expiresIn,
      refreshCookieValue: session.cookieValue,
      refreshExpiresAt: session.expiresAt,
    };
  }
}
