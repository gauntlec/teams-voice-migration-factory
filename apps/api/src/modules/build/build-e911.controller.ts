import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { e911BuildAddressPatchSchema, type E911BuildAddressPatch } from '@tvmf/shared';
import { CurrentUser, TenantCtx } from '../../auth/auth.decorators';
import type { AuthedUser, TenantContext } from '../../common/request';
import { ZodBody } from '../../common/zod.pipe';
import { RequirePermission } from '../../rbac/require-permission.decorator';
import { TenantGuard } from '../../rbac/tenant.guard';
import { BuildE911Service } from './build-e911.service';

/**
 * Design & Build > Emergency locations (docs/E911-LOCATIONS.md, C1b). `ref` is 'main' (the site's main address) or the id of
 * one of its additional addresses. Nothing here changes Teams.
 */
@Controller('t/:tenantId/build')
@UseGuards(TenantGuard)
export class BuildE911Controller {
  constructor(private readonly svc: BuildE911Service) {}

  @Get('sites/:siteId/e911')
  @RequirePermission('build:read')
  view(@TenantCtx() t: TenantContext, @Param('siteId') siteId: string) {
    return this.svc.view(t, siteId);
  }

  @Post('sites/:siteId/e911/addresses/:ref/split')
  @RequirePermission('build:write')
  split(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('siteId') siteId: string, @Param('ref') ref: string) {
    return this.svc.split(t, user, siteId, ref);
  }

  @Patch('sites/:siteId/e911/addresses/:ref')
  @RequirePermission('build:write')
  update(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('siteId') siteId: string,
    @Param('ref') ref: string,
    @Body(new ZodBody(e911BuildAddressPatchSchema)) body: E911BuildAddressPatch,
  ) {
    return this.svc.update(t, user, siteId, ref, body);
  }
}
