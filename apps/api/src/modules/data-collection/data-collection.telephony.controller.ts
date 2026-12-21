import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import {
  callingPolicySchema,
  can,
  capsImportSchema,
  type CapsImportInput,
  discoveryBulkDeleteSchema,
  discoveryCapBulkPatchSchema,
  type DiscoveryBulkDeleteInput,
  discoveryCapSchema,
  discoveryListQuerySchema,
  discoveryColumnValuesQuerySchema,
  type DiscoveryColumnValuesQuery,
  discoveryNumberRangeSchema,
  numberRangesImportSchema,
  numberRangesBulkUpdateSchema,
  type NumberRangesBulkUpdateInput,
  discoveryResourceAccountSchema,
  discoveryVoiceAppSchema,
  discoveryUserBulkPatchSchema,
  discoveryUserSchema,
  numberReserveSchema,
  numberParkSchema,
  numberEndCooloffSchema,
  numberPolicyPatchSchema,
  type NumberEndCooloffInput,
  type NumberPolicyPatchInput,
  relinkUsersSchema,
  resourceAccountNumberSchema,
  saveVisualCallFlowSchema,
  type SaveVisualCallFlowInput,
  updateVisualCallFlowSchema,
  type UpdateVisualCallFlowInput,
  usersImportSchema,
  type CallingPolicyInput,
  type DiscoveryCapBulkPatchInput,
  type DiscoveryCapInput,
  type DiscoveryListQuery,
  type DiscoveryNumberRangeInput,
  type NumberRangesImportInput,
  type DiscoveryResourceAccountInput,
  type DiscoveryVoiceAppInput,
  type DiscoveryUserBulkPatchInput,
  type DiscoveryUserInput,
  type RelinkUsersInput,
  type UsersImportInput,
} from '@tvmf/shared';
import { CurrentUser, TenantCtx } from '../../auth/auth.decorators';
import type { AuthedUser, TenantContext } from '../../common/request';
import { ZodBody } from '../../common/zod.pipe';
import { RequirePermission } from '../../rbac/require-permission.decorator';
import { TenantGuard } from '../../rbac/tenant.guard';
import { TelephonyService } from './data-collection.telephony.service';

@Controller('t/:tenantId/discovery')
@UseGuards(TenantGuard)
export class TelephonyController {
  constructor(private readonly svc: TelephonyService) {}

  private review(u: AuthedUser) {
    return can(u.role, 'discovery:review');
  }

  /* --------------------- paginated list reads --------------------- */

  /** Existing UPNs and this site's free numbers, read fresh for the user-import preview. */
  @Get('users/import-context')
  @RequirePermission('discovery:write')
  userImportContext(@TenantCtx() t: TenantContext, @Query('siteId') siteId?: string) {
    return this.svc.userImportContext(t, siteId ?? '');
  }

  /** Common area phones already in Site Data and this site's free numbers, read fresh for the CAP import preview. */
  @Get('caps/import-context')
  @RequirePermission('discovery:write')
  capImportContext(@TenantCtx() t: TenantContext, @Query('siteId') siteId?: string) {
    return this.svc.capImportContext(t, siteId ?? '');
  }

  /** The values in use in one column of a list (its filter's choice list): `column-values/users?siteId=&column=calling_policy_id`. */
  @Get('column-values/:list')
  @RequirePermission('discovery:read')
  columnValues(
    @TenantCtx() t: TenantContext,
    @Param('list') list: string,
    @Query(new ZodBody(discoveryColumnValuesQuerySchema)) q: DiscoveryColumnValuesQuery,
  ) {
    return this.svc.columnValues(t, list, q);
  }

