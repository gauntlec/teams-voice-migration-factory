import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import jwt from 'jsonwebtoken';
import { randomBytes, randomUUID } from 'node:crypto';
import { APP_CONFIG, type AppConfig } from '../common/config';
import { sha256 } from '../common/crypto';
import { InjectDb, type Db } from '../db/db.module';
import { platformDb } from '@tvmf/db';

export interface AccessPayload {
  sub: string;
  role: string;
  email: string;
  /**
   * access  -> full session token
   * enrol   -> limited: may only complete TOTP enrolment
   * pwreset -> limited: may only set a new password (forced first sign-in)
   */
  typ: 'access' | 'enrol' | 'pwreset';
  /** Set when the session came from a single sign-on provider (the provider's id): the provider did the multi-factor step, so local TOTP is not asked. */
  idp?: string;
  /** The authentication methods the provider reported. */
  amr?: string[];
  /** When the token was issued, in seconds (added by the signer). */
  iat?: number;
}

/** What a federated session carries from its first sign-in through every refresh. */
export interface FederatedSession {
  idp: string;
  amr: string[];
  /** The session ends here whatever refreshing does. */
  absoluteExpiresAt: Date;
}

/**
 * How long after a refresh cookie is rotated the old cookie still gets a new access token (without a new cookie), so that requests
 * from the same browser that raced each other do not look like a stolen cookie. See TokenService.rotate.
 */
export const REFRESH_REUSE_GRACE_SECONDS = 30;

function federatedOf(session: { idp: string | null; amr: string[]; absolute_expires_at: string | Date | null }): FederatedSession | null {
  return session.idp && session.absolute_expires_at
    ? { idp: session.idp, amr: session.amr, absoluteExpiresAt: new Date(session.absolute_expires_at) }
    : null;
}

export interface IssuedTokens {
  accessToken: string;
  accessExpiresIn: number;
  refreshCookieValue: string;
  refreshExpiresAt: Date;
}

@Injectable()
export class TokenService {
  constructor(
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @InjectDb() private readonly db: Db,
  ) {}

  signAccess(payload: AccessPayload): { token: string; expiresIn: number } {
    const expiresIn = payload.typ === 'access' ? this.cfg.ACCESS_TOKEN_TTL : 600;
    const token = jwt.sign(payload, this.cfg.JWT_ACCESS_SECRET, {
      expiresIn,
      issuer: 'tvmf',
    });
    return { token, expiresIn };
  }

  verifyAccess(token: string): AccessPayload {
    try {
      return jwt.verify(token, this.cfg.JWT_ACCESS_SECRET, { issuer: 'tvmf' }) as AccessPayload;
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }
  }

