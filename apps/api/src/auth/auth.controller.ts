import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { keySignInFinishSchema, keySignInStartSchema, loginSchema, passwordChangeSchema, totpEnrolConfirmSchema, totpEnrolStartSchema } from '@tvmf/shared';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { APP_CONFIG, type AppConfig } from '../common/config';
import type { AppRequest } from '../common/request';
import { ZodBody } from '../common/zod.pipe';
import { AuthService } from './auth.service';
import { AllowEnrol, AllowPwReset, CurrentUser, Public } from './auth.decorators';
import { LoginRateLimitGuard } from './login-rate-limit.guard';
import { SecurityKeysService } from './security-keys.service';
import type { AuthedUser } from '../common/request';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly keys: SecurityKeysService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  private cookieBase() {
    const base: { httpOnly: true; secure: boolean; sameSite: 'lax'; path: string; domain?: string } = {
      httpOnly: true,
      secure: this.cfg.COOKIE_SECURE,
      sameSite: 'lax',
      path: '/api/auth',
    };
    if (this.cfg.COOKIE_DOMAIN) base.domain = this.cfg.COOKIE_DOMAIN;
    return base;
  }

  private setRefreshCookie(res: Response, value: string, expires: Date) {
    res.cookie(this.cfg.REFRESH_COOKIE, value, { ...this.cookieBase(), expires });
  }

  private clearRefreshCookie(res: Response) {
    const opts: { path: string; domain?: string } = { path: '/api/auth' };
    if (this.cfg.COOKIE_DOMAIN) opts.domain = this.cfg.COOKIE_DOMAIN;
    res.clearCookie(this.cfg.REFRESH_COOKIE, opts);
  }

  private meta(req: Request) {
    return {
      userAgent: req.headers['user-agent'],
      ip: req.ip,
    };
  }

  @Public()
  @UseGuards(LoginRateLimitGuard)
  @Post('login')
  async login(
    @Body(new ZodBody(loginSchema)) body: { email: string; password: string; totp?: string; recoveryCode?: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.login(body.email, body.password, body.totp, this.meta(req), body.recoveryCode);
    if ('passwordResetRequired' in result) {
      return { passwordResetRequired: true, accessToken: result.accessToken };
    }
    if (result.enrolRequired) {
      return { enrolRequired: true, accessToken: result.accessToken };
    }
    this.setRefreshCookie(res, result.refreshCookieValue, result.refreshExpiresAt);
    return { accessToken: result.accessToken, expiresIn: result.accessExpiresIn };
  }

  /**
   * Sign in with a security key instead of the authenticator code, step 1 (docs/SECURITY.md, "Security keys and recovery codes"):
   * the same email and password, then the options for the browser's key prompt. Same per-address throttle as the password form.
   */
  @Public()
  @UseGuards(LoginRateLimitGuard)
  @Post('login/key/start')
  async keySignInStart(@Body(new ZodBody(keySignInStartSchema)) body: { email: string; password: string }, @Req() req: Request) {
    return this.keys.startSignIn(body.email, body.password, req.headers.origin ?? null, this.meta(req));
  }

  /** Step 2: the key's answer. Sets the session cookie like a password sign-in. */
  @Public()
  @UseGuards(LoginRateLimitGuard)
  @Post('login/key/finish')
  async keySignInFinish(
    @Body(new ZodBody(keySignInFinishSchema)) body: { pendingId: string; response: unknown },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.keys.finishSignIn(body.pendingId, body.response as AuthenticationResponseJSON, this.meta(req));
    this.setRefreshCookie(res, result.refreshCookieValue, result.refreshExpiresAt);
    return { accessToken: result.accessToken, expiresIn: result.accessExpiresIn };
  }

  @AllowPwReset()
  @Post('password/change')
  async changePassword(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(passwordChangeSchema)) body: { newPassword: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!user.pwresetOnly) {
      throw new UnauthorizedException('Only available during first-sign-in password reset');
    }
    const result = await this.auth.changePassword(
      user.id,
      user.role,
      user.email,
      body.newPassword,
      this.meta(req),
    );
    if (result.enrolRequired) {
      return { enrolRequired: true, accessToken: result.accessToken };
    }
    this.setRefreshCookie(res, result.refreshCookieValue, result.refreshExpiresAt);
    return { accessToken: result.accessToken, expiresIn: result.accessExpiresIn };
  }

  @AllowEnrol()
  @Post('totp/start')
  async totpStart(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(totpEnrolStartSchema)) body: { currentTotp?: string },
    @Req() req: Request,
  ) {
    // A limited "enrol" token is only meant to cover first-time enrolment; if
    // the account is already confirmed by the time this runs, the token is
    // either stale (a second call in the same first-enrol flow, harmless) or
    // it leaked and the real account has since completed enrolment properly
    // elsewhere - either way, refuse to let it mint a fresh secret and wipe
    // out the confirmed one.
    if (user.enrolOnly && user.totpEnrolled) {
      throw new ForbiddenException('MFA is already enrolled for this account. Sign in fully to re-enrol.');
    }
    // A full session re-enrolling an already-enrolled account must also prove
    // it holds the current authenticator - a stolen access token alone must
    // not be able to swap the MFA secret (see beginTotpEnrol).
    return this.auth.beginTotpEnrol(user.id, user.email, user.totpEnrolled, body.currentTotp, this.meta(req));
  }

  @AllowEnrol()
  @Post('totp/confirm')
  async totpConfirm(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(totpEnrolConfirmSchema)) body: { totp: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.confirmTotpEnrol(
      user.id,
      user.role,
      user.email,
      body.totp,
      this.meta(req),
    );
    this.setRefreshCookie(res, result.refreshCookieValue, result.refreshExpiresAt);
    return { accessToken: result.accessToken, expiresIn: result.accessExpiresIn };
  }

  @Public()
  @Post('refresh')
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const cookie = (req as AppRequest).cookies?.[this.cfg.REFRESH_COOKIE];
    if (!cookie) throw new UnauthorizedException('No session');
    const result = await this.auth.refresh(cookie, this.meta(req));
    // No new cookie when this request raced another that had just rotated it: the browser keeps the cookie that one set.
    if (result.refreshCookieValue && result.refreshExpiresAt) this.setRefreshCookie(res, result.refreshCookieValue, result.refreshExpiresAt);
    return { accessToken: result.accessToken, expiresIn: result.accessExpiresIn };
  }

  @Public()
  @Post('logout')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const cookie = (req as AppRequest).cookies?.[this.cfg.REFRESH_COOKIE];
    await this.auth.logout(cookie);
    this.clearRefreshCookie(res);
    return { ok: true };
  }

  @Get('me')
  async me(@CurrentUser() user: AuthedUser) {
    return this.auth.me(user.id, user.idp);
  }
}
