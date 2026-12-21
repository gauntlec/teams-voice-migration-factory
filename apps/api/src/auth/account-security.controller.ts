import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { RegistrationResponseJSON } from '@simplewebauthn/server';
import { platformDb } from '@tvmf/db';
import { securityKeyRegisterFinishSchema, stepUpSchema, type StepUpInput } from '@tvmf/shared';
import type { AuthedUser } from '../common/request';
import { ZodBody } from '../common/zod.pipe';
import { InjectDb, type Db } from '../db/db.module';
import { CurrentUser } from './auth.decorators';
import { SecurityKeysService } from './security-keys.service';

/**
 * Account > Security: the signed-in person's own security keys and recovery codes (docs/SECURITY.md, "Security keys and recovery
 * codes"). Every change needs the password or a current authenticator code again. Nothing here acts on anyone else's account:
 * an administrator's "Reset two-factor" (users.controller) is the only way to clear someone else's.
 */
@Controller('auth')
export class AccountSecurityController {
  constructor(
    private readonly keys: SecurityKeysService,
    @InjectDb() private readonly db: Db,
  ) {}

  private meta(req: Request) {
    return { userAgent: req.headers['user-agent'], ip: req.ip };
  }

  /** `origin`: the address the page is open at (a GET carries no Origin header). Only used to say which keys work there. */
  @Get('security')
  async overview(@CurrentUser() user: AuthedUser, @Query('origin') origin?: string) {
    const ssoName = user.idp
      ? ((await platformDb(this.db).selectFrom('sso_providers').select('name').where('id', '=', user.idp).executeTakeFirst())?.name ?? null)
      : null;
    return this.keys.overview(user, origin ?? null, ssoName);
  }

  @Post('security-keys/register/start')
  registerStart(@CurrentUser() user: AuthedUser, @Body(new ZodBody(stepUpSchema)) body: StepUpInput, @Req() req: Request) {
    return this.keys.startRegistration(user, body, req.headers.origin ?? null, this.meta(req));
  }

  @Post('security-keys/register/finish')
  registerFinish(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(securityKeyRegisterFinishSchema)) body: { pendingId: string; name: string; response: unknown },
    @Req() req: Request,
  ) {
    return this.keys.finishRegistration(user, body.pendingId, body.name, body.response as RegistrationResponseJSON, this.meta(req));
  }

  @Post('security-keys/:id/remove')
  remove(
    @CurrentUser() user: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodBody(stepUpSchema)) body: StepUpInput,
    @Req() req: Request,
  ) {
    return this.keys.remove(user, id, body, this.meta(req));
  }

  /** Makes ten new recovery codes, replacing any earlier ones. The answer is the only time they are shown. */
  @Post('recovery-codes')
  recoveryCodes(@CurrentUser() user: AuthedUser, @Body(new ZodBody(stepUpSchema)) body: StepUpInput, @Req() req: Request) {
    return this.keys.regenerateRecoveryCodes(user, body, this.meta(req));
  }
}
