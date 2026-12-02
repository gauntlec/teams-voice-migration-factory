import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import { tenantDb } from '@tvmf/db';
import { E911_ADDRESS_FIELDS, e911IsOn, splitE911Address, type E911BuildAddressPatch, type E911BuildView } from '@tvmf/shared';
import { AuditService } from '../../common/audit.service';
import type { AuthedUser, TenantContext } from '../../common/request';
import { InjectDb, type Db } from '../../db/db.module';
import { e911BuildView, E911_MAIN_REF } from './build-e911';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Design & Build > Emergency locations (docs/E911-LOCATIONS.md, C1b): the engineer splits each of the site's addresses into
 * the fields Teams needs, checks them, and says which civic address in Teams it is when more than one matches. Site Data
 * keeps the address as typed. Nothing here changes Teams; the deployment (C3) uses it.
 */
@Injectable()
export class BuildE911Service {
  constructor(
    @InjectDb() private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  private s(t: TenantContext) {
    return tenantDb(this.db, t.schema);
  }

  async view(t: TenantContext, siteId: string): Promise<E911BuildView> {
    if (!GUID.test(siteId)) throw new BadRequestException('siteId must be a site id');
    const v = await e911BuildView(this.s(t), siteId, t.name);
    if (!v) throw new NotFoundException('site not found');
    return v;
  }

  /** The address a ref names ('main' or an additional address's id), as Site Data has it now. E911 must be on for the site. */
  private async source(t: TenantContext, siteId: string, ref: string) {
    const s = this.s(t);
    const site = await s.selectFrom('discovery_sites').select(['id', 'sitecode', 'address', 'country', 'e911_enabled']).where('id', '=', siteId).executeTakeFirst();
    if (!site) throw new NotFoundException('site not found');
    if (!e911IsOn(site.e911_enabled, site.country)) throw new ConflictException('E911 is off for this site. It is switched on under Tenancy > Sites.');
    if (ref === E911_MAIN_REF) {
      if (!site.address?.trim()) throw new ConflictException('The site has no main address yet. It is added under Tenancy > Sites.');
      return { site, addressId: null as string | null, text: site.address.trim() };
    }
    if (!GUID.test(ref)) throw new BadRequestException('Unknown address.');
    const extra = await s.selectFrom('discovery_site_addresses').select(['id', 'address']).where('id', '=', ref).where('site_id', '=', siteId).executeTakeFirst();
    if (!extra) throw new NotFoundException('That address is not on this site.');
    return { site, addressId: extra.id as string | null, text: extra.address.trim() };
  }

  private existing(t: TenantContext, siteId: string, addressId: string | null) {
    let q = this.s(t).selectFrom('build_e911_addresses').selectAll().where('site_id', '=', siteId);
    q = addressId ? q.where('address_id', '=', addressId) : q.where('address_id', 'is', null);
    return q.executeTakeFirst();
  }

  private async write(t: TenantContext, siteId: string, addressId: string | null, values: Record<string, string>) {
    const s = this.s(t);
    const row = await this.existing(t, siteId, addressId);
    if (row) {
      await s
        .updateTable('build_e911_addresses')
        .set({ ...values, updated_at: sql`now()` } as never)
        .where('id', '=', row.id)
        .execute();
      return row.id;
    }
    const created = await s
      .insertInto('build_e911_addresses')
      .values({ site_id: siteId, address_id: addressId, ...values } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    return created.id;
  }

  /** "Split this address": the fields from the Site Data address as it reads now. Which civic address in Teams it is stays as chosen. */
  async split(t: TenantContext, user: AuthedUser, siteId: string, ref: string) {
    const src = await this.source(t, siteId, ref);
    const fields = splitE911Address(src.text, src.site.country, t.name);
    const id = await this.write(t, siteId, src.addressId, { ...fields, source_text: src.text });
    await this.audit.tenant(t.schema, 'build.e911_address_split', {
      actor: { id: user.id, email: user.email },
      targetType: 'build_e911_address',
      targetId: id,
      detail: { siteId, sitecode: src.site.sitecode, address: src.text },
    });
    return this.view(t, siteId);
  }

  /** The engineer's corrections to the fields, and which civic address in Teams it is. Saving before splitting splits first. */
  async update(t: TenantContext, user: AuthedUser, siteId: string, ref: string, patch: E911BuildAddressPatch) {
    const src = await this.source(t, siteId, ref);
    const before = await this.existing(t, siteId, src.addressId);
    const values: Record<string, string> = before ? {} : { ...splitE911Address(src.text, src.site.country, t.name), source_text: src.text };
    for (const f of E911_ADDRESS_FIELDS) {
      const v = patch[f];
      if (v !== undefined) values[f] = f === 'country_or_region' || f === 'state_or_province' ? v.toUpperCase() : v;
    }
    if (values.country_or_region && !/^[A-Z]{2}$/.test(values.country_or_region)) throw new BadRequestException('The country is two letters, such as US or GB.');
    if (patch.live_link !== undefined) {
      if (patch.live_link !== 'auto' && patch.live_link !== 'new') {
        const live = await this.s(t)
          .selectFrom('tenant_objects')
          .select('id')
          .where('object_type', '=', 'civic_address')
          .where('object_key', '=', patch.live_link)
          .where('removed_at', 'is', null)
          .executeTakeFirst();
        if (!live) throw new BadRequestException('That civic address is not in Teams (as of the last Discovery sync).');
      }
      values.live_link = patch.live_link;
    }
    const id = await this.write(t, siteId, src.addressId, values);
    await this.audit.tenant(t.schema, 'build.e911_address_updated', {
      actor: { id: user.id, email: user.email },
      targetType: 'build_e911_address',
      targetId: id,
      detail: { siteId, sitecode: src.site.sitecode, changed: Object.keys(values) },
    });
    return this.view(t, siteId);
  }
}
