import { BadRequestException } from '@nestjs/common';
import type { tenantDb } from '@tvmf/db';
import { e911PlaceColumns } from '@tvmf/shared';

type TenantDb = ReturnType<typeof tenantDb>;

/** "Floor 2 (Building B)", "Building B, whole building", "Main address, whole building": a place as Site Data shows it. */
export async function e911PlaceLabeler(s: TenantDb, siteIds: string[]) {
  const ids = siteIds.length ? siteIds : ['00000000-0000-0000-0000-000000000000'];
  const [addresses, places] = await Promise.all([
    s.selectFrom('discovery_site_addresses').select(['id', 'label', 'address']).where('site_id', 'in', ids).execute(),
    s.selectFrom('discovery_locations').select(['id', 'name', 'address_id']).where('site_id', 'in', ids).execute(),
  ]);
  const addressName = new Map(addresses.map((a) => [a.id, a.label?.trim() || a.address.split(/[\n,]/)[0]!.trim()]));
  const placeById = new Map(places.map((p) => [p.id, p]));
  const addressLabel = (id: string | null) => (id ? (addressName.get(id) ?? 'another address') : 'main address');
  return (row: { address_id?: string | null; place_id?: string | null }) => {
    if (row.place_id) {
      const p = placeById.get(row.place_id);
      return p ? `${p.name} (${addressLabel(p.address_id)})` : 'a place that has been removed';
    }
    if (row.address_id) return `${addressLabel(row.address_id)}, whole building`;
    return 'Main address, whole building';
  };
}

/** Refuses an address that isn't one of the site's additional addresses. */
export async function assertAddressOnSite(s: TenantDb, siteId: string, addressId: string) {
  const a = await s.selectFrom('discovery_site_addresses').select('id').where('id', '=', addressId).where('site_id', '=', siteId).executeTakeFirst();
  if (!a) throw new BadRequestException("Pick one of this site's addresses.");
}

/** A place picker's value (e911PlaceRef) as columns, checked against the site: a place brings its own address. */
export async function e911PlaceColumnsFor(s: TenantDb, siteId: string, ref: string | null | undefined) {
  const cols = e911PlaceColumns(ref);
  if (cols.place_id) {
    const p = await s.selectFrom('discovery_locations').select('address_id').where('id', '=', cols.place_id).where('site_id', '=', siteId).executeTakeFirst();
    if (!p) throw new BadRequestException('Pick a place on this site.');
    return { place_id: cols.place_id, address_id: p.address_id };
  }
  if (cols.address_id) await assertAddressOnSite(s, siteId, cols.address_id);
  return cols;
}
