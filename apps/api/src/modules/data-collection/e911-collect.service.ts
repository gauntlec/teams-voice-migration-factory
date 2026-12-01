import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import { tenantDb } from '@tvmf/db';
import {
  E911_COLLECT_ITEM,
  E911_COLLECT_TABLE,
  E911_ITEM_LABEL,
  E911_MAIN_PLACE,
  E911_PLACED_KINDS,
  e911PlaceRef,
  type E911CollectKind,
} from '@tvmf/shared';
import { AuditService } from '../../common/audit.service';
import type { AuthedUser, TenantContext } from '../../common/request';
import { InjectDb, type Db } from '../../db/db.module';
import { DataCollectionService } from './data-collection.service';
import { assertAddressOnSite, e911PlaceColumnsFor, e911PlaceLabeler } from './e911-places';
import { assertSiteInScope } from './site-scope';

type Row = Record<string, unknown> & { id: string; site_id: string };

const placed = (kind: E911CollectKind) => (E911_PLACED_KINDS as readonly string[]).includes(kind);

/** What a row is called in the site's change list and the audit log. */
const LABEL_COLUMN: Record<E911CollectKind, string> = {
  places: 'name',
  wifi_access_points: 'bssid',
  switches: 'chassis_id',
  switch_ports: 'port_id',
  trusted_ips: 'ip_address',
  network_sites: 'name',
};

/** The columns each list may write (besides site_id and the place picker); anything else in a body is ignored. */
const COLUMNS: Record<E911CollectKind, readonly string[]> = {
  places: ['name', 'address_id', 'description'],
  wifi_access_points: ['bssid', 'description'],
  switches: ['chassis_id', 'description'],
  switch_ports: ['switch_id', 'port_id', 'description'],
  trusted_ips: ['ip_address', 'mask', 'description'],
  network_sites: ['name', 'subnets', 'description'],
};

/**
 * Site Data's Emergency locations lists (docs/E911-LOCATIONS.md, C1): places, Wi-Fi access points, switches, switch ports,
 * trusted IP addresses and network sites. Raw information as the customer types it; nothing here touches Teams. A site contact
 * may only use their own sites, and nothing can be added while E911 is off for the site or the item isn't asked for.
 */
@Injectable()
export class E911CollectService {
  constructor(
    @InjectDb() private readonly db: Db,
    private readonly audit: AuditService,
    private readonly dc: DataCollectionService,
  ) {}

  private scoped(t: TenantContext) {
    return tenantDb(this.db, t.schema);
  }

  /** The choices for a place picker: each address's whole building, then each place. */
  async placeChoices(t: TenantContext, siteId: string) {
    assertSiteInScope(t, siteId);
    const s = this.scoped(t);
    const [addresses, places] = await Promise.all([
      s.selectFrom('discovery_site_addresses').select(['id', 'label', 'address']).where('site_id', '=', siteId).orderBy('sort_order').execute(),
      s.selectFrom('discovery_locations').select(['id', 'name', 'address_id']).where('site_id', '=', siteId).orderBy('sort_order').orderBy('name').execute(),
    ]);
    const label = await e911PlaceLabeler(s, [siteId]);
    return [
      { value: E911_MAIN_PLACE, label: label({}) },
      ...addresses.map((a) => ({ value: `address:${a.id}`, label: label({ address_id: a.id }) })),
      ...places.map((p) => ({ value: p.id, label: label({ place_id: p.id }) })),
    ];
  }

  async list(t: TenantContext, kind: E911CollectKind, siteId: string) {
    assertSiteInScope(t, siteId);
    const s = this.scoped(t);
    const table = E911_COLLECT_TABLE[kind];
    let q = s.selectFrom(table).selectAll().where('site_id', '=', siteId);
    q = kind === 'places' ? q.orderBy(sql`sort_order`).orderBy(sql`name`) : q.orderBy('created_at');
    const rows = (await q.execute()) as unknown as Row[];
    const label = await e911PlaceLabeler(s, [siteId]);
    let switchName = new Map<string, string>();
    if (kind === 'switch_ports') {
      const sw = await s.selectFrom('discovery_switches').select(['id', 'chassis_id', 'description']).where('site_id', '=', siteId).execute();
      switchName = new Map(sw.map((x) => [x.id, x.description ? `${x.chassis_id} (${x.description})` : x.chassis_id]));
    }
    const items: (Row & { place?: string; place_label?: string; address_label?: string; switch_label?: string })[] = rows.map((r) => ({
      ...r,
      ...(placed(kind) ? { place: e911PlaceRef(r as never), place_label: label(r as never) } : {}),
      ...(kind === 'places' ? { address_label: label({ address_id: r.address_id as string | null }).replace(/, whole building$/, '') } : {}),
      ...(kind === 'switch_ports' ? { switch_label: switchName.get(r.switch_id as string) ?? '' } : {}),
    }));
    return { items, total: items.length, page: 1, limit: items.length };
  }

