import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { sql } from 'kysely';
import { platformDb, setHandsetStage, setHandsetInstalled, siteHandsetDevices, siteHandsets, tenantDb } from '@tvmf/db';
import {
  NETWORK_LOCATIONS,
  NETWORK_SCOPES,
  NETWORK_TYPES,
  asSiteRegion,
  contactUserIds,
  E911_ITEMS,
  e911AddressText,
  e911AskField,
  e911EffectiveRequested,
  e911EnabledOf,
  e911IsOn,
  e911Missing,
  e911PlaceRef,
  e911RequestedOverrides,
  e911SettingOf,
  e911SwitchLabel,
  goLiveDate,
  handsetModelKey,
  sameE911Address,
  type E911AskLevel,
  type E911Item,
  type E911Notification,
  type SiteContact,
  type SiteContacts,
  type SiteE911,
  type SiteHandsetStatusInput,
} from '@tvmf/shared';
import type {
  DiscoveryFlowInput,
  DiscoveryListQuery,
  DiscoveryNetworkInput,
  DiscoverySiteInput,
  SiteAddressInput,
  DiscoverySiteOverview,
  DiscoverySiteOverviewInput,
} from '@tvmf/shared';
import { AuditService } from '../../common/audit.service';
import { assertListQuery, listOrder, orderByList, whereListFilters, type ListColumns } from '../../common/list-query';
import type { AuthedUser, TenantContext } from '../../common/request';
import { InjectDb, type Db } from '../../db/db.module';
import { cleanPatch } from './clean-patch';
import { e911CountsBySite } from './e911-counts';
import { e911PlaceColumnsFor, e911PlaceLabeler } from './e911-places';
import { assertCustomerWide, assertSiteInScope } from './site-scope';

type Actor = Pick<AuthedUser, 'id' | 'email'>;
const actorOf = (u: AuthedUser): Actor => ({ id: u.id, email: u.email });

/** The columns a site's E911 state is read from (migration 0104). */
interface SiteE911Columns {
  country: string | null;
  address: string | null;
  overview: unknown;
  e911_enabled: boolean | null;
  e911_requested: unknown;
  e911_address_confirmed_by_name: string | null;
  e911_address_confirmed_at: string | null;
  e911_address_confirmed_text: string | null;
  e911_notification: unknown;
}

const licensingOf = (overview: unknown) => (overview as DiscoverySiteOverview | null)?.licensingModel ?? null;

/** A site's E911 state (docs/E911-LOCATIONS.md, C0), from its row and its additional addresses. */
export function siteE911(site: SiteE911Columns, additional: { label: string | null; address: string }[]): SiteE911 {
  const addressText = e911AddressText(site.address, additional);
  const confirmed = site.e911_address_confirmed_at && site.e911_address_confirmed_text != null;
  return {
    setting: e911SettingOf(site.e911_enabled),
    on: e911IsOn(site.e911_enabled, site.country),
    label: e911SwitchLabel(site.e911_enabled, site.country),
    requested: e911EffectiveRequested(site.e911_requested, licensingOf(site.overview)),
    addressText,
    // A confirmation of a different address doesn't count (the address is cleared on change; this also covers older rows).
    confirmation:
      confirmed && sameE911Address(site.e911_address_confirmed_text, addressText)
        ? { byName: site.e911_address_confirmed_by_name, at: site.e911_address_confirmed_at!, text: site.e911_address_confirmed_text! }
        : null,
    notification: (site.e911_notification as E911Notification | null) ?? null,
  };
}

/** The E911 fields Tenancy > Sites lists and edits, flattened onto the site row. */
function e911RowFields(e: SiteE911) {
  return {
    e911: e.setting,
    e911_label: e.label,
    e911_on: e.on,
    e911_confirmed: !!e.confirmation,
    ...Object.fromEntries(E911_ITEMS.map((i) => [e911AskField(i), e.requested[i]])),
  };
}

/** Splits the E911 fields off a site form's patch: the switch, and the asked-for choices that were sent. */
function takeE911Fields<T extends Partial<DiscoverySiteInput>>(patch: T) {
  const rest: Record<string, unknown> = { ...patch };
  const setting = patch.e911;
  delete rest.e911;
  const ask: Partial<Record<E911Item, E911AskLevel>> = {};
  let askSent = false;
  for (const i of E911_ITEMS) {
    const k = e911AskField(i);
    if (k in rest) {
      const v = rest[k];
      if (v) ask[i] = v as E911AskLevel;
      askSent = true;
      delete rest[k];
    }
  }
  return { rest: rest as Omit<T, 'e911' | `e911_ask_${E911Item}`>, setting, ask: askSent ? ask : null };
}

@Injectable()
export class DataCollectionService {
  private readonly log = new Logger(DataCollectionService.name);

