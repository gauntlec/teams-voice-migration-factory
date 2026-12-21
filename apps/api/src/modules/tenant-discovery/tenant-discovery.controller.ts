import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, UseGuards, ParseUUIDPipe } from '@nestjs/common';
import {
  can,
  startConnectionSchema,
  tenantDiscoverySettingsSchema,
  tenantDiscoveryStartSchema,
  tenantColumnValuesQuerySchema,
  tenantGroupsQuerySchema,
  tenantObjectsQuerySchema,
  tenantResourceAccountsImportSchema,
  tenantResourceAccountsPreviewQuerySchema,
  tenantUserLookupSchema,
  tenantDiscoveryLookupSchema,
  type TenantDiscoveryLookupQuery,
  tenantUserCompareSchema,
  type TenantUserCompareQuery,
  tenantUsersImportSchema,
  type TenantDiscoverySettingsInput,
  type TenantDiscoveryStartInput,
  type TenantColumnValuesQuery,
  type TenantGroupsQuery,
  type TenantObjectsQuery,
  type TenantResourceAccountsImportInput,
  type TenantResourceAccountsPreviewQuery,
  type TenantUserLookupQuery,
  type TenantUsersImportInput,
} from '@tvmf/shared';
import { CurrentUser, TenantCtx } from '../../auth/auth.decorators';
import type { AuthedUser, TenantContext } from '../../common/request';
import { ZodBody } from '../../common/zod.pipe';
import { RequirePermission } from '../../rbac/require-permission.decorator';
import { TenantGuard } from '../../rbac/tenant.guard';
import { TenantDiscoveryService } from './tenant-discovery.service';

/**
 * Discovery - live customer-tenant inventory. SUPER_ADMIN and ENGINEER only
 * (`tenantdiscovery:*`). No customer credentials are stored: the engineer signs
 * in with a device code each time and tokens live only in the worker process.
 */
@Controller('t/:tenantId/tenant-discovery')
@UseGuards(TenantGuard)
export class TenantDiscoveryController {
  constructor(private readonly svc: TenantDiscoveryService) {}

  /* connections (shared with Deployment) */

