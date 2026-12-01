import { Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { E911_COLLECT_KINDS, e911CollectSchemas, type E911CollectKind } from '@tvmf/shared';
import { CurrentUser, TenantCtx } from '../../auth/auth.decorators';
import type { AuthedUser, TenantContext } from '../../common/request';
import { ZodBody } from '../../common/zod.pipe';
import { RequirePermission } from '../../rbac/require-permission.decorator';
import { TenantGuard } from '../../rbac/tenant.guard';
import { E911CollectService } from './e911-collect.service';

function kindOf(v: string): E911CollectKind {
  if (!(E911_COLLECT_KINDS as readonly string[]).includes(v)) throw new NotFoundException('no such E911 list');
  return v as E911CollectKind;
}

const siteQuery = z.object({ siteId: z.guid() }).passthrough();

/**
 * Site Data's Emergency locations lists (docs/E911-LOCATIONS.md, C1): /e911/places, /e911/wifi_access_points, /e911/switches,
 * /e911/switch_ports, /e911/trusted_ips and /e911/network_sites, one site at a time. Raw information only; nothing changes Teams.
 */
@Controller('t/:tenantId/discovery')
@UseGuards(TenantGuard)
export class DataCollectionE911Controller {
  constructor(private readonly svc: E911CollectService) {}

  /** A place picker's choices: each address's whole building, then each place. */
  @Get('sites/:siteId/e911/places')
  @RequirePermission('discovery:read')
  placeChoices(@TenantCtx() t: TenantContext, @Param('siteId') siteId: string) {
    return this.svc.placeChoices(t, siteId);
  }

  @Get('e911/:kind')
  @RequirePermission('discovery:read')
  list(@TenantCtx() t: TenantContext, @Param('kind') kind: string, @Query(new ZodBody(siteQuery)) q: { siteId: string }) {
    return this.svc.list(t, kindOf(kind), q.siteId);
  }

  @Post('e911/:kind')
  @RequirePermission('discovery:write')
  add(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Param('kind') kind: string, @Body() body: unknown) {
    const k = kindOf(kind);
    const input = new ZodBody(e911CollectSchemas[k] as z.ZodType<Record<string, unknown> & { site_id: string }>).transform(body);
    return this.svc.add(t, u, k, input);
  }

  @Patch('e911/:kind/:id')
  @RequirePermission('discovery:write')
  update(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Param('kind') kind: string, @Param('id') id: string, @Body() body: unknown) {
    const k = kindOf(kind);
    const input = new ZodBody(e911CollectSchemas[k].partial() as z.ZodType<Record<string, unknown>>).transform(body);
    return this.svc.update(t, u, k, id, input);
  }

  @Delete('e911/:kind/:id')
  @RequirePermission('discovery:write')
  remove(@TenantCtx() t: TenantContext, @CurrentUser() u: AuthedUser, @Param('kind') kind: string, @Param('id') id: string) {
    return this.svc.remove(t, u, kindOf(kind), id);
  }
}
