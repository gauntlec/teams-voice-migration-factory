import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Patch, Post, Query, UploadedFile, UseGuards, UseInterceptors, ParseUUIDPipe } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  can,
  buildAutoAttendantCreateSchema,
  buildAutoAttendantPatchSchema,
  buildBulkPatchSchema,
  buildAssignSpareNumbersSchema,
  buildDriftAcceptSchema,
  VOICE_AUDIO_MAX_BYTES,
  type BuildDriftAcceptInput,
  buildCallQueueCreateSchema,
  buildCallQueuePatchSchema,
  buildCapCreateSchema,
  buildCapPatchSchema,
  buildIdentityCreateSchema,
  buildIdentityPatchSchema,
  buildImportAndLinkResourceAccountSchema,
  buildListQuerySchema,
  buildColumnValuesQuerySchema,
  type BuildColumnValuesQuery,
  buildPopulateSchema,
  buildResourceAccountConfirmSchema,
  buildSharedCallingPopulateSchema,
  buildResourceAccountCreateSchema,
  buildResourceAccountPatchSchema,
  buildResourceAccountRequestSchema,
  buildSharedCallingPolicyCreateSchema,
  buildSharedCallingPolicyPatchSchema,
  buildTemplateApplySchema,
  buildTemplateCreateSchema,
  buildTemplateListQuerySchema,
  buildTemplatePatchSchema,
  buildValidateSchema,
  buildNumberDecisionSchema,
  addFromDiscoverySchema,
  emailBuildIssuesSchema,
  type EmailBuildIssuesInput,
  buildQuickAddSchema,
  callingPolicyMapListQuerySchema,
  callingPolicySiteMapSetSchema,
  type BuildAutoAttendantCreateInput,
  type BuildAutoAttendantPatchInput,
  type BuildBulkPatchInput,
  type BuildAssignSpareNumbersInput,
  type BuildCallQueueCreateInput,
  type BuildCallQueuePatchInput,
  type BuildCapCreateInput,
  type BuildCapPatchInput,
  type BuildIdentityCreateInput,
  type BuildIdentityPatchInput,
  type BuildImportAndLinkResourceAccountInput,
  type BuildListQuery,
  type BuildPopulateInput,
  type BuildSharedCallingPopulateInput,
  type BuildResourceAccountCreateInput,
  type BuildResourceAccountPatchInput,
  type BuildResourceAccountRequestInput,
  type BuildSharedCallingPolicyCreateInput,
  type BuildSharedCallingPolicyPatchInput,
  type BuildTemplateApplyInput,
  type BuildTemplateCreateInput,
  type BuildTemplateListQuery,
  type BuildTemplatePatchInput,
  type BuildValidateInput,
  type BuildNumberDecisionInput,
  type AddFromDiscoveryInput,
  type BuildQuickAddInput,
  type CallingPolicyMapListQuery,
  type CallingPolicySiteMapSetInput,
  discoveryBulkDeleteSchema,
  type DiscoveryBulkDeleteInput,
  flowImportSchema,
  type FlowImportInput,
} from '@tvmf/shared';
import { CurrentUser, TenantCtx } from '../../auth/auth.decorators';
import type { AuthedUser, TenantContext } from '../../common/request';
import { ZodBody } from '../../common/zod.pipe';
import { RequirePermission } from '../../rbac/require-permission.decorator';
import { TenantGuard } from '../../rbac/tenant.guard';
import { BuildIssuesEmailService } from './build-issues-email.service';
import { BUILD_BULK_DELETE_TABLES, BuildService, type BuildBulkDeleteKind } from './build.service';
import { ServiceRequestLinkInterceptor } from './service-request-link.interceptor';

/**
 * Design & Build - target configuration for Users, Common Area Phones and
 * Resource Accounts, organised per site (same shape as Site Data).
 * Replaces the ATTC build workbook: [VRP]/[DOP]/... target columns are the
 * write side here, `G-*` live-comparison columns are the computed
 * `validation` field (see BuildValidationService), `S-*` status columns are
 * `status`/`errors` + the deployment_changes audit trail.
 */
