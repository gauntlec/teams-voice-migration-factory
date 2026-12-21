import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { comparePeopleQuerySchema, designCompareQuerySchema, type ComparePeopleQuery, type DesignCompareQuery } from '@tvmf/shared';
import { TenantCtx } from '../../auth/auth.decorators';
import type { TenantContext } from '../../common/request';
import { ZodBody } from '../../common/zod.pipe';
import { RequirePermission } from '../../rbac/require-permission.decorator';
import { TenantGuard } from '../../rbac/tenant.guard';
import { VoiceCompareService } from './voice-compare.service';

/**
 * "Compare users" from an incident and from Design & Build (docs/DISCOVERY.md, "Compare two users"). Every route needs Discovery read
 * (`tenantdiscovery:read`: engineers and Super Admins), as Compare users itself does, plus the area it is opened from.
 */
@Controller('t/:tenantId/tenant-discovery/compare')
@UseGuards(TenantGuard)
export class VoiceCompareController {
  constructor(private readonly svc: VoiceCompareService) {}

  /** The "Compare with..." picker: switched-on people only. */
  @Get('people')
  @RequirePermission('tenantdiscovery:read')
  people(@TenantCtx() t: TenantContext, @Query(new ZodBody(comparePeopleQuerySchema)) q: ComparePeopleQuery) {
    return this.svc.people(t, q);
  }

  /** The people an incident names. Whoever can open the incident and read Discovery. */
  @Get('incident/:incidentId')
  @RequirePermission('tenantdiscovery:read', 'inc:read')
  incidentPeople(@TenantCtx() t: TenantContext, @Param('incidentId', ParseUUIDPipe) incidentId: string) {
    return this.svc.incidentPeople(t, incidentId);
  }

  /** A Design & Build user or common area phone next to Teams, or next to another person. */
  @Get('design')
  @RequirePermission('tenantdiscovery:read', 'build:read')
  design(@TenantCtx() t: TenantContext, @Query(new ZodBody(designCompareQuerySchema)) q: DesignCompareQuery) {
    return this.svc.design(t, q);
  }
}
