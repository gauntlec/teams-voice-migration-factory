import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import {
  e911BuildAddressPatchSchema,
  emergencyCallingPolicyCreateSchema,
  emergencyCallingPolicyPatchSchema,
  emergencyCallRoutingPolicyCreateSchema,
  emergencyCallRoutingPolicyPatchSchema,
  type E911BuildAddressPatch,
  type EmergencyCallingPolicyCreateInput,
  type EmergencyCallingPolicyPatchInput,
  type EmergencyCallRoutingPolicyCreateInput,
  type EmergencyCallRoutingPolicyPatchInput,
} from '@tvmf/shared';
import { CurrentUser, TenantCtx } from '../../auth/auth.decorators';
import type { AuthedUser, TenantContext } from '../../common/request';
import { ZodBody } from '../../common/zod.pipe';
import { RequirePermission } from '../../rbac/require-permission.decorator';
import { TenantGuard } from '../../rbac/tenant.guard';
import { BuildE911Service } from './build-e911.service';
import { BuildE911PoliciesService } from './build-e911-policies.service';

/**
 * Design & Build > Emergency locations (docs/E911-LOCATIONS.md, C1b). `ref` is 'main' (the site's main address) or the id of
 * one of its additional addresses. Nothing here changes Teams.
 */
@Controller('t/:tenantId/build')
@UseGuards(TenantGuard)
export class BuildE911Controller {
  constructor(
    private readonly svc: BuildE911Service,
    private readonly policies: BuildE911PoliciesService,
  ) {}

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

  /* E911 C2: the emergency calling policy per site and the emergency call routing policy per country. */

  @Get('emergency-calling-policies')
  @RequirePermission('build:read')
  listCalling(@TenantCtx() t: TenantContext, @Query('siteId', ParseUUIDPipe) siteId: string) {
    return this.policies.listCalling(t, siteId);
  }

  @Post('emergency-calling-policies')
  @RequirePermission('build:write')
  createCalling(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(emergencyCallingPolicyCreateSchema)) body: EmergencyCallingPolicyCreateInput) {
    return this.policies.createCalling(t, user, body);
  }

  @Patch('emergency-calling-policies/:id')
  @RequirePermission('build:write')
  patchCalling(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodBody(emergencyCallingPolicyPatchSchema)) body: EmergencyCallingPolicyPatchInput,
  ) {
    return this.policies.patchCalling(t, user, id, body);
  }

  @Delete('emergency-calling-policies/:id')
  @RequirePermission('build:write')
  deleteCalling(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.policies.deleteCalling(t, user, id);
  }

  @Post('emergency-calling-policies/:id/give')
  @RequirePermission('build:write')
  giveCalling(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.policies.giveCalling(t, user, id);
  }

  @Get('emergency-call-routing-policies')
  @RequirePermission('build:read')
  listRouting(@TenantCtx() t: TenantContext) {
    return this.policies.listRouting(t);
  }

  @Get('emergency-call-routing-policies/pstn-usages')
  @RequirePermission('build:read')
  pstnUsages(@TenantCtx() t: TenantContext) {
    return this.policies.pstnUsages(t);
  }

  @Post('emergency-call-routing-policies')
  @RequirePermission('build:write')
  createRouting(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(emergencyCallRoutingPolicyCreateSchema)) body: EmergencyCallRoutingPolicyCreateInput) {
    return this.policies.createRouting(t, user, body);
  }

  @Patch('emergency-call-routing-policies/:id')
  @RequirePermission('build:write')
  patchRouting(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodBody(emergencyCallRoutingPolicyPatchSchema)) body: EmergencyCallRoutingPolicyPatchInput,
  ) {
    return this.policies.patchRouting(t, user, id, body);
  }

  @Delete('emergency-call-routing-policies/:id')
  @RequirePermission('build:write')
  deleteRouting(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.policies.deleteRouting(t, user, id);
  }

  @Post('emergency-call-routing-policies/:id/give')
  @RequirePermission('build:write')
  giveRouting(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.policies.giveRouting(t, user, id);
  }

  /** The planned policies a row at the site can be given, for the policy pickers. */
  @Get('planned-policies')
  @RequirePermission('build:read')
  plannedChoices(@TenantCtx() t: TenantContext, @Query('siteId', ParseUUIDPipe) siteId: string) {
    return this.policies.plannedChoices(t, siteId);
  }
}