@Controller('t/:tenantId/build')
@UseGuards(TenantGuard)
// Links rows made on a service request's Design tab to that request.
@UseInterceptors(ServiceRequestLinkInterceptor)
export class BuildController {
  constructor(
    private readonly svc: BuildService,
    private readonly issuesEmail: BuildIssuesEmailService,
  ) {}

  /** Copy the ticked auto attendants or call queues (or every one on a site) back to Site Data's Call flows - see BuildService.copyToSiteData. */
  @Post(':kind/copy-to-site-data')
  @RequirePermission('build:write')
  copyToSiteData(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('kind') kind: string,
    @Body(new ZodBody(discoveryBulkDeleteSchema)) body: DiscoveryBulkDeleteInput,
  ) {
    if (kind !== 'auto-attendants' && kind !== 'call-queues') throw new NotFoundException('Only auto attendants and call queues can be copied to Site Data.');
    return this.svc.copyToSiteData(t, user, kind, body);
  }

  /** Delete the ticked rows of one Design & Build list, or every one on a site - see BuildService.bulkDelete. */
  @Post(':kind/bulk-delete')
  @RequirePermission('build:write')
  bulkDelete(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('kind') kind: string,
    @Body(new ZodBody(discoveryBulkDeleteSchema)) body: DiscoveryBulkDeleteInput,
  ) {
    if (!Object.hasOwn(BUILD_BULK_DELETE_TABLES, kind)) throw new NotFoundException('Nothing to delete here.');
    return this.svc.bulkDelete(t, user, kind as BuildBulkDeleteKind, body);
  }

  @Get('summary')
  @RequirePermission('build:read')
  siteRollup(@TenantCtx() t: TenantContext) {
    return this.svc.siteRollup(t);
  }

  /** The values in use in one column of a list (its filter's choice list): `column-values/users?siteId=&column=number_type`. */
  @Get('column-values/:list')
  @RequirePermission('build:read')
  columnValues(@TenantCtx() t: TenantContext, @Param('list') list: string, @Query(new ZodBody(buildColumnValuesQuerySchema)) q: BuildColumnValuesQuery) {
    return this.svc.columnValues(t, list, q);
  }

  /* users */