  /** Creates a new session row and returns the cookie value `${sessionId}.${secret}`. */
  async issueSession(
    userId: string,
    meta: { userAgent?: string; ip?: string; familyId?: string; federated?: FederatedSession },
  ): Promise<{ cookieValue: string; expiresAt: Date }> {
    const secret = randomBytes(32).toString('base64url');
    const familyId = meta.familyId ?? randomUUID();
    let expiresAt = new Date(Date.now() + this.cfg.REFRESH_TOKEN_TTL * 1000);
    // A federated session never outlives its absolute end: the person signs in at the provider again.
    if (meta.federated && meta.federated.absoluteExpiresAt < expiresAt) expiresAt = meta.federated.absoluteExpiresAt;
    const row = await platformDb(this.db)
      .insertInto('auth_sessions')
      .values({
        user_id: userId,
        refresh_hash: sha256(secret),
        family_id: familyId,
        user_agent: meta.userAgent ?? null,
        ip: meta.ip ?? null,
        expires_at: expiresAt.toISOString(),
        amr: meta.federated?.amr ?? [],
        idp: meta.federated?.idp ?? null,
        absolute_expires_at: meta.federated?.absoluteExpiresAt.toISOString() ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { cookieValue: `${row.id}.${secret}`, expiresAt };
  }

  /**
   * Validates a refresh cookie, rotates it, and returns the user id.
   * Detects token reuse and revokes the whole family.
   *
   * One exception, for the browser rather than a thief: a page that sends several requests when its access token runs out, or two tabs
   * open on the app, can present the same cookie twice at almost the same moment. The first presentation rotates it; a second one that
   * arrives within REFRESH_REUSE_GRACE_SECONDS of that rotation, while the session it was rotated into is still live, gets a new access
   * token but no new cookie (`cookieValue` is null: the browser keeps the cookie the first answer gave it). Anything later, or a cookie
   * that was signed out rather than rotated, is reuse and ends the family as before.
   */
  async rotate(
    cookieValue: string,
    meta: { userAgent?: string; ip?: string },
  ): Promise<{ userId: string; cookieValue: string | null; expiresAt: Date | null; familyId: string; federated: FederatedSession | null }> {
    const [sessionId, secret] = cookieValue.split('.');
    if (!sessionId || !secret) throw new UnauthorizedException('No session');

    const session = await platformDb(this.db)
      .selectFrom('auth_sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .executeTakeFirst();
    if (!session) throw new UnauthorizedException('Unknown session');

    const presentedHash = sha256(secret);
    if (presentedHash !== session.refresh_hash) return this.reused(session.family_id);
    if (session.revoked_at) return this.recentlyRotated(session);
    if (new Date(session.expires_at).getTime() < Date.now()) {
      throw new UnauthorizedException('Session expired');
    }
    const federated = federatedOf(session);
    if (federated && federated.absoluteExpiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException('Session expired');
    }

    const next = await this.issueSession(session.user_id, { ...meta, familyId: session.family_id, federated: federated ?? undefined });
    const [nextId] = next.cookieValue.split('.');
    // Only the first of two requests racing with the same cookie may rotate it: the other finds the row already rotated, drops the
    // session it just made, and is treated like any request that arrived just after a rotation.
    const claimed = await platformDb(this.db)
      .updateTable('auth_sessions')
      .set({ revoked_at: new Date().toISOString(), replaced_by: nextId! })
      .where('id', '=', sessionId)
      .where('revoked_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    if (!claimed) {
      await platformDb(this.db).deleteFrom('auth_sessions').where('id', '=', nextId!).execute();
      const now = await platformDb(this.db).selectFrom('auth_sessions').selectAll().where('id', '=', sessionId).executeTakeFirst();
      if (!now) throw new UnauthorizedException('Unknown session');
      return this.recentlyRotated(now);
    }

    return { userId: session.user_id, cookieValue: next.cookieValue, expiresAt: next.expiresAt, familyId: session.family_id, federated };
  }

  /** A cookie that has already been rotated: allowed without a new cookie just after the rotation (see rotate), reuse otherwise. */
  private async recentlyRotated(session: {
    user_id: string;
    family_id: string;
    revoked_at: string | Date | null;
    replaced_by: string | null;
    expires_at: string | Date;
    idp: string | null;
    amr: string[];
    absolute_expires_at: string | Date | null;
  }): Promise<{ userId: string; cookieValue: null; expiresAt: null; familyId: string; federated: FederatedSession | null }> {
    const rotatedAt = session.revoked_at ? new Date(session.revoked_at).getTime() : 0;
    const withinGrace = !!session.replaced_by && Date.now() - rotatedAt <= REFRESH_REUSE_GRACE_SECONDS * 1000;
    if (!withinGrace) return this.reused(session.family_id);
    // The family must still be signed in: a session that is not revoked and has not run out.
    const live = await platformDb(this.db)
      .selectFrom('auth_sessions')
      .select('id')
      .where('family_id', '=', session.family_id)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', new Date().toISOString())
      .executeTakeFirst();
    if (!live) throw new UnauthorizedException('Session invalidated');
    const federated = federatedOf(session);
    if (federated && federated.absoluteExpiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException('Session expired');
    }
    return { userId: session.user_id, cookieValue: null, expiresAt: null, familyId: session.family_id, federated };
  }

  /** Reuse or tampering: end every session of the family. */
  private async reused(familyId: string): Promise<never> {
    await this.revokeFamily(familyId);
    throw new UnauthorizedException('Session invalidated');
  }

  /** Ends every session of a family (a sign-in and everything it was refreshed into). */
  async revokeFamily(familyId: string): Promise<void> {
    await platformDb(this.db)
      .updateTable('auth_sessions')
      .set({ revoked_at: new Date().toISOString() })
      .where('family_id', '=', familyId)
      .where('revoked_at', 'is', null)
      .execute();
  }

  async revoke(cookieValue: string): Promise<void> {
    const [sessionId] = cookieValue.split('.');
    if (!sessionId) return;
    await platformDb(this.db)
      .updateTable('auth_sessions')
      .set({ revoked_at: new Date().toISOString() })
      .where('id', '=', sessionId)
      .where('revoked_at', 'is', null)
      .execute();
  }
}