  @Get('users')
  @RequirePermission('discovery:read')
  listUsers(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(discoveryListQuerySchema)) q: DiscoveryListQuery,
  ) {
    return this.svc.listUsers(t, q);
  }

  @Get('caps')
  @RequirePermission('discovery:read')
  listCaps(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(discoveryListQuerySchema)) q: DiscoveryListQuery,
  ) {
    return this.svc.listCaps(t, q);
  }

  @Get('voice-apps')
  @RequirePermission('discovery:read')
  listVoiceApps(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(discoveryListQuerySchema)) q: DiscoveryListQuery,
  ) {
    return this.svc.listVoiceApps(t, q);
  }

  @Get('resource-accounts')
  @RequirePermission('discovery:read')
  listRas(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(discoveryListQuerySchema)) q: DiscoveryListQuery,
  ) {
    return this.svc.listResourceAccounts(t, q);
  }

  @Get('number-ranges')
  @RequirePermission('discovery:read')
  listRanges(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(discoveryListQuerySchema)) q: DiscoveryListQuery,
  ) {
    return this.svc.listRanges(t, q);
  }

  @Get('numbers')
  @RequirePermission('discovery:read')
  listNumbers(
    @TenantCtx() t: TenantContext,
    @Query(new ZodBody(discoveryListQuerySchema)) q: DiscoveryListQuery,
  ) {
    return this.svc.listNumbers(t, q);
  }

  /** e164 -> sitecode for every number in the tenant, so an import preview can
   * tell "belongs to a different site" apart from "not in inventory anywhere". */
  @Get('numbers/site-map')
  @RequirePermission('discovery:read')
  listNumberSiteMap(@TenantCtx() t: TenantContext) {
    return this.svc.listNumberSiteMap(t);
  }

  /* ----------------------- calling policies ----------------------- */

  @Post('calling-policies')
  @RequirePermission('discovery:write')
  addPolicy(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(callingPolicySchema)) body: CallingPolicyInput,
  ) {
    return this.svc.addCallingPolicy(t, u, body, this.review(u));
  }

  @Patch('calling-policies/:id')
  @RequirePermission('discovery:write')
  updatePolicy(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(callingPolicySchema.partial())) body: Partial<CallingPolicyInput>,
  ) {
    return this.svc.updateCallingPolicy(t, u, id, body, this.review(u));
  }

  @Delete('calling-policies/:id')
  @RequirePermission('discovery:write')
  deletePolicy(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteCallingPolicy(t, u, id, this.review(u));
  }

  /* ------------------------- number ranges ------------------------- */

  @Post('number-ranges')
  @RequirePermission('discovery:write')
  addRange(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(discoveryNumberRangeSchema)) body: DiscoveryNumberRangeInput,
  ) {
    return this.svc.addRange(t, u, body, this.review(u));
  }

  /** Bulk-create ranges for a site from parsed spreadsheet rows (DID-START, DID-END). */
  @Post('number-ranges/import')
  @RequirePermission('discovery:write')
  importRanges(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(numberRangesImportSchema)) body: NumberRangesImportInput,
  ) {
    return this.svc.importRanges(t, u, body, this.review(u));
  }

  /** The same change to several ranges (Number transition, carrier, new carrier); each is checked as editing it alone would be. */
  @Post('number-ranges/bulk-update')
  @HttpCode(200)
  @RequirePermission('discovery:write')
  bulkUpdateRanges(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Body(new ZodBody(numberRangesBulkUpdateSchema)) body: NumberRangesBulkUpdateInput) {
    return this.svc.bulkUpdateRanges(t, u, body, this.review(u));
  }

  @Patch('number-ranges/:id')
  @RequirePermission('discovery:write')
  updateRange(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(discoveryNumberRangeSchema.partial())) body: Partial<DiscoveryNumberRangeInput>,
  ) {
    return this.svc.updateRange(t, u, id, body, this.review(u));
  }

  @Delete('number-ranges/:id')
  @RequirePermission('discovery:write')
  deleteRange(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteRange(t, u, id, this.review(u));
  }

  @Post('numbers/:id/end-cooloff')
  @RequirePermission('discovery:write')
  endNumberCooloff(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(numberEndCooloffSchema)) body: NumberEndCooloffInput,
  ) {
    return this.svc.endNumberCooloff(t, u, id, body.reason);
  }

  @Get('number-policy')
  @RequirePermission('discovery:read')
  numberPolicy(@TenantCtx() t: TenantContext) {
    return this.svc.numberPolicy(t);
  }

  @Patch('number-policy')
  @RequirePermission('discovery:write')
  updateNumberPolicy(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Body(new ZodBody(numberPolicyPatchSchema)) body: NumberPolicyPatchInput) {
    return this.svc.updateNumberPolicy(t, u, body.cooloff_days);
  }

  @Patch('numbers/:id/reserve')
  @RequirePermission('discovery:write')
  reserveNumber(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(numberReserveSchema)) body: { reserved: boolean },
  ) {
    return this.svc.reserveNumber(t, u, id, body.reserved, this.review(u));
  }

  /** Park or unpark: project managers and engineers only, and only while the site is in project mode (number-parking.ts). */
  @Patch('numbers/:id/park')
  @RequirePermission('discovery:review')
  parkNumber(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(numberParkSchema)) body: { parked: boolean },
  ) {
    return this.svc.parkNumber(t, u, id, body.parked);
  }

  /* ----------------------------- users ----------------------------- */

  @Post('users')
  @RequirePermission('discovery:write')
  addUser(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(discoveryUserSchema)) body: DiscoveryUserInput,
  ) {
    return this.svc.addUser(t, u, body, this.review(u));
  }

  /** Select many users, set a handful of fields once, apply to all of them. */
  @Patch('users/bulk')
  @RequirePermission('discovery:write')
  bulkUpdateUsers(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(discoveryUserBulkPatchSchema)) body: DiscoveryUserBulkPatchInput,
  ) {
    return this.svc.bulkUpdateUsers(t, u, body, this.review(u));
  }

  @Patch('users/:id')
  @RequirePermission('discovery:write')
  updateUser(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(discoveryUserSchema.partial())) body: Partial<DiscoveryUserInput>,
  ) {
    return this.svc.updateUser(t, u, id, body, this.review(u));
  }

  /** Delete the ticked rows, or every one on a site - see TelephonyService.bulkDelete. */
  @Post('users/bulk-delete')
  @RequirePermission('discovery:write')
  bulkDeleteUser(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(discoveryBulkDeleteSchema)) body: DiscoveryBulkDeleteInput,
  ) {
    return this.svc.bulkDelete(t, u, 'user', body, this.review(u));
  }

  @Delete('users/:id')
  @RequirePermission('discovery:write')
  deleteUser(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteUser(t, u, id, this.review(u));
  }

  /** Link every unlinked user for a site to the tenant user with the same UPN. */
  @Post('users/relink')
  @RequirePermission('discovery:write')
  relinkUsers(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(relinkUsersSchema)) body: RelinkUsersInput,
  ) {
    return this.svc.relinkUsers(t, u, body.site_id, this.review(u));
  }

  /** Bulk-create users for a site from parsed spreadsheet rows. */
  @Post('users/import')
  @RequirePermission('discovery:write')
  importUsers(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(usersImportSchema)) body: UsersImportInput,
  ) {
    return this.svc.importUsers(t, u, body.site_id, body.rows, this.review(u));
  }

  /* ------------------------------ caps ------------------------------ */

  @Post('caps')
  @RequirePermission('discovery:write')
  addCap(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(discoveryCapSchema)) body: DiscoveryCapInput,
  ) {
    return this.svc.addCap(t, u, body, this.review(u));
  }

  /** Link every unlinked common area phone for a site that has a UPN to the tenant account with that UPN. */
  @Post('caps/relink')
  @RequirePermission('discovery:write')
  relinkCaps(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(relinkUsersSchema)) body: RelinkUsersInput,
  ) {
    return this.svc.relinkCaps(t, u, body.site_id, this.review(u));
  }

  /** Bulk-create common area phones for a site from parsed spreadsheet rows. */
  @Post('caps/import')
  @RequirePermission('discovery:write')
  importCaps(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(capsImportSchema)) body: CapsImportInput,
  ) {
    return this.svc.importCaps(t, u, body.site_id, body.rows, this.review(u));
  }

  /** Select many CAPs, set a handful of fields once, apply to all of them. */
  @Patch('caps/bulk')
  @RequirePermission('discovery:write')
  bulkUpdateCaps(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(discoveryCapBulkPatchSchema)) body: DiscoveryCapBulkPatchInput,
  ) {
    return this.svc.bulkUpdateCaps(t, u, body, this.review(u));
  }

  @Patch('caps/:id')
  @RequirePermission('discovery:write')
  updateCap(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(discoveryCapSchema.partial())) body: Partial<DiscoveryCapInput>,
  ) {
    return this.svc.updateCap(t, u, id, body, this.review(u));
  }

  /** Delete the ticked rows, or every one on a site - see TelephonyService.bulkDelete. */
  @Post('caps/bulk-delete')
  @RequirePermission('discovery:write')
  bulkDeleteCap(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(discoveryBulkDeleteSchema)) body: DiscoveryBulkDeleteInput,
  ) {
    return this.svc.bulkDelete(t, u, 'cap', body, this.review(u));
  }

  @Delete('caps/:id')
  @RequirePermission('discovery:write')
  deleteCap(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteCap(t, u, id, this.review(u));
  }

  /* ---------------------------- voice apps ---------------------------- */

  @Post('voice-apps')
  @RequirePermission('discovery:write')
  addVoiceApp(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Body(new ZodBody(discoveryVoiceAppSchema)) body: DiscoveryVoiceAppInput) {
    return this.svc.addVoiceApp(t, u, body, this.review(u));
  }

  @Patch('voice-apps/:id')
  @RequirePermission('discovery:write')
  updateVoiceApp(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(discoveryVoiceAppSchema.partial())) body: Partial<DiscoveryVoiceAppInput>,
  ) {
    return this.svc.updateVoiceApp(t, u, id, body, this.review(u));
  }

  @Post('voice-apps/bulk-delete')
  @RequirePermission('discovery:write')
  bulkDeleteVoiceApp(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Body(new ZodBody(discoveryBulkDeleteSchema)) body: DiscoveryBulkDeleteInput) {
    return this.svc.bulkDelete(t, u, 'voice_app', body, this.review(u));
  }

  @Delete('voice-apps/:id')
  @RequirePermission('discovery:write')
  deleteVoiceApp(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteVoiceApp(t, u, id, this.review(u));
  }

  /* ----------------------- Call Flows (preview) ----------------------- */

  /** A call flow made in Call Flows (preview): its number, auto attendant and call queues saved in one go (docs/CALL-FLOWS-WIZARD.md). */
  @Post('call-flows')
  @RequirePermission('discovery:write')
  saveVisualCallFlow(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Body(new ZodBody(saveVisualCallFlowSchema)) body: SaveVisualCallFlowInput) {
    return this.svc.saveVisualCallFlow(t, u, body, this.review(u));
  }

  /** A call flow made in Call Flows (preview), changed there: its captures updated in place (docs/CALL-FLOWS-WIZARD.md step 4). */
  @Put('call-flows/:id')
  @RequirePermission('discovery:write')
  updateVisualCallFlow(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Param('id') id: string, @Body(new ZodBody(updateVisualCallFlowSchema)) body: UpdateVisualCallFlowInput) {
    return this.svc.updateVisualCallFlow(t, u, id, body, this.review(u));
  }

  /* ----------------------- resource accounts ----------------------- */

  @Post('resource-accounts')
  @RequirePermission('discovery:write')
  addRa(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(discoveryResourceAccountSchema)) body: DiscoveryResourceAccountInput,
  ) {
    return this.svc.addResourceAccount(t, u, body, this.review(u));
  }

  @Patch('resource-accounts/:id')
  @RequirePermission('discovery:write')
  updateRa(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(discoveryResourceAccountSchema.partial())) body: Partial<DiscoveryResourceAccountInput>,
  ) {
    return this.svc.updateResourceAccount(t, u, id, body, this.review(u));
  }

  /** Delete the ticked rows, or every one on a site - see TelephonyService.bulkDelete. */
  @Post('resource-accounts/bulk-delete')
  @RequirePermission('discovery:write')
  bulkDeleteResourceAccount(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Body(new ZodBody(discoveryBulkDeleteSchema)) body: DiscoveryBulkDeleteInput,
  ) {
    return this.svc.bulkDelete(t, u, 'resource_account', body, this.review(u));
  }

  @Delete('resource-accounts/:id')
  @RequirePermission('discovery:write')
  deleteRa(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteResourceAccount(t, u, id, this.review(u));
  }

  @Post('resource-accounts/:id/numbers')
  @RequirePermission('discovery:write')
  attachRaNumber(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ZodBody(resourceAccountNumberSchema)) body: { phone_number_id: string },
  ) {
    return this.svc.attachRaNumber(t, u, id, body.phone_number_id, this.review(u));
  }

  @Delete('resource-accounts/:id/numbers/:numberId')
  @RequirePermission('discovery:write')
  detachRaNumber(
    @TenantCtx() t: TenantContext,
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Param('numberId') numberId: string,
  ) {
    return this.svc.detachRaNumber(t, u, id, numberId, this.review(u));
  }
}