  @Get('users')
  @RequirePermission('build:read')
  listUsers(@TenantCtx() t: TenantContext, @Query(new ZodBody(buildListQuerySchema)) q: BuildListQuery) {
    return this.svc.listUsers(t, q);
  }
  @Get('users/:id')
  @RequirePermission('build:read')
  getUser(@TenantCtx() t: TenantContext, @Param('id') id: string) {
    return this.svc.getUser(t, id);
  }
  @Post('users')
  @RequirePermission('build:write')
  createUser(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildIdentityCreateSchema)) body: BuildIdentityCreateInput,
  ) {
    return this.svc.createUser(t, user, body);
  }
  @Patch('users/bulk')
  @RequirePermission('build:write')
  bulkUpdateUsers(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildBulkPatchSchema)) body: BuildBulkPatchInput,
  ) {
    return this.svc.bulkUpdateUsers(t, user, body);
  }
  /** Bulk edit, "Give each ticked user a spare number from the site's ranges" - see BuildService.assignSpareNumbers. */
  @Post('users/assign-spare-numbers')
  @RequirePermission('build:write')
  assignSpareNumbersToUsers(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildAssignSpareNumbersSchema)) body: BuildAssignSpareNumbersInput,
  ) {
    return this.svc.assignSpareNumbersToUsers(t, user, body);
  }
  @Patch('users/:id')
  @RequirePermission('build:write')
  updateUser(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(buildIdentityPatchSchema)) body: BuildIdentityPatchInput,
  ) {
    return this.svc.updateUser(t, user, id, body);
  }
  @Delete('users/:id')
  @RequirePermission('build:write')
  deleteUser(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteUser(t, user, id);
  }
  @Post('users/import-voice-settings')
  @RequirePermission('build:write')
  importUserVoiceSettings(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(buildPopulateSchema)) body: BuildPopulateInput) {
    return this.svc.importVoiceSettings(t, user, 'users', body.site_id);
  }
  @Post('caps/import-voice-settings')
  @RequirePermission('build:write')
  importCapVoiceSettings(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(buildPopulateSchema)) body: BuildPopulateInput) {
    return this.svc.importVoiceSettings(t, user, 'caps', body.site_id);
  }
  @Post('users/populate')
  @RequirePermission('build:write')
  populateUsers(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildPopulateSchema)) body: BuildPopulateInput,
  ) {
    return this.svc.populateUsers(t, user, body.site_id);
  }

  /* common area phones */

  @Get('caps')
  @RequirePermission('build:read')
  listCaps(@TenantCtx() t: TenantContext, @Query(new ZodBody(buildListQuerySchema)) q: BuildListQuery) {
    return this.svc.listCaps(t, q);
  }
  @Get('caps/:id')
  @RequirePermission('build:read')
  getCap(@TenantCtx() t: TenantContext, @Param('id') id: string) {
    return this.svc.getCap(t, id);
  }
  @Post('caps')
  @RequirePermission('build:write')
  createCap(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildCapCreateSchema)) body: BuildCapCreateInput,
  ) {
    return this.svc.createCap(t, user, body);
  }
  @Patch('caps/bulk')
  @RequirePermission('build:write')
  bulkUpdateCaps(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildBulkPatchSchema)) body: BuildBulkPatchInput,
  ) {
    return this.svc.bulkUpdateCaps(t, user, body);
  }
  @Post('caps/assign-spare-numbers')
  @RequirePermission('build:write')
  assignSpareNumbersToCaps(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildAssignSpareNumbersSchema)) body: BuildAssignSpareNumbersInput,
  ) {
    return this.svc.assignSpareNumbersToCaps(t, user, body);
  }
  @Patch('caps/:id')
  @RequirePermission('build:write')
  updateCap(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(buildCapPatchSchema)) body: BuildCapPatchInput,
  ) {
    return this.svc.updateCap(t, user, id, body);
  }
  @Delete('caps/:id')
  @RequirePermission('build:write')
  deleteCap(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteCap(t, user, id);
  }
  @Post('caps/populate')
  @RequirePermission('build:write')
  populateCaps(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildPopulateSchema)) body: BuildPopulateInput,
  ) {
    return this.svc.populateCaps(t, user, body.site_id);
  }

  /* resource accounts */

  @Get('resource-accounts')
  @RequirePermission('build:read')
  listResourceAccounts(@TenantCtx() t: TenantContext, @Query(new ZodBody(buildListQuerySchema)) q: BuildListQuery) {
    return this.svc.listResourceAccounts(t, q);
  }
  @Get('resource-accounts/:id')
  @RequirePermission('build:read')
  getResourceAccount(@TenantCtx() t: TenantContext, @Param('id') id: string) {
    return this.svc.getResourceAccount(t, id);
  }
  @Post('resource-accounts')
  @RequirePermission('build:write')
  createResourceAccount(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildResourceAccountCreateSchema)) body: BuildResourceAccountCreateInput,
  ) {
    return this.svc.createResourceAccount(t, user, body);
  }
  @Patch('resource-accounts/:id')
  @RequirePermission('build:write')
  updateResourceAccount(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(buildResourceAccountPatchSchema)) body: BuildResourceAccountPatchInput,
  ) {
    return this.svc.updateResourceAccount(t, user, id, body);
  }
  @Delete('resource-accounts/:id')
  @RequirePermission('build:write')
  deleteResourceAccount(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteResourceAccount(t, user, id);
  }
  @Post('resource-accounts/populate')
  @RequirePermission('build:write')
  populateResourceAccounts(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildPopulateSchema)) body: BuildPopulateInput,
  ) {
    return this.svc.populateAll(t, user, body.site_id);
  }
  /** Confirm resource accounts brought in from Site Data as designed (all the site's, or `ids`). */
  @Post('resource-accounts/confirm')
  @HttpCode(200)
  @RequirePermission('build:write')
  confirmResourceAccounts(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(buildResourceAccountConfirmSchema)) body: { site_id: string; ids?: string[] }) {
    return this.svc.confirmResourceAccounts(t, user, body.site_id, body.ids);
  }
  @Post('resource-accounts/import-and-link')
  @RequirePermission('build:write')
  importAndLinkResourceAccount(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildImportAndLinkResourceAccountSchema)) body: BuildImportAndLinkResourceAccountInput,
  ) {
    return this.svc.importAndLinkResourceAccount(t, user, body.object_id, body.site_id, can(user.role, 'discovery:review'));
  }
  @Post('resource-accounts/request-document')
  @RequirePermission('build:write')
  generateResourceAccountRequestDocument(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildResourceAccountRequestSchema)) body: BuildResourceAccountRequestInput,
  ) {
    return this.svc.generateResourceAccountRequestDocument(t, user, body.site_id, body.rowIds);
  }

  /* shared calling policies */

  @Get('shared-calling-policies')
  @RequirePermission('build:read')
  listSharedCallingPolicies(@TenantCtx() t: TenantContext, @Query(new ZodBody(buildListQuerySchema)) q: BuildListQuery) {
    return this.svc.listSharedCallingPolicies(t, q);
  }
  /** The Shared Calling policies Discovery read from Teams, for the Populate dialog (Global left out). */
  @Get('shared-calling-policies/live')
  @RequirePermission('build:read')
  liveSharedCallingPolicies(@TenantCtx() t: TenantContext, @Query('siteId', ParseUUIDPipe) siteId: string) {
    return this.svc.liveSharedCallingPolicies(t, siteId);
  }
  @Post('shared-calling-policies/populate')
  @RequirePermission('build:write')
  populateSharedCallingPolicies(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(buildSharedCallingPopulateSchema)) body: BuildSharedCallingPopulateInput) {
    return this.svc.populateSharedCallingPolicies(t, user, body);
  }
  @Get('shared-calling-policies/:id')
  @RequirePermission('build:read')
  getSharedCallingPolicy(@TenantCtx() t: TenantContext, @Param('id') id: string) {
    return this.svc.getSharedCallingPolicy(t, id);
  }
  @Post('shared-calling-policies')
  @RequirePermission('build:write')
  createSharedCallingPolicy(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildSharedCallingPolicyCreateSchema)) body: BuildSharedCallingPolicyCreateInput,
  ) {
    return this.svc.createSharedCallingPolicy(t, user, body);
  }
  @Patch('shared-calling-policies/:id')
  @RequirePermission('build:write')
  updateSharedCallingPolicy(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(buildSharedCallingPolicyPatchSchema)) body: BuildSharedCallingPolicyPatchInput,
  ) {
    return this.svc.updateSharedCallingPolicy(t, user, id, body);
  }
  @Delete('shared-calling-policies/:id')
  @RequirePermission('build:write')
  deleteSharedCallingPolicy(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteSharedCallingPolicy(t, user, id);
  }

  /* call queues */

  @Get('call-queues')
  @RequirePermission('build:read')
  listCallQueues(@TenantCtx() t: TenantContext, @Query(new ZodBody(buildListQuerySchema)) q: BuildListQuery) {
    return this.svc.listCallQueues(t, q);
  }
  @Get('call-queues/:id')
  @RequirePermission('build:read')
  getCallQueue(@TenantCtx() t: TenantContext, @Param('id') id: string) {
    return this.svc.getCallQueue(t, id);
  }
  @Post('call-queues')
  @RequirePermission('build:write')
  createCallQueue(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildCallQueueCreateSchema)) body: BuildCallQueueCreateInput,
  ) {
    return this.svc.createCallQueue(t, user, body);
  }
  @Patch('call-queues/:id')
  @RequirePermission('build:write')
  updateCallQueue(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(buildCallQueuePatchSchema)) body: BuildCallQueuePatchInput,
  ) {
    return this.svc.updateCallQueue(t, user, id, body);
  }
  @Delete('call-queues/:id')
  @RequirePermission('build:write')
  deleteCallQueue(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteCallQueue(t, user, id);
  }

  /* auto attendants */

  @Get('auto-attendants')
  @RequirePermission('build:read')
  listAutoAttendants(@TenantCtx() t: TenantContext, @Query(new ZodBody(buildListQuerySchema)) q: BuildListQuery) {
    return this.svc.listAutoAttendants(t, q);
  }
  @Get('auto-attendants/:id')
  @RequirePermission('build:read')
  getAutoAttendant(@TenantCtx() t: TenantContext, @Param('id') id: string) {
    return this.svc.getAutoAttendant(t, id);
  }
  @Post('auto-attendants')
  @RequirePermission('build:write')
  createAutoAttendant(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildAutoAttendantCreateSchema)) body: BuildAutoAttendantCreateInput,
  ) {
    return this.svc.createAutoAttendant(t, user, body);
  }
  @Patch('auto-attendants/:id')
  @RequirePermission('build:write')
  updateAutoAttendant(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(buildAutoAttendantPatchSchema)) body: BuildAutoAttendantPatchInput,
  ) {
    return this.svc.updateAutoAttendant(t, user, id, body);
  }
  @Delete('auto-attendants/:id')
  @RequirePermission('build:write')
  deleteAutoAttendant(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteAutoAttendant(t, user, id);
  }

  /** An audio prompt for a call queue redirect (stored in the database, imported to Teams by the worker when deployed). */
  @Post('audio-files')
  @RequirePermission('build:write')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: VOICE_AUDIO_MAX_BYTES } }))
  uploadAudio(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @UploadedFile() file: Express.Multer.File) {
    return this.svc.uploadAudioFile(t, user, file);
  }

  @Post('drift/accept')
  @RequirePermission('build:write')
  acceptDrift(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(buildDriftAcceptSchema)) body: BuildDriftAcceptInput) {
    return this.svc.acceptDrift(t, user, body);
  }

  @Post('auto-attendants/:id/refresh')
  @RequirePermission('build:write')
  refreshAutoAttendant(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.refreshVoiceAppFromLive(t, user, 'auto_attendant', id);
  }
  @Post('call-queues/:id/refresh')
  @RequirePermission('build:write')
  refreshCallQueue(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.refreshVoiceAppFromLive(t, user, 'call_queue', id);
  }
  /** Refresh all voice apps on this site: every auto attendant and call queue made from a discovered voice app, from the last Discovery sync. */
  @Post('voice-apps/refresh')
  @RequirePermission('build:write')
  refreshSiteVoiceApps(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(buildPopulateSchema)) body: BuildPopulateInput) {
    return this.svc.refreshSiteVoiceApps(t, user, body.site_id);
  }

  /** What each auto attendant and call queue of a site needs (its queues, voicemail groups and resource accounts) and whether each is in Teams. */
  @Get('voice-apps/needs')
  @RequirePermission('build:read')
  voiceAppNeeds(@TenantCtx() t: TenantContext, @Query('siteId', new ParseUUIDPipe()) siteId: string) {
    return this.svc.voiceAppNeeds(t, siteId);
  }

  /* wizard import - Site Data's Call flows tab, "Import to Design & Build" */

  @Post('flows/:id/import')
  @RequirePermission('build:write')
  importFlowWizard(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string, @Body(new ZodBody(flowImportSchema)) body: FlowImportInput) {
    return this.svc.importFlowWizard(t, user, id, { confirmed: body?.confirm === true });
  }

  /* validate */

  @Post('add-from-discovery')
  @RequirePermission('build:write', 'discovery:write', 'tenantdiscovery:read')
  addFromDiscovery(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(addFromDiscoverySchema)) body: AddFromDiscoveryInput) {
    return this.svc.addFromDiscovery(t, user, body);
  }

  @Post('users/quick-add')
  @RequirePermission('build:write')
  quickAddUsers(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(buildQuickAddSchema)) body: BuildQuickAddInput) {
    return this.svc.quickAddUsers(t, user, body.site_id, body.upns);
  }

  @Post('caps/quick-add')
  @RequirePermission('build:write')
  quickAddCaps(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(buildQuickAddSchema)) body: BuildQuickAddInput) {
    return this.svc.quickAddCaps(t, user, body.site_id, body.upns);
  }

  @Post(':kind/:id/number-decision')
  @RequirePermission('build:write')
  decideNumberChange(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('kind') kind: string,
    @Param('id') id: string,
    @Body(new ZodBody(buildNumberDecisionSchema)) body: BuildNumberDecisionInput,
  ) {
    if (kind !== 'users' && kind !== 'caps') throw new NotFoundException();
    return this.svc.decideNumberChange(t, user, kind === 'users' ? 'build_users' : 'build_caps', id, body.decision);
  }

  @Get('issues')
  @RequirePermission('build:read')
  siteIssues(@TenantCtx() t: TenantContext, @Query('siteId') siteId: string) {
    return this.svc.siteIssues(t, siteId);
  }

  /** The site contacts an issues email would go to. */
  @Get('issues/recipients')
  @RequirePermission('build:write')
  issueRecipients(@TenantCtx() t: TenantContext, @Query('siteId') siteId: string) {
    return this.issuesEmail.recipients(t, siteId);
  }

  /** Email the picked issues to the site's contacts. */
  @Post('issues/email')
  @RequirePermission('build:write')
  emailIssues(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Body(new ZodBody(emailBuildIssuesSchema)) body: EmailBuildIssuesInput) {
    return this.issuesEmail.send(t, user, body);
  }

  @Post('validate')
  @RequirePermission('build:write')
  validateSite(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildValidateSchema)) body: BuildValidateInput,
  ) {
    return this.svc.validateSite(t, user, body.site_id, body.live ?? true);
  }

  /**
   * Wipe every Users/CAPs/Resource accounts row for a site so it can be
   * Populated from Site Data again from scratch. Doesn't touch Data
   * Collection or the customer tenant - only this site's build_* rows.
   */
  @Post('reset')
  @RequirePermission('build:write')
  resetSite(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildPopulateSchema)) body: BuildPopulateInput,
  ) {
    return this.svc.resetSite(t, user, body.site_id);
  }

  /* calling-policy site map */

  @Get('calling-policy-map')
  @RequirePermission('build:write')
  listCallingPolicyMap(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(callingPolicyMapListQuerySchema)) q: CallingPolicyMapListQuery,
  ) {
    return this.svc.listCallingPolicyMap(t, q.siteId);
  }
  @Post('calling-policy-map')
  @RequirePermission('build:write')
  setCallingPolicyMap(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(callingPolicySiteMapSetSchema)) body: CallingPolicySiteMapSetInput,
  ) {
    return this.svc.setCallingPolicyMap(t, user, body);
  }
  @Delete('calling-policy-map/:id')
  @RequirePermission('build:write')
  deleteCallingPolicyMap(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteCallingPolicyMap(t, user, id);
  }

  /* templates */

  @Get('templates')
  @RequirePermission('build:write')
  listTemplates(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(buildTemplateListQuerySchema)) q: BuildTemplateListQuery,
  ) {
    return this.svc.listTemplates(t, q.siteId, q.kind);
  }
  @Post('templates')
  @RequirePermission('build:write')
  createTemplate(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Body(new ZodBody(buildTemplateCreateSchema)) body: BuildTemplateCreateInput,
  ) {
    return this.svc.createTemplate(t, user, body);
  }
  @Patch('templates/:id')
  @RequirePermission('build:write')
  updateTemplate(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(buildTemplatePatchSchema)) body: BuildTemplatePatchInput,
  ) {
    return this.svc.updateTemplate(t, user, id, body);
  }
  @Delete('templates/:id')
  @RequirePermission('build:write')
  deleteTemplate(@TenantCtx() t: TenantContext, @CurrentUser() user: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteTemplate(t, user, id);
  }
  @Post('templates/:id/apply')
  @RequirePermission('build:write')
  applyTemplate(
    @TenantCtx() t: TenantContext,
    @CurrentUser() user: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(buildTemplateApplySchema)) body: BuildTemplateApplyInput,
  ) {
    return this.svc.applyTemplate(t, user, id, body.ids);
  }
}