  @Post('connections')
  @RequirePermission('tenantdiscovery:run')
  startConnection(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(startConnectionSchema)) body: { tenantDomain?: string },
  ) {
    return this.svc.startConnection(t, user, body.tenantDomain);
  }

  @Get('connections')
  @RequirePermission('tenantdiscovery:read')
  listConnections(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser) {
    return this.svc.listConnections(t, user);
  }

  @Get('connections/:id')
  @RequirePermission('tenantdiscovery:read')
  getConnection(
    @TenantCtx() t: TenantContext,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthedUser,
  ) {
    return this.svc.getConnection(t, id, user);
  }

  /** Add the optional Microsoft Graph sign-in (read-only, M365 group lookup) to this session. */
  @Post('connections/:id/graph')
  @RequirePermission('tenantdiscovery:run')
  connectGraph(
    @TenantCtx() t: TenantContext,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthedUser,
  ) {
    return this.svc.connectGraph(t, id, user);
  }

  /** M365 group search (Shared Voicemail's groupId field) against the cache populated by the Graph sign-in. */
  @Get('groups')
  @RequirePermission('tenantdiscovery:read')
  listGroups(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(tenantGroupsQuerySchema)) q: TenantGroupsQuery,
  ) {
    return this.svc.listGroups(t, q);
  }

  /** Shared phone endpoints (Common Area Phones + phone-enabled resource accounts). */
  @Get('endpoints')
  @RequirePermission('tenantdiscovery:read')
  listEndpoints(@TenantCtx() t: TenantContext) {
    return this.svc.listEndpoints(t);
  }

  /* settings */

  @Get('settings')
  @RequirePermission('tenantdiscovery:read')
  getSettings(@TenantCtx() t: TenantContext) {
    return this.svc.getSettings(t);
  }

  /** Per-customer Discovery settings: the Teams-licence user filter and the
   * run-completion email. Send either or both fields. */
  @Patch('settings')
  @RequirePermission('tenantdiscovery:run')
  updateSettings(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(tenantDiscoverySettingsSchema)) body: TenantDiscoverySettingsInput,
  ) {
    return this.svc.updateSettings(t, user, body);
  }

  /* runs */

  @Post('runs')
  @RequirePermission('tenantdiscovery:run')
  startRun(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(tenantDiscoveryStartSchema)) body: TenantDiscoveryStartInput,
  ) {
    // body.includeDisabled is retired and ignored (disabled accounts are always read now)
    return this.svc.startRun(t, user, body.connectionId, body.scopeTypes, {
      includeUnlicensed: body.includeUnlicensed,
    });
  }

  @Get('runs')
  @RequirePermission('tenantdiscovery:read')
  listRuns(@TenantCtx() t: TenantContext) {
    return this.svc.listRuns(t);
  }

  @Get('runs/:id')
  @RequirePermission('tenantdiscovery:read')
  getRun(@TenantCtx() t: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.getRun(t, id);
  }

  /** What a given run added / changed / removed. */
  @Get('runs/:id/changes')
  @RequirePermission('tenantdiscovery:read')
  listRunChanges(
    @TenantCtx() t: TenantContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodBody(tenantObjectsQuerySchema)) q: TenantObjectsQuery,
  ) {
    return this.svc.listRunChanges(t, id, q);
  }

  /**
   * Delete every discovered object, projection and run for this customer. Same
   * permission as running a discovery - the data is a re-fetchable snapshot, not
   * authored content. Blocked while a run is in flight.
   */
  @Delete()
  @RequirePermission('tenantdiscovery:run')
  purge(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser) {
    return this.svc.purge(t, user);
  }

  /* inventory */

  @Get('summary')
  @RequirePermission('tenantdiscovery:read')
  summary(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser) {
    return this.svc.summary(t, user);
  }

  /**
   * The values in use in one column of a Discovery list (its filter's choice list), given the list's search and other filters:
   * `column-values/users?column=account_type`. Lists: users, objects (with `type`), policies, changes (with `runId`), groups.
   */
  @Get('column-values/:list')
  @RequirePermission('tenantdiscovery:read')
  columnValues(@TenantCtx() t: TenantContext, @Param('list') list: string, @Query(new ZodBody(tenantColumnValuesQuerySchema)) q: TenantColumnValuesQuery) {
    return this.svc.columnValues(t, list, q);
  }

  @Get('objects')
  @RequirePermission('tenantdiscovery:read')
  listObjects(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(tenantObjectsQuerySchema)) q: TenantObjectsQuery,
  ) {
    return this.svc.listObjects(t, q);
  }

  /**
   * The names a call flow diagram needs, by id (at most 500 a call): auto attendants, call queues, schedules, resource accounts and
   * people. `from` starts at a voice app; `follow` goes on through the voice apps it leads to. One call instead of every page of every list.
   */
  @Post('lookup')
  @HttpCode(200)
  @RequirePermission('tenantdiscovery:read')
  lookup(@TenantCtx() t: TenantContext, @Body(new ZodBody(tenantDiscoveryLookupSchema)) body: TenantDiscoveryLookupQuery) {
    return this.svc.lookup(t, body);
  }

  @Get('objects/:id')
  @RequirePermission('tenantdiscovery:read')
  getObject(@TenantCtx() t: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.getObject(t, id);
  }

  /** Change timeline for one object (before/after per run). */
  @Get('objects/:id/versions')
  @RequirePermission('tenantdiscovery:read')
  listObjectVersions(@TenantCtx() t: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.listObjectVersions(t, id);
  }

  @Get('users')
  @RequirePermission('tenantdiscovery:read')
  listUsers(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(tenantObjectsQuerySchema)) q: TenantObjectsQuery,
  ) {
    return this.svc.listUsers(t, q);
  }

  @Get('licence-report')
  @RequirePermission('tenantdiscovery:read')
  licenceReport(@TenantCtx() t: TenantContext) {
    return this.svc.licenceReport(t);
  }

  @Get('users/compare')
  @RequirePermission('tenantdiscovery:read')
  compareUsers(@TenantCtx() t: TenantContext, @Query(new ZodBody(tenantUserCompareSchema)) q: TenantUserCompareQuery) {
    return this.svc.compareUsers(t, q.a, q.b);
  }

  /**
   * Exact-UPN lookup for the Site Data add-user autofill. Anyone who can
   * write Site Data may call it (they only learn about the UPN they typed).
   */
  @Get('users/lookup')
  @RequirePermission('discovery:write')
  lookupUser(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(tenantUserLookupSchema)) q: TenantUserLookupQuery,
  ) {
    return this.svc.lookupUser(t, q.upn);
  }

  @Get('policies')
  @RequirePermission('tenantdiscovery:read')
  listPolicies(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(tenantObjectsQuerySchema)) q: TenantObjectsQuery,
  ) {
    return this.svc.listPolicies(t, q);
  }

  /** Discovered objects whose number is in a site's range, for the site card and the Discovery tabs. `siteId` narrows to one site. */
  @Get('site-suggestions')
  @RequirePermission('tenantdiscovery:read', 'discovery:write')
  siteSuggestions(@TenantCtx() t: TenantContext, @Query('siteId') siteId?: string) {
    return this.svc.getSiteSuggestions(t, siteId || undefined);
  }

  /* import into Site Data */

  @Get('import-users/preview')
  @RequirePermission('tenantdiscovery:read', 'discovery:write')
  importPreview(@TenantCtx() t: TenantContext, @Query('onlyEnterpriseVoice') ev?: string) {
    return this.svc.importPreview(t, ev !== 'false');
  }

  @Post('import-users')
  @RequirePermission('tenantdiscovery:read', 'discovery:write')
  importUsers(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(tenantUsersImportSchema)) body: TenantUsersImportInput,
  ) {
    return this.svc.importUsers(t, user, body, can(user.role, 'discovery:review'));
  }

  @Get('import-resource-accounts/preview')
  @RequirePermission('tenantdiscovery:read', 'discovery:write')
  importResourceAccountsPreview(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(tenantResourceAccountsPreviewQuerySchema)) q: TenantResourceAccountsPreviewQuery,
  ) {
    return this.svc.importResourceAccountsPreview(t, q.siteId);
  }

  @Post('import-resource-accounts')
  @RequirePermission('tenantdiscovery:read', 'discovery:write')
  importResourceAccounts(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(tenantResourceAccountsImportSchema)) body: TenantResourceAccountsImportInput,
  ) {
    return this.svc.importResourceAccounts(t, user, body, can(user.role, 'discovery:review'));
  }
}