  constructor(
    @InjectDb() private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  private scoped(t: TenantContext) {
    return tenantDb(this.db, t.schema);
  }

  /**
   * Records a change to a site that has already been submitted, so the engineer can see what is new since the submission.
   * Nothing is recorded while the site is still a draft, and nothing is ever locked. A failure to record never fails the
   * change itself.
   */
  async trackChange(
    t: TenantContext,
    user: AuthedUser,
    c: { siteId?: string | null; sitecode?: string | null; entity: string; action: 'added' | 'changed' | 'removed'; label?: string | null; detail?: string | null },
  ) {
    try {
      let q = this.scoped(t).selectFrom('discovery_sites').select(['id', 'review_status']);
      if (c.siteId) q = q.where('id', '=', c.siteId);
      else if (c.sitecode) q = q.where('sitecode', '=', c.sitecode);
      else return;
      const site = await q.executeTakeFirst();
      if (!site || site.review_status === 'draft') return;
      await this.scoped(t)
        .insertInto('discovery_site_changes')
        .values({
          site_id: site.id,
          actor_id: user.id,
          actor_name: user.displayName || user.email,
          entity: c.entity,
          entity_label: c.label ?? null,
          action: c.action,
          detail: c.detail ?? null,
        })
        .execute();
    } catch (e) {
      this.log.warn(`Could not record a ${c.entity} change: ${(e as Error).message}`);
    }
  }

  /**
   * Landing payload for the Site Data module: the
   * customer-wide calling policies, and every site the caller may see with a
   * per-site rollup of how much has been captured. Per-entity lists (users,
   * numbers, …) are fetched separately, one site at a time, paginated.
   */
  async get(t: TenantContext) {
    const s = this.scoped(t);
    const scope = t.siteScope;
    let sitesQ = s.selectFrom('discovery_sites').selectAll().orderBy('sitecode');
    if (scope) sitesQ = sitesQ.where('id', 'in', scope);

    const [sites, callingPolicies] = await Promise.all([
      sitesQ.execute(),
      s.selectFrom('discovery_calling_policies').selectAll().orderBy('name').execute(),
    ]);

    const counts = sites.length
      ? await this.siteCounts(
          t,
          sites.map((x) => x.id),
          sites.map((x) => x.sitecode),
        )
      : {};
    const empty = { users: 0, caps: 0, resourceAccounts: 0, voiceApps: 0, network: 0, flows: 0, ranges: 0, numbers: 0, numbersAssigned: 0 };
    const pending = sites.length
      ? await this.scoped(t)
          .selectFrom('discovery_site_changes')
          .select('site_id')
          .select(sql<string>`count(*)`.as('n'))
          .where('site_id', 'in', sites.map((x) => x.id))
          .where('acknowledged_at', 'is', null)
          .groupBy('site_id')
          .execute()
      : [];
    const pendingBySite = new Map(pending.map((r) => [r.site_id, Number(r.n)]));
    const extra = sites.length
      ? await s.selectFrom('discovery_site_addresses').select(['id', 'site_id', 'label', 'address', 'latitude', 'longitude']).where('site_id', 'in', sites.map((x) => x.id)).orderBy('sort_order').execute()
      : [];
    const addressesBySite = new Map<string, { id: string; label: string | null; address: string; latitude: number | null; longitude: number | null }[]>();
    for (const { site_id, ...a } of extra) addressesBySite.set(site_id, [...(addressesBySite.get(site_id) ?? []), a]);
    return {
      callingPolicies,
      siteScope: scope,
      sites: sites.map((x) => {
        const additionalAddresses = addressesBySite.get(x.id) ?? [];
        return {
          ...x,
          ...e911RowFields(siteE911(x, additionalAddresses)),
          counts: counts[x.id] ?? empty,
          pendingChanges: pendingBySite.get(x.id) ?? 0,
          additionalAddresses,
        };
      }),
    };
  }

  /** Per-site rollup counts, assembled from a handful of GROUP BY queries. */
  private async siteCounts(t: TenantContext, siteIds: string[], sitecodes: string[]) {
    const s = this.scoped(t);
    const codeToId = new Map(sitecodes.map((c, i) => [c, siteIds[i]]));
    const bySite = (tbl: 'discovery_users' | 'discovery_caps' | 'discovery_resource_accounts' | 'discovery_voice_apps' | 'discovery_network' | 'discovery_flows') =>
      s
        .selectFrom(tbl)
        .select('site_id')
        .select(sql<string>`count(*)`.as('n'))
        .where('site_id', 'in', siteIds)
        .groupBy('site_id')
        .execute();

    const [u, c, ra, va, net, fl, rg, nums] = await Promise.all([
      bySite('discovery_users'),
      bySite('discovery_caps'),
      bySite('discovery_resource_accounts'),
      bySite('discovery_voice_apps'),
      bySite('discovery_network'),
      bySite('discovery_flows'),
      s
        .selectFrom('discovery_number_ranges')
        .select('sitecode')
        .select(sql<string>`count(*)`.as('n'))
        .where('sitecode', 'in', sitecodes)
        .groupBy('sitecode')
        .execute(),
      s
        .selectFrom('phone_numbers as n')
        .innerJoin('discovery_number_ranges as r', 'r.id', 'n.range_id')
        .select('r.sitecode as sitecode')
        .select(sql<string>`count(*)`.as('total'))
        .select(sql<string>`count(*) filter (where n.status = 'assigned')`.as('assigned'))
        .where('r.sitecode', 'in', sitecodes)
        .groupBy('r.sitecode')
        .execute(),
    ]);

    const out: Record<string, { users: number; caps: number; resourceAccounts: number; voiceApps: number; network: number; flows: number; ranges: number; numbers: number; numbersAssigned: number }> = {};
    const slot = (id: string) =>
      (out[id] ??= { users: 0, caps: 0, resourceAccounts: 0, voiceApps: 0, network: 0, flows: 0, ranges: 0, numbers: 0, numbersAssigned: 0 });
    for (const r of u) if (r.site_id) slot(r.site_id).users = Number(r.n);
    for (const r of c) if (r.site_id) slot(r.site_id).caps = Number(r.n);
    for (const r of ra) if (r.site_id) slot(r.site_id).resourceAccounts = Number(r.n);
    for (const r of va) if (r.site_id) slot(r.site_id).voiceApps = Number(r.n);
    for (const r of net) if (r.site_id) slot(r.site_id).network = Number(r.n);
    for (const r of fl) if (r.site_id) slot(r.site_id).flows = Number(r.n);
    for (const r of rg) {
      const id = codeToId.get(r.sitecode as string);
      if (id) slot(id).ranges = Number(r.n);
    }
    for (const r of nums) {
      const id = codeToId.get(r.sitecode as string);
      if (id) {
        slot(id).numbers = Number(r.total);
        slot(id).numbersAssigned = Number(r.assigned);
      }
    }
    return out;
  }

  /** The handset models a site's users and common area phones need, how many of each, and the stage the project manager has recorded for each. */
  async siteHandsets(t: TenantContext, siteId: string) {
    assertSiteInScope(t, siteId);
    const s = this.scoped(t);
    const site = await s.selectFrom('discovery_sites').select('id').where('id', '=', siteId).executeTakeFirst();
    if (!site) throw new NotFoundException('site not found');
    return siteHandsets(s, siteId);
  }

  /** Records the stage a handset model has reached on a site. Not a design change, so it is allowed after the site is submitted. */
  async setSiteHandsetStatus(t: TenantContext, user: AuthedUser, siteId: string, input: SiteHandsetStatusInput) {
    const current = await this.siteHandsets(t, siteId);
    const key = handsetModelKey(input.model);
    const row = current.models.find((m) => m.key === key);
    if (!row) throw new NotFoundException('no user or common area phone on this site has that handset model');
    await setHandsetStage(this.scoped(t), siteId, row.model, input.status, user.displayName);
    await this.audit.tenant(t.schema, 'discovery.handset_stage_set', {
      actor: actorOf(user),
      targetType: 'discovery_site',
      targetId: siteId,
      detail: { model: row.model, status: input.status },
    });
    return this.siteHandsets(t, siteId);
  }

  /** Every user who gets a handset and every common area phone at a site, with whether it has been installed (Deployment > Handsets). */
  async siteHandsetDevices(t: TenantContext, siteId: string) {
    await this.siteHandsets(t, siteId);
    return siteHandsetDevices(this.scoped(t), siteId);
  }

  /** Ticks a user's or common area phone's handset as installed and working, or clears it. Not a design change, so allowed after submission. */
  async setHandsetInstalled(t: TenantContext, user: AuthedUser, siteId: string, kind: 'user' | 'cap', id: string, installed: boolean) {
    await this.siteHandsets(t, siteId);
    const found = await setHandsetInstalled(this.scoped(t), siteId, kind, id, installed, user.displayName);
    if (!found) throw new NotFoundException(kind === 'user' ? 'no such user on this site' : 'no such common area phone on this site');
    await this.audit.tenant(t.schema, installed ? 'discovery.handset_installed' : 'discovery.handset_install_cleared', {
      actor: actorOf(user),
      targetType: kind === 'user' ? 'discovery_user' : 'discovery_cap',
      targetId: id,
      detail: { siteId },
    });
    return siteHandsetDevices(this.scoped(t), siteId);
  }

  /** Header payload for a single site's workspace. */
  async siteSummary(t: TenantContext, siteId: string) {
    assertSiteInScope(t, siteId);
    const s = this.scoped(t);
    const site = await s.selectFrom('discovery_sites').selectAll().where('id', '=', siteId).executeTakeFirst();
    if (!site) throw new NotFoundException('site not found');
    const [callingPolicies, statusRows, pendingChanges] = await Promise.all([
      s.selectFrom('discovery_calling_policies').selectAll().orderBy('name').execute(),
      s
        .selectFrom('phone_numbers as n')
        .innerJoin('discovery_number_ranges as r', 'r.id', 'n.range_id')
        .select('n.status as status')
        .select(sql<string>`count(*)`.as('n'))
        .where('r.sitecode', '=', site.sitecode)
        .groupBy('n.status')
        .execute(),
      s
        .selectFrom('discovery_site_changes')
        .select(sql<string>`count(*)`.as('n'))
        .where('site_id', '=', siteId)
        .where('acknowledged_at', 'is', null)
        .executeTakeFirst(),
    ]);
    const numberSummary = { total: 0, available: 0, reserved: 0, assigned: 0, parked: 0 };
    for (const r of statusRows) {
      const k = r.status as keyof typeof numberSummary;
      numberSummary[k] = Number(r.n);
      numberSummary.total += Number(r.n);
    }

    // Region lives on the site row (the same value the site creation form sets); the overview shows it from there.
    // The people on the site, by role. The two fields they replaced are folded in for sites not saved since, and not sent on.
    const { assignedUserIds: _assigned, primaryContactEmail: _primary, ...stored } = (site.overview ?? {}) as DiscoverySiteOverview;
    const contacts = await this.effectiveContacts((site.overview ?? {}) as DiscoverySiteOverview);
    const overview = { ...stored, region: asSiteRegion(site.region), contacts };
    const contactUsers = await this.resolveContactUsers(contactUserIds(contacts));

    const review = {
      status: site.review_status,
      submitted_at: site.submitted_at,
      accepted_at: site.accepted_at,
    };
    const base = siteE911(site, await this.addressesOf(t, siteId));
    const counts = (await e911CountsBySite(s, [siteId])).get(siteId)!;
    const e911: SiteE911 = { ...base, counts, missing: e911Missing({ ...base, confirmed: !!base.confirmation }, counts) };
    return { site, review, pendingChanges: Number(pendingChanges?.n ?? 0), callingPolicies, numberSummary, overview, contactUsers, e911 };
  }

  /**
   * The site's people by role. Overviews saved before the roles existed hold `assignedUserIds` (engineers and project managers)
   * and `primaryContactEmail`: those become Provider PM / Provider Engineer by role, and one typed Site contact.
   */
  private async effectiveContacts(stored: DiscoverySiteOverview): Promise<SiteContacts> {
    if (stored.contacts) return stored.contacts;
    const out: SiteContacts = {};
    if (stored.primaryContactEmail) out.siteContacts = [{ email: stored.primaryContactEmail }];
    const ids = stored.assignedUserIds ?? [];
    if (ids.length) {
      const rows = await platformDb(this.db).selectFrom('users').select(['id', 'role']).where('id', 'in', ids).execute();
      const roleOf = new Map(rows.map((r) => [r.id, r.role]));
      for (const id of ids) {
        const key = roleOf.get(id) === 'PROJECT_MANAGER' ? 'providerPm' : 'providerEngineer';
        (out[key] ??= []).push({ userId: id });
      }
    }
    return out;
  }

  /** Platform users as `{ id, displayName, email, role }`, for showing who was picked. */
  private async resolveContactUsers(ids: string[]) {
    if (ids.length === 0) return [];
    const rows = await platformDb(this.db)
      .selectFrom('users')
      .select(['id', 'display_name', 'email', 'role'])
      .where('id', 'in', ids)
      .execute();
    return rows.map((r) => ({ id: r.id, displayName: r.display_name, email: r.email, role: r.role }));
  }

  /** Active users who can be picked for a site's roles: all staff (super admins, engineers, project managers), plus this customer's own users. */
  async listContactCandidates(t: TenantContext) {
    const rows = await platformDb(this.db)
      .selectFrom('users as u')
      .select(['u.id', 'u.display_name', 'u.email', 'u.role'])
      .where('u.status', '=', 'active')
      .where((eb) =>
        eb.or([
          eb('u.role', 'in', ['SUPER_ADMIN', 'ENGINEER', 'PROJECT_MANAGER']),
          eb('u.id', 'in', eb.selectFrom('tenant_memberships').select('user_id').where('tenant_id', '=', t.id)),
        ]),
      )
      .orderBy('u.display_name')
      .execute();
    return rows.map((r) => ({ id: r.id, displayName: r.display_name, email: r.email, role: r.role }));
  }

  /**
   * Write a site's overview. `discovery:sites:manage` only (SUPER_ADMIN /
   * PROJECT_MANAGER / ENGINEER) - the controller enforces the permission, so no
   * CUSTOMER can reach this.
   */
  async updateSiteOverview(
    t: TenantContext,
    user: AuthedUser,
    siteId: string,
    patch: DiscoverySiteOverviewInput,
    canReview: boolean,
  ) {
    const site = await this.scoped(t)
      .selectFrom('discovery_sites')
      .select(['id', 'overview', 'region', 'first_go_live'])
      .where('id', '=', siteId)
      .executeTakeFirst();
    if (!site) throw new NotFoundException('site not found');

    // Region is stored on the site row, not in the overview JSON.
    // An older free-text value shows as not set here, so only write it when the choice actually changed.
    const { region: sentRegion, contacts: sentContacts, ...overviewPatch } = patch;
    const region = sentRegion !== undefined && sentRegion !== asSiteRegion(site.region) ? sentRegion : undefined;
    patch = overviewPatch;

    let contacts: SiteContacts | undefined;
    if (sentContacts) {
      // The roles are the schema's fixed list (it is .strict()); Object.fromEntries keeps them as plain data all the same.
      contacts = Object.fromEntries(
        (Object.entries(sentContacts) as [keyof SiteContacts, SiteContact[] | undefined][]).map(([role, list]) => {
          const seen = new Set<string>();
          const clean: SiteContact[] = [];
          for (const c of list ?? []) {
            const entry: SiteContact = c.userId ? { userId: c.userId } : { name: c.name?.trim() || undefined, email: c.email?.trim() || undefined };
            const key = c.userId ?? `${(entry.name ?? '').toLowerCase()}|${(entry.email ?? '').toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            clean.push(entry);
          }
          return [role, clean];
        }),
      ) as SiteContacts;
      const picked = contactUserIds(contacts);
      if (picked.length) {
        const ok = new Set((await this.listContactCandidates(t)).map((u) => u.id));
        if (picked.some((id) => !ok.has(id))) {
          throw new ConflictException("Picked people must be active staff or this customer's users.");
        }
      }
    }

    const next: DiscoverySiteOverview = { ...((site.overview ?? {}) as DiscoverySiteOverview), ...patch };
    if (contacts) {
      next.contacts = contacts;
      // The two older fields are now roles in `contacts`.
      delete next.assignedUserIds;
      delete next.primaryContactEmail;
    }
    // Insights (docs/INSIGHTS.md) keeps the date first agreed, so a moved go-live date shows what was promised.
    const goLive = goLiveDate(next.targetGoLive);
    const goLiveMoved = 'targetGoLive' in patch && goLive !== goLiveDate((site.overview as DiscoverySiteOverview | null)?.targetGoLive);
    const row = await this.scoped(t)
      .updateTable('discovery_sites')
      .set({
        overview: next,
        ...(region !== undefined ? { region: region || null } : {}),
        ...(goLiveMoved ? { first_go_live: goLive ? (site.first_go_live ? sql<string>`first_go_live` : goLive) : null, go_live_changed_at: new Date().toISOString(), go_live_changed_by: user.id } : {}),
      })
      .where('id', '=', siteId)
      .returning(['id', 'overview', 'region'])
      .executeTakeFirstOrThrow();
    await this.audit.tenant(t.schema, 'discovery.site_overview_updated', {
      actor: actorOf(user),
      targetType: 'discovery_site',
      targetId: siteId,
      detail: { fields: [...Object.keys(patch), ...(region !== undefined ? ['region'] : []), ...(contacts ? ['contacts'] : [])] },
    });
    await this.trackChange(t, user, {
      siteId,
      entity: 'Site overview',
      action: 'changed',
      detail: [...Object.keys(patch), ...(region !== undefined ? ['region'] : []), ...(contacts ? ['people'] : [])].join(', '),
    });
    const saved = row.overview as DiscoverySiteOverview;
    const savedContacts = await this.effectiveContacts(saved);
    return {
      ...row,
      overview: { ...saved, region: asSiteRegion(row.region), contacts: savedContacts },
      contactUsers: await this.resolveContactUsers(contactUserIds(savedContacts)),
    };
  }

  private pageOf(q: DiscoveryListQuery) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 50;
    return { page, limit, offset: (page - 1) * limit };
  }

  private siteIdFilter(t: TenantContext, siteId?: string): string[] | null {
    if (siteId) {
      assertSiteInScope(t, siteId);
      return [siteId];
    }
    return t.siteScope;
  }

  /** What the Subnets list can be sorted and filtered by (common/list-query.ts). */
  private static readonly NETWORK_COLUMNS: ListColumns = {
    scope: { sql: sql.ref('discovery_network.scope'), filter: 'choice', options: NETWORK_SCOPES },
    subnet: { sql: sql.ref('discovery_network.subnet'), filter: 'text' },
    mask: { sql: sql.ref('discovery_network.mask'), type: 'number' },
    location: { sql: sql.ref('discovery_network.location'), filter: 'choice', options: NETWORK_LOCATIONS },
    vlan_id: { sql: sql.ref('discovery_network.vlan_id'), type: 'number' },
    network_type: { sql: sql.ref('discovery_network.network_type'), filter: 'choice', options: NETWORK_TYPES },
  };

  /** What the Other call routing list can be sorted and filtered by. */
  private static readonly FLOW_COLUMNS: ListColumns = {
    name: { sql: sql.ref('discovery_flows.name'), filter: 'text' },
    description: { sql: sql.ref('discovery_flows.description'), filter: 'text' },
  };

  async listNetwork(t: TenantContext, q: DiscoveryListQuery) {
    const s = this.scoped(t);
    const sites = this.siteIdFilter(t, q.siteId);
    const { page, limit, offset } = this.pageOf(q);
    const columns = DataCollectionService.NETWORK_COLUMNS;
    assertListQuery(columns, q);
    let b = s.selectFrom('discovery_network');
    if (sites) b = b.where('site_id', 'in', sites);
    if (q.q) {
      const like = `%${q.q}%`;
      b = b.where((eb) => eb.or([eb('subnet', 'ilike', like), eb('location', 'ilike', like)]));
    }
    b = whereListFilters(b, columns, q.filters);
    const [rows, cnt] = await Promise.all([
      orderByList(b.selectAll(), listOrder(columns, q, [sql.ref('discovery_network.scope'), sql.ref('discovery_network.subnet')], [sql.ref('discovery_network.id')]))
        .limit(limit)
        .offset(offset)
        .execute(),
      b.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirst(),
    ]);
    // Where each subnet is, for E911 (C1): the picker's value and how it reads.
    const label = await e911PlaceLabeler(s, [...new Set(rows.map((r) => r.site_id).filter((x): x is string => !!x))]);
    const items = rows.map((r) => ({ ...r, place: e911PlaceRef(r), place_label: label(r) }));
    return { items, total: Number(cnt?.n ?? 0), page, limit };
  }

  async listFlows(t: TenantContext, q: DiscoveryListQuery) {
    const s = this.scoped(t);
    const sites = this.siteIdFilter(t, q.siteId);
    const { page, limit, offset } = this.pageOf(q);
    const columns = DataCollectionService.FLOW_COLUMNS;
    assertListQuery(columns, q);
    let b = s.selectFrom('discovery_flows');
    if (sites) b = b.where('site_id', 'in', sites);
    if (q.kind) b = b.where('kind', '=', q.kind);
    if (q.q) {
      const like = `%${q.q}%`;
      b = b.where((eb) => eb.or([eb('name', 'ilike', like), eb('description', 'ilike', like)]));
    }
    b = whereListFilters(b, columns, q.filters);
    const [items, cnt] = await Promise.all([
      orderByList(b.selectAll(), listOrder(columns, q, [sql.ref('discovery_flows.kind'), sql.ref('discovery_flows.name')], [sql.ref('discovery_flows.id')]))
        .limit(limit)
        .offset(offset)
        .execute(),
      b.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirst(),
    ]);
    return { items, total: Number(cnt?.n ?? 0), page, limit };
  }

  /* ----------------------------- site review ----------------------------- */

  private async siteForReview(t: TenantContext, siteId: string) {
    assertSiteInScope(t, siteId);
    const site = await this.scoped(t)
      .selectFrom('discovery_sites')
      .select(['id', 'sitecode', 'review_status'])
      .where('id', '=', siteId)
      .executeTakeFirst();
    if (!site) throw new NotFoundException('site not found');
    return site;
  }

  /** Marks a site's Site Data as submitted for review. Nothing is locked; later changes are recorded for the engineer. */
  async submitSite(t: TenantContext, user: AuthedUser, siteId: string) {
    const site = await this.siteForReview(t, siteId);
    if (site.review_status !== 'draft') {
      throw new ConflictException(`This site is already ${site.review_status}.`);
    }
    const row = await this.scoped(t)
      .updateTable('discovery_sites')
      .set({ review_status: 'submitted', submitted_by: user.id, submitted_at: new Date().toISOString(), accepted_by: null, accepted_at: null })
      .where('id', '=', siteId)
      .returning(['id', 'review_status', 'submitted_at'])
      .executeTakeFirstOrThrow();
    await this.audit.tenant(t.schema, 'discovery.site_submitted', { actor: actorOf(user), targetType: 'discovery_site', targetId: siteId });
    await this.audit.platform('discovery.site_submitted', { actor: actorOf(user), tenantId: t.id, detail: { siteId } });
    return row;
  }

  /** The engineer accepts a submitted site. Changes made up to now count as reviewed. */
  async acceptSite(t: TenantContext, user: AuthedUser, siteId: string) {
    const site = await this.siteForReview(t, siteId);
    if (site.review_status !== 'submitted') {
      throw new ConflictException(`Cannot accept a site that is ${site.review_status}.`);
    }
    const now = new Date().toISOString();
    const row = await this.scoped(t)
      .updateTable('discovery_sites')
      .set({ review_status: 'accepted', accepted_by: user.id, accepted_at: now })
      .where('id', '=', siteId)
      .returning(['id', 'review_status', 'accepted_at'])
      .executeTakeFirstOrThrow();
    await this.acknowledgeAll(t, user, siteId, now);
    await this.audit.tenant(t.schema, 'discovery.site_accepted', { actor: actorOf(user), targetType: 'discovery_site', targetId: siteId });
    await this.audit.platform('discovery.site_accepted', { actor: actorOf(user), tenantId: t.id, detail: { siteId } });
    return row;
  }

  /** Back to draft: the review starts again, and the changes recorded so far are cleared. */
  async reopenSite(t: TenantContext, user: AuthedUser, siteId: string) {
    const site = await this.siteForReview(t, siteId);
    if (site.review_status === 'draft') return { id: site.id, review_status: 'draft' as const };
    const row = await this.scoped(t)
      .updateTable('discovery_sites')
      .set({ review_status: 'draft', submitted_by: null, submitted_at: null, accepted_by: null, accepted_at: null })
      .where('id', '=', siteId)
      .returning(['id', 'review_status'])
      .executeTakeFirstOrThrow();
    await this.acknowledgeAll(t, user, siteId, new Date().toISOString());
    await this.audit.tenant(t.schema, 'discovery.site_reopened', { actor: actorOf(user), targetType: 'discovery_site', targetId: siteId });
    return row;
  }

  private async acknowledgeAll(t: TenantContext, user: AuthedUser, siteId: string, at: string) {
    await this.scoped(t)
      .updateTable('discovery_site_changes')
      .set({ acknowledged_at: at, acknowledged_by: user.id })
      .where('site_id', '=', siteId)
      .where('acknowledged_at', 'is', null)
      .execute();
  }

  /** The engineer has seen the changes recorded since the site was submitted. */
  async acknowledgeSiteChanges(t: TenantContext, user: AuthedUser, siteId: string) {
    await this.siteForReview(t, siteId);
    await this.acknowledgeAll(t, user, siteId, new Date().toISOString());
    await this.audit.tenant(t.schema, 'discovery.site_changes_acknowledged', { actor: actorOf(user), targetType: 'discovery_site', targetId: siteId });
    return { ok: true };
  }

  /** Changes made to a site since it was submitted that nobody has acknowledged yet, newest first. */
  async listSiteChanges(t: TenantContext, siteId: string) {
    await this.siteForReview(t, siteId);
    const s = this.scoped(t);
    const base = s.selectFrom('discovery_site_changes').where('site_id', '=', siteId).where('acknowledged_at', 'is', null);
    const [items, cnt] = await Promise.all([
      base.selectAll().orderBy('changed_at', 'desc').limit(200).execute(),
      base.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirst(),
    ]);
    return { items, total: Number(cnt?.n ?? 0) };
  }

  /* -------------------------------- sites -------------------------------- */

  async addSite(t: TenantContext, user: AuthedUser, input: DiscoverySiteInput, canReview: boolean) {
    assertCustomerWide(t, 'Sites');
    return this.insertSite(t, user, input);
  }

  /**
   * The insert behind addSite, without its Site Data guards. Also used
   * by Managed Services' "Create in Design & Build" for a new-site request: a
   * site added after go-live is an operational change, so it mustn't need the
   * (accepted, locked) migration Site Data reopened. Callers check
   * permissions and validate `input` with discoverySiteSchema first.
   */
  async insertSite(t: TenantContext, user: AuthedUser, input: DiscoverySiteInput) {
    const e911 = takeE911Fields(input);
    let row;
    try {
      row = await this.scoped(t)
        .insertInto('discovery_sites')
        .values({
          sitecode: input.sitecode,
          name: input.name || null,
          address: input.address || null,
          country: input.country || null,
          region: input.region || null,
          latitude: input.latitude ?? null,
          longitude: input.longitude ?? null,
          overview: {},
          paging: input.paging ?? {},
          e911_enabled: e911.setting ? e911EnabledOf(e911.setting) : null,
          e911_requested: e911.ask ? e911RequestedOverrides(e911.ask, null) : {},
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (/duplicate key|unique/i.test((e as Error).message)) {
        throw new ConflictException(`A site with code "${input.sitecode}" already exists.`);
      }
      throw e;
    }
    const additionalAddresses = await this.saveAddresses(t, row.id, input.additionalAddresses ?? []);
    await this.audit.tenant(t.schema, 'discovery.site_added', {
      actor: actorOf(user),
      targetType: 'discovery_site',
      targetId: row.id,
    });
    return { ...row, ...e911RowFields(siteE911(row, additionalAddresses)), additionalAddresses };
  }

  private addressesOf(t: TenantContext, siteId: string) {
    return this.scoped(t).selectFrom('discovery_site_addresses').select(['id', 'label', 'address', 'latitude', 'longitude']).where('site_id', '=', siteId).orderBy('sort_order').execute();
  }

  /** Replaces a site's additional addresses with this list (blank ones dropped), in the order given. Returns what is saved. */
  /**
   * Saves a site's additional addresses. Each is kept by its id (or, where none was sent, by the same address text), so saving the
   * site doesn't replace the addresses and lose the E911 places in them; addresses no longer listed are removed.
   */
  private async saveAddresses(t: TenantContext, siteId: string, list: SiteAddressInput[]) {
    const s = this.scoped(t);
    const clean = list
      .map((a) => ({ id: a.id, label: a.label?.trim() || null, address: a.address.trim(), latitude: a.latitude ?? null, longitude: a.longitude ?? null }))
      .filter((a) => a.address);
    const existing = await s.selectFrom('discovery_site_addresses').select(['id', 'address']).where('site_id', '=', siteId).execute();
    const unused = new Map(existing.map((e) => [e.id, e]));
    const out: { id: string; label: string | null; address: string; latitude: number | null; longitude: number | null }[] = [];
    for (const [i, { id, ...a }] of clean.entries()) {
      const match = (id && unused.get(id)) || [...unused.values()].find((e) => sameE911Address(e.address, a.address));
      if (match) {
        unused.delete(match.id);
        out.push(
          await s
            .updateTable('discovery_site_addresses')
            .set({ ...a, sort_order: i })
            .where('id', '=', match.id)
            .returning(['id', 'label', 'address', 'latitude', 'longitude'])
            .executeTakeFirstOrThrow(),
        );
      } else {
        out.push(
          await s
            .insertInto('discovery_site_addresses')
            .values({ site_id: siteId, ...a, sort_order: i })
            .returning(['id', 'label', 'address', 'latitude', 'longitude'])
            .executeTakeFirstOrThrow(),
        );
      }
    }
    if (unused.size) await s.deleteFrom('discovery_site_addresses').where('id', 'in', [...unused.keys()]).execute();
    return out;
  }

  async updateSite(
    t: TenantContext,
    user: AuthedUser,
    id: string,
    patch: Partial<DiscoverySiteInput>,
    canReview: boolean,
  ) {
    assertCustomerWide(t, 'Sites');
    const e911 = takeE911Fields(patch);
    const { additionalAddresses: sentAddresses, ...sitePatch } = e911.rest;
    const set = cleanPatch(sitePatch);
    if ('sitecode' in set && set.sitecode == null) {
      throw new ConflictException('A site must have a site code.');
    }
    const before = await this.scoped(t).selectFrom('discovery_sites').selectAll().where('id', '=', id).executeTakeFirst();
    if (!before) throw new NotFoundException('site not found');
    const e911Before = siteE911(before, await this.addressesOf(t, id));
    if (e911.setting) set.e911_enabled = e911EnabledOf(e911.setting);
    if (e911.ask) set.e911_requested = e911RequestedOverrides(e911.ask, licensingOf(before.overview));
    let row;
    try {
      row = Object.keys(set).length
        ? await this.scoped(t).updateTable('discovery_sites').set(set).where('id', '=', id).returningAll().executeTakeFirst()
        : await this.scoped(t).selectFrom('discovery_sites').selectAll().where('id', '=', id).executeTakeFirst();
    } catch (e) {
      if (/duplicate key|unique/i.test((e as Error).message)) {
        throw new ConflictException(`A site with code "${patch.sitecode}" already exists.`);
      }
      throw e;
    }
    if (!row) throw new NotFoundException('site not found');
    const additionalAddresses = sentAddresses ? await this.saveAddresses(t, id, sentAddresses) : await this.addressesOf(t, id);
    await this.audit.tenant(t.schema, 'discovery.site_updated', {
      actor: actorOf(user),
      targetType: 'discovery_site',
      targetId: id,
    });
    // Only what actually changed is listed: the form sends every field, the E911 ones included.
    const changed = Object.keys(set).filter((k) => JSON.stringify((before as Record<string, unknown>)[k] ?? null) !== JSON.stringify(set[k] ?? null));
    if (changed.length || sentAddresses) {
      await this.trackChange(t, user, { siteId: id, entity: 'Site details', action: 'changed', label: row.sitecode, detail: [...changed, ...(sentAddresses ? ['additionalAddresses'] : [])].join(', ') });
    }
    // A confirmed civic address that no longer reads the same is no longer confirmed.
    let after = siteE911(row, additionalAddresses);
    if (e911Before.confirmation && !sameE911Address(e911Before.confirmation.text, after.addressText)) {
      row = (await this.scoped(t)
        .updateTable('discovery_sites')
        .set({ e911_address_confirmed_by: null, e911_address_confirmed_by_name: null, e911_address_confirmed_at: null, e911_address_confirmed_text: null })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow());
      after = siteE911(row, additionalAddresses);
      await this.trackChange(t, user, {
        siteId: id,
        entity: 'E911 address confirmation',
        action: 'removed',
        label: row.sitecode,
        detail: 'The address changed, so the site contact needs to confirm it again.',
      });
    }
    return { ...row, ...e911RowFields(after), additionalAddresses };
  }

  /* ------------------------------- E911 (C0) ------------------------------ */

  /** The site row and its E911 state, for the two Site Data E911 actions. Refused while E911 is off for the site. */
  /** The site and its E911 state, refused while E911 is off for it (or it is outside the caller's sites). */
  async e911SiteFor(t: TenantContext, siteId: string) {
    assertSiteInScope(t, siteId);
    const site = await this.scoped(t).selectFrom('discovery_sites').selectAll().where('id', '=', siteId).executeTakeFirst();
    if (!site) throw new NotFoundException('site not found');
    const e911 = siteE911(site, await this.addressesOf(t, siteId));
    if (!e911.on) throw new ConflictException('E911 is off for this site. It is switched on under Tenancy > Sites.');
    return { site, e911 };
  }

  /**
   * The site contact (or anyone who can write the site's data) confirms that the civic address is right, or takes the
   * confirmation back. The address is kept with it, so a later change to the address clears it (updateSite).
   */
  async confirmE911Address(t: TenantContext, user: AuthedUser, siteId: string, confirmed: boolean): Promise<SiteE911> {
    const { site, e911 } = await this.e911SiteFor(t, siteId);
    if (confirmed && !e911.addressText) throw new ConflictException('The site has no address to confirm yet.');
    const row = await this.scoped(t)
      .updateTable('discovery_sites')
      .set(
        confirmed
          ? {
              e911_address_confirmed_by: user.id,
              e911_address_confirmed_by_name: user.displayName || user.email,
              e911_address_confirmed_at: new Date().toISOString(),
              e911_address_confirmed_text: e911.addressText,
            }
          : { e911_address_confirmed_by: null, e911_address_confirmed_by_name: null, e911_address_confirmed_at: null, e911_address_confirmed_text: null },
      )
      .where('id', '=', siteId)
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.tenant(t.schema, confirmed ? 'discovery.e911_address_confirmed' : 'discovery.e911_address_unconfirmed', {
      actor: actorOf(user),
      targetType: 'discovery_site',
      targetId: siteId,
      detail: confirmed ? { address: e911.addressText } : undefined,
    });
    await this.trackChange(t, user, {
      siteId,
      entity: 'E911 address confirmation',
      action: confirmed ? 'added' : 'removed',
      label: site.sitecode,
      detail: confirmed ? e911.addressText : null,
    });
    return siteE911(row, await this.addressesOf(t, siteId));
  }

  /** Who is told of an emergency call at the site, in the customer's words. Design & Build turns it into the policy (C2). */
  async setE911Notification(t: TenantContext, user: AuthedUser, siteId: string, input: E911Notification): Promise<SiteE911> {
    const { site } = await this.e911SiteFor(t, siteId);
    const value: E911Notification = {
      mode: input.mode,
      notify: input.mode === 'none' ? [] : input.notify,
      dialOutNumber: input.mode === 'none' ? '' : (input.dialOutNumber ?? ''),
      note: input.note ?? '',
    };
    const row = await this.scoped(t)
      .updateTable('discovery_sites')
      .set({ e911_notification: value })
      .where('id', '=', siteId)
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.tenant(t.schema, 'discovery.e911_notification_updated', {
      actor: actorOf(user),
      targetType: 'discovery_site',
      targetId: siteId,
      detail: { mode: value.mode, entries: value.notify.length },
    });
    await this.trackChange(t, user, {
      siteId,
      entity: 'E911 notifications',
      action: 'changed',
      label: site.sitecode,
      detail: [value.mode, ...value.notify, value.dialOutNumber ? `dial out ${value.dialOutNumber}` : ''].filter(Boolean).join(', '),
    });
    return siteE911(row, await this.addressesOf(t, siteId));
  }

  async deleteSite(t: TenantContext, user: AuthedUser, id: string, canReview: boolean) {
    assertCustomerWide(t, 'Sites');
    const res = await this.scoped(t).deleteFrom('discovery_sites').where('id', '=', id).executeTakeFirst();
    if (!res.numDeletedRows) throw new NotFoundException('site not found');
    await this.audit.tenant(t.schema, 'discovery.site_deleted', {
      actor: actorOf(user),
      targetType: 'discovery_site',
      targetId: id,
    });
    return { ok: true };
  }

  /* Number ranges, inventory, calling policies, users, CAPs and resource
   * accounts now live in TelephonyService (data-collection.telephony.service). */

  /**
   * For the site-linked discovery tables (network / flows): a site contact may
   * only touch a row whose `site_id` is one of theirs. No-op for whole-customer
   * callers.
   */
  private async assertRowSiteInScope(
    t: TenantContext,
    table: 'discovery_network' | 'discovery_flows',
    id: string,
    notFound: string,
  ) {
    if (!t.siteScope) return;
    const row = await this.scoped(t)
      .selectFrom(table)
      .select('site_id')
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw new NotFoundException(notFound);
    assertSiteInScope(t, row.site_id);
  }

  /* ------------------------------- network ----------------------------- */

  async addNetwork(
    t: TenantContext,
    user: AuthedUser,
    input: DiscoveryNetworkInput,
    canReview: boolean,
  ) {
    assertSiteInScope(t, input.site_id ?? null);
    const where = input.site_id ? await e911PlaceColumnsFor(this.scoped(t), input.site_id, input.place) : { address_id: null, place_id: null };
    const row = await this.scoped(t)
      .insertInto('discovery_network')
      .values({
        ...where,
        site_id: input.site_id ?? null,
        scope: input.scope,
        subnet: input.subnet,
        mask: input.mask ?? null,
        location: input.location || null,
        vlan_id: input.vlan_id ?? null,
        network_type: input.network_type ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.tenant(t.schema, 'discovery.network_added', {
      actor: actorOf(user),
      targetType: 'discovery_network',
      targetId: row.id,
    });
    await this.trackChange(t, user, { siteId: row.site_id, entity: 'Network (E911)', action: 'added', label: row.subnet });
    return row;
  }

  async updateNetwork(
    t: TenantContext,
    user: AuthedUser,
    id: string,
    patch: Partial<DiscoveryNetworkInput>,
    canReview: boolean,
  ) {
    await this.assertRowSiteInScope(t, 'discovery_network', id, 'subnet not found');
    if ('site_id' in patch) assertSiteInScope(t, patch.site_id ?? null);
    const { place, ...rest } = patch;
    const set: Record<string, unknown> = cleanPatch(rest);
    if ('place' in patch || 'site_id' in patch) {
      // A place belongs to one site: it's checked against the site the subnet ends up on, and moving the subnet to another site
      // without picking a place there puts it at that site's main address.
      const prev = await this.scoped(t).selectFrom('discovery_network').select('site_id').where('id', '=', id).executeTakeFirst();
      const siteId = 'site_id' in patch ? (patch.site_id ?? null) : (prev?.site_id ?? null);
      const moved = siteId !== (prev?.site_id ?? null);
      const ref = 'place' in patch ? place : moved ? null : undefined;
      if (ref !== undefined) Object.assign(set, siteId ? await e911PlaceColumnsFor(this.scoped(t), siteId, ref) : { address_id: null, place_id: null });
    }
    const row = await this.scoped(t)
      .updateTable('discovery_network')
      .set(set)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst();
    if (!row) throw new NotFoundException('subnet not found');
    await this.audit.tenant(t.schema, 'discovery.network_updated', {
      actor: actorOf(user),
      targetType: 'discovery_network',
      targetId: id,
    });
    await this.trackChange(t, user, { siteId: row.site_id, entity: 'Network (E911)', action: 'changed', label: row.subnet });
    return row;
  }

  async deleteNetwork(t: TenantContext, user: AuthedUser, id: string, canReview: boolean) {
    await this.assertRowSiteInScope(t, 'discovery_network', id, 'subnet not found');
    const prev = await this.scoped(t).selectFrom('discovery_network').select(['site_id', 'subnet']).where('id', '=', id).executeTakeFirst();
    const res = await this.scoped(t).deleteFrom('discovery_network').where('id', '=', id).executeTakeFirst();
    if (!res.numDeletedRows) throw new NotFoundException('subnet not found');
    await this.audit.tenant(t.schema, 'discovery.network_deleted', {
      actor: actorOf(user),
      targetType: 'discovery_network',
      targetId: id,
    });
    await this.trackChange(t, user, { siteId: prev?.site_id, entity: 'Network (E911)', action: 'removed', label: prev?.subnet });
    return { ok: true };
  }

  /* -------------------------------- flows ------------------------------- */

  /**
   * A Call flow is the structured capture of a voice app, so saving one makes (or uses) that voice app's record: the Voice apps tab
   * and Design & Build then know about it. A resource account named as answering it joins the voice app.
   */
  private async voiceAppForFlow(t: TenantContext, input: { site_id?: string | null; kind: string; name: string; voice_app_id?: string | null }): Promise<string | null> {
    if (input.voice_app_id) return input.voice_app_id;
    if (!input.site_id || (input.kind !== 'auto_attendant' && input.kind !== 'call_queue')) return null;
    const app = await this.scoped(t)
      .insertInto('discovery_voice_apps')
      .values({ site_id: input.site_id, name: input.name, kind: input.kind })
      .returning('id')
      .executeTakeFirstOrThrow();
    return app.id;
  }

  private async joinVoiceApp(t: TenantContext, voiceAppId: string | null, resourceAccountId: string | null | undefined) {
    if (!voiceAppId || !resourceAccountId) return;
    const app = await this.scoped(t).selectFrom('discovery_voice_apps').select('site_id').where('id', '=', voiceAppId).executeTakeFirst();
    await this.scoped(t)
      .updateTable('discovery_resource_accounts')
      .set({ voice_app_id: voiceAppId, updated_at: new Date().toISOString() })
      .where('id', '=', resourceAccountId)
      .where('site_id', '=', app?.site_id ?? null)
      .execute();
  }

  /**
   * An auto attendant or call queue Call flow is always the capture of a voice app (voiceAppForFlow). One left without its voice app -
   * the voice app was deleted before deleting one also deleted its Call flow - gets it back: a voice app with the flow's name and kind,
   * and the flow's resource account joins it. Populate from Site Data runs this first, so such a flow still reaches Design & Build.
   * Returns how many were repaired.
   */
  async repairFlowVoiceApps(t: TenantContext, siteId?: string): Promise<number> {
    let q = this.scoped(t)
      .selectFrom('discovery_flows')
      .select(['id', 'site_id', 'kind', 'name', 'resource_account_id'])
      .where('voice_app_id', 'is', null)
      .where('site_id', 'is not', null)
      .where('kind', 'in', ['auto_attendant', 'call_queue']);
    if (siteId) q = q.where('site_id', '=', siteId);
    const orphans = await q.execute();
    for (const f of orphans) {
      const app = await this.scoped(t)
        .insertInto('discovery_voice_apps')
        .values({ site_id: f.site_id!, name: f.name, kind: f.kind as 'auto_attendant' | 'call_queue' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.scoped(t).updateTable('discovery_flows').set({ voice_app_id: app.id }).where('id', '=', f.id).execute();
      await this.joinVoiceApp(t, app.id, f.resource_account_id);
    }
    return orphans.length;
  }

  async addFlow(t: TenantContext, user: AuthedUser, input: DiscoveryFlowInput, canReview: boolean) {
    assertSiteInScope(t, input.site_id ?? null);
    const voiceAppId = await this.voiceAppForFlow(t, input);
    const row = await this.scoped(t)
      .insertInto('discovery_flows')
      .values({
        site_id: input.site_id ?? null,
        kind: input.kind,
        name: input.name,
        description: input.description || null,
        // The AA/CQ creation wizard's own POST (wizard.ts) - a plain
        // "Add" from the Call flows tab never sends these, so they stay
        // null (Source: Manual in the UI).
        wizard_answers: input.wizard_answers ?? null,
        wizard_version: input.wizard_version ?? null,
        voice_app_id: voiceAppId,
        resource_account_id: input.resource_account_id ?? null,
        editor: input.editor ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.joinVoiceApp(t, voiceAppId, input.resource_account_id);
    await this.audit.tenant(t.schema, 'discovery.flow_added', {
      actor: actorOf(user),
      targetType: 'discovery_flow',
      targetId: row.id,
    });
    await this.trackChange(t, user, { siteId: row.site_id, entity: 'Call flow', action: 'added', label: row.name });
    return row;
  }

  async updateFlow(
    t: TenantContext,
    user: AuthedUser,
    id: string,
    patch: Partial<DiscoveryFlowInput>,
    canReview: boolean,
  ) {
    await this.assertRowSiteInScope(t, 'discovery_flows', id, 'flow not found');
    if ('site_id' in patch) assertSiteInScope(t, patch.site_id ?? null);
    const before = await this.scoped(t).selectFrom('discovery_flows').select('resource_account_id').where('id', '=', id).executeTakeFirst();
    const row = await this.scoped(t)
      .updateTable('discovery_flows')
      .set({ ...cleanPatch(patch), updated_at: new Date().toISOString() })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst();
    if (!row) throw new NotFoundException('flow not found');
    // a flow saved before voice apps existed has none yet: it gets one now
    let voiceAppId = row.voice_app_id;
    if (!voiceAppId) {
      voiceAppId = await this.voiceAppForFlow(t, row);
      if (voiceAppId) await this.scoped(t).updateTable('discovery_flows').set({ voice_app_id: voiceAppId }).where('id', '=', id).execute();
    }
    if ('resource_account_id' in patch) {
      // the account the wizard no longer names leaves the voice app, so the Resource accounts tab agrees with the wizard
      const previous = before?.resource_account_id ?? null;
      if (previous && previous !== (patch.resource_account_id ?? null) && voiceAppId) {
        await this.scoped(t)
          .updateTable('discovery_resource_accounts')
          .set({ voice_app_id: null, updated_at: new Date().toISOString() })
          .where('id', '=', previous)
          .where('voice_app_id', '=', voiceAppId)
          .execute();
      }
      await this.joinVoiceApp(t, voiceAppId, patch.resource_account_id);
    }
    await this.audit.tenant(t.schema, 'discovery.flow_updated', {
      actor: actorOf(user),
      targetType: 'discovery_flow',
      targetId: id,
    });
    await this.trackChange(t, user, { siteId: row.site_id, entity: 'Call flow', action: 'changed', label: row.name });
    return { ...row, voice_app_id: voiceAppId };
  }

  async deleteFlow(t: TenantContext, user: AuthedUser, id: string, canReview: boolean) {
    await this.assertRowSiteInScope(t, 'discovery_flows', id, 'flow not found');
    const prev = await this.scoped(t).selectFrom('discovery_flows').select(['site_id', 'name', 'kind', 'voice_app_id']).where('id', '=', id).executeTakeFirst();
    const res = await this.scoped(t).deleteFrom('discovery_flows').where('id', '=', id).executeTakeFirst();
    if (!res.numDeletedRows) throw new NotFoundException('flow not found');
    // An auto attendant or call queue and its Call flow are one thing in Site Data: deleting the flow deletes its voice app too,
    // unless another flow still describes it. Its resource accounts stay, unlinked.
    if (prev?.voice_app_id && (prev.kind === 'auto_attendant' || prev.kind === 'call_queue')) {
      const others = await this.scoped(t).selectFrom('discovery_flows').select('id').where('voice_app_id', '=', prev.voice_app_id).executeTakeFirst();
      if (!others) {
        await this.scoped(t).deleteFrom('discovery_voice_apps').where('id', '=', prev.voice_app_id).execute();
        await this.audit.tenant(t.schema, 'discovery.voice_app_deleted', { actor: actorOf(user), targetType: 'discovery_voice_app', targetId: prev.voice_app_id, detail: { withCallFlow: id } });
      }
    }
    await this.audit.tenant(t.schema, 'discovery.flow_deleted', {
      actor: actorOf(user),
      targetType: 'discovery_flow',
      targetId: id,
    });
    await this.trackChange(t, user, { siteId: prev?.site_id, entity: 'Call flow', action: 'removed', label: prev?.name });
    return { ok: true };
  }
}