  /** The site's E911 must be on to add anything, and the item asked for (editing and removing stay allowed either way). */
  private async siteFor(t: TenantContext, siteId: string, kind: E911CollectKind, adding: boolean) {
    assertSiteInScope(t, siteId);
    const { e911 } = await this.dc.e911SiteFor(t, siteId);
    const item = E911_COLLECT_ITEM[kind];
    if (adding && e911.requested[item] === 'not_asked') {
      throw new ConflictException(`This site isn't asked for ${E911_ITEM_LABEL[item].toLowerCase()}. That's changed under Tenancy > Sites.`);
    }
  }

  /** The columns to write for a body: the place picker becomes address_id/place_id; links are checked against the site. */
  private async columns(t: TenantContext, kind: E911CollectKind, siteId: string, body: Record<string, unknown>) {
    const out: Record<string, unknown> = {};
    for (const col of COLUMNS[kind]) {
      if (!Object.prototype.hasOwnProperty.call(body, col)) continue;
      const v = body[col];
      out[col] = v === '' ? null : v;
    }
    if (placed(kind) && 'place' in body) Object.assign(out, await e911PlaceColumnsFor(this.scoped(t), siteId, body.place as string | null));
    if (kind === 'places' && out.address_id) await assertAddressOnSite(this.scoped(t), siteId, out.address_id as string);
    if (kind === 'switch_ports' && out.switch_id) {
      const sw = await this.scoped(t).selectFrom('discovery_switches').select('id').where('id', '=', out.switch_id as string).where('site_id', '=', siteId).executeTakeFirst();
      if (!sw) throw new BadRequestException('Pick one of this site\'s switches.');
    }
    return out;
  }

  private change(t: TenantContext, user: AuthedUser, kind: E911CollectKind, siteId: string, action: 'added' | 'changed' | 'removed', row: Row | undefined) {
    return this.dc.trackChange(t, user, {
      siteId,
      entity: `E911: ${E911_ITEM_LABEL[E911_COLLECT_ITEM[kind]]}`,
      action,
      label: row ? String(row[LABEL_COLUMN[kind]] ?? '') : null,
    });
  }

  async add(t: TenantContext, user: AuthedUser, kind: E911CollectKind, body: Record<string, unknown> & { site_id: string }) {
    const siteId = body.site_id;
    await this.siteFor(t, siteId, kind, true);
    const values = { ...(await this.columns(t, kind, siteId, body)), site_id: siteId };
    const row = (await this.scoped(t)
      .insertInto(E911_COLLECT_TABLE[kind])
      .values(values as never)
      .returningAll()
      .executeTakeFirstOrThrow()) as unknown as Row;
    await this.audit.tenant(t.schema, 'discovery.e911_item_added', { actor: { id: user.id, email: user.email }, targetType: E911_COLLECT_TABLE[kind], targetId: row.id, detail: { siteId } });
    await this.change(t, user, kind, siteId, 'added', row);
    return row;
  }

  private async existing(t: TenantContext, kind: E911CollectKind, id: string) {
    const row = (await this.scoped(t).selectFrom(E911_COLLECT_TABLE[kind]).selectAll().where('id', '=', id).executeTakeFirst()) as unknown as Row | undefined;
    if (!row) throw new NotFoundException('not found');
    assertSiteInScope(t, row.site_id);
    return row;
  }

  async update(t: TenantContext, user: AuthedUser, kind: E911CollectKind, id: string, body: Record<string, unknown>) {
    const before = await this.existing(t, kind, id);
    if (body.site_id && body.site_id !== before.site_id) throw new BadRequestException('A row stays on its site: remove it and add it to the other site.');
    await this.siteFor(t, before.site_id, kind, false);
    const set = await this.columns(t, kind, before.site_id, body);
    if (kind === 'places' && 'address_id' in set && set.address_id !== before.address_id) {
      // Things placed in this place move with it to its new address.
      await Promise.all(
        (['discovery_network', 'discovery_wireless_access_points', 'discovery_switches', 'discovery_switch_ports'] as const).map((tbl) =>
          this.scoped(t).updateTable(tbl).set({ address_id: (set.address_id as string | null) ?? null }).where('place_id', '=', id).execute(),
        ),
      );
    }
    const row = (await this.scoped(t)
      .updateTable(E911_COLLECT_TABLE[kind])
      .set({ ...set, updated_at: sql`now()` } as never)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()) as unknown as Row;
    await this.audit.tenant(t.schema, 'discovery.e911_item_updated', { actor: { id: user.id, email: user.email }, targetType: E911_COLLECT_TABLE[kind], targetId: id, detail: { siteId: row.site_id } });
    await this.change(t, user, kind, row.site_id, 'changed', row);
    return row;
  }

  async remove(t: TenantContext, user: AuthedUser, kind: E911CollectKind, id: string) {
    const before = await this.existing(t, kind, id);
    await this.scoped(t).deleteFrom(E911_COLLECT_TABLE[kind]).where('id', '=', id).execute();
    await this.audit.tenant(t.schema, 'discovery.e911_item_deleted', { actor: { id: user.id, email: user.email }, targetType: E911_COLLECT_TABLE[kind], targetId: id, detail: { siteId: before.site_id } });
    await this.change(t, user, kind, before.site_id, 'removed', before);
    return { ok: true };
  }
}
