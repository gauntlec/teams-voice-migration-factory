import { Body, Controller, ForbiddenException, Get, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import {
  can,
  createDeploymentSchema,
  deploymentChangesQuerySchema,
  deploymentPreviewQuerySchema,
  deploymentDriftQuerySchema,
  type DeploymentDriftQuery,
  generateDeploymentDocumentSchema,
  listDeploymentsQuerySchema,
  startConnectionSchema,
  type CreateDeploymentInput,
  type DeploymentChangesQuery,
  type DeploymentPreviewQuery,
  type GenerateDeploymentDocumentInput,
  type ListDeploymentsQuery,
} from '@tvmf/shared';
import { CurrentUser, TenantCtx } from '../../auth/auth.decorators';
import type { AuthedUser, TenantContext } from '../../common/request';
import { ZodBody } from '../../common/zod.pipe';
import { RequirePermission } from '../../rbac/require-permission.decorator';
import { TenantGuard } from '../../rbac/tenant.guard';
import { DeploymentService } from './deployment.service';

/**
 * Deployment & Audit view. Every change the platform makes to a customer tenant
 * is recorded in `deployment_changes` (GET :id/changes). No customer credentials
 * are stored - the worker runs a live device-code sign-in per connection.
 */
@Controller('t/:tenantId/deployments')
@UseGuards(TenantGuard)
export class DeploymentController {
  constructor(private readonly svc: DeploymentService) {}

  @Get('summary')
  @RequirePermission('deployment:read')
  summary(@TenantCtx() t: TenantContext) {
    return this.svc.siteRollup(t);
  }

  @Get('drift')
  @RequirePermission('deployment:read')
  drift(@TenantCtx() t: TenantContext, @Query(new ZodBody(deploymentDriftQuerySchema)) query: DeploymentDriftQuery) {
    return this.svc.siteDrift(t, query.siteId);
  }

  @Get('preview')
  @RequirePermission('deployment:dryrun')
  preview(@TenantCtx() t: TenantContext, @Query(new ZodBody(deploymentPreviewQuerySchema)) query: DeploymentPreviewQuery) {
    return this.svc.previewChanges(t, query);
  }

  @Post('sites/:siteId/generate-document')
  @RequirePermission('deployment:dryrun')
  generateDocument(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('siteId') siteId: string,
    @Body(new ZodBody(generateDeploymentDocumentSchema)) body: GenerateDeploymentDocumentInput,
  ) {
    return this.svc.generateChangeDocument(t, user, siteId, body);
  }

  @Post('connections')
  @RequirePermission('deployment:connect')
  startConnection(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(startConnectionSchema)) body: { tenantDomain?: string },
  ) {
    return this.svc.startConnection(t, user, body.tenantDomain);
  }

  /** Non-SUPER_ADMIN engineers only see their own sessions - a connection's user_code/verification_uri lets whoever holds it complete that device-code sign-in as its owner. Same ownership rule as TenantDiscoveryService's own getConnection/listConnections. */
  @Get('connections')
  @RequirePermission('deployment:read')
  async listConnections(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser) {
    const rows = await this.svc.listConnections(t);
    return user.role === 'SUPER_ADMIN' ? rows : rows.filter((r) => r.started_by === user.id);
  }

  @Get('connections/:id')
  @RequirePermission('deployment:read')
  async getConnection(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    const row = await this.svc.getConnection(t, id);
    if (row.started_by !== user.id && user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('This customer-tenant session belongs to another engineer.');
    }
    return row;
  }

  @Post()
  @RequirePermission('deployment:dryrun')
  create(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(createDeploymentSchema)) body: CreateDeploymentInput,
  ) {
    return this.svc.createDeployment(t, user, body, (p) => can(user.role, p));
  }

  @Get()
  @RequirePermission('deployment:read')
  list(@TenantCtx() t: TenantContext, @Query(new ZodBody(listDeploymentsQuerySchema)) query: ListDeploymentsQuery) {
    return this.svc.listDeployments(t, query.siteId);
  }

  @Get(':id')
  @RequirePermission('deployment:read')
  get(@TenantCtx() t: TenantContext, @Param('id') id: string) {
    return this.svc.getDeployment(t, id);
  }

  @Post(':id/cancel')
  @RequirePermission('deployment:execute')
  cancel(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.cancelScheduled(t, user, id);
  }

  /** Stop a running run before its next command (docs/DEPLOYMENT.md "Stopping a run"). The engineer who started it, or a Super Admin. */
  @Post(':id/stop')
  @RequirePermission('deployment:execute')
  stop(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.requestStop(t, user, id);
  }

  /** ?afterSeq=N returns only the changes after N, for the Live window. */
  @Get(':id/changes')
  @RequirePermission('deployment:read')
  changes(@TenantCtx() t: TenantContext, @Param('id') id: string, @Query(new ZodBody(deploymentChangesQuerySchema)) query: DeploymentChangesQuery) {
    return this.svc.changes(t, id, query.afterSeq);
  }

  /** Download the reverse script for a live run - never executed by Voxshift. See docs/DEPLOYMENT.md "Rolling back". */
  @Get(':id/rollback-script')
  @RequirePermission('deployment:read')
  async rollbackScript(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string, @Res() res: Response) {
    const { filename, content } = await this.svc.rollbackScript(t, user, id);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/"/g, '')}"`);
    res.send(content);
  }

  @Get(':id/scripts')
  @RequirePermission('deployment:read')
  scripts(@TenantCtx() t: TenantContext, @Param('id') id: string) {
    return this.svc.scripts(t, id);
  }
}
