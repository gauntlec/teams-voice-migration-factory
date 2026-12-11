import { BadRequestException, ConflictException, Injectable, Optional, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { planIdentityRows, planResourceAccountRows, platformDb, tenantDb, type PlannedIdentityRow } from '@tvmf/db';
import {
  buildAutoAttendantFlowGraphFromLive,
  can,
  contactLabel,
  type CallFlowAgentGroup,
  type CallFlowGraph,
  voicemailGroupUses,
  type CallFlowResourceAccount,
  HANDOVER_NOTE_SECTIONS,
  HANDOVER_SECTIONS,
  handoverScopeLabel,
  lineUriToNumber,
  NUMBER_RANGE_KIND_LABELS,
  verificationRowDifferences,
  type LiveIdentityState,
  noteSectionContent,
  nextHandoverVersionLabel,
  issuedHandoverVersionLabel,
  handoverFileName,
  sameHandoverScope,
  outstandingActionsContent,
  type HandoverApproval,
  type HandoverHistoryRow,
  selectSections,
  type HandoverBlock,
  type DiscoverySiteOverview,
  type HandoverNote,
  type HandoverAction,
  type HandoverActionCreateInput,
  type HandoverActionPatchInput,
  type HandoverNoteSection,
  type HandoverUnportedRange,
  type HandoverSiteRow,
  type SiteContacts,
  handoverSiteStatus,
  handoverActionOverdue,
  HANDOVER_REMINDER_MAX_DAYS,
  portStageText,
} from '@tvmf/shared';
import { AuditService } from '../../common/audit.service';
import type { AuthedUser, TenantContext } from '../../common/request';
import { DocumentBrandingService } from '../branding/document-branding.service';
import { BuildService } from '../build/build.service';
import { InjectDb, type Db } from '../../db/db.module';
import { assertCustomerWide } from '../data-collection/site-scope';
import { FilesService } from '../files/files.service';
import { HandoverDocumentService, type HandoverSectionContent, type HandoverSectionData } from './handover-document.service';
import { checkUploadedDocx, markUploadedIssued, relabelUploadedDraft, UploadedPackError } from './uploaded-pack';
import { e911HandoverBlocks } from './handover-e911';

/** An Entra object id anywhere in a row's text (agent groups, shared voicemail targets). */
const GUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** What a pack covers: the sites chosen (empty = every site) and the section keys chosen (empty = every section). */
export interface HandoverGenerateInput {
  notes?: string;
  /** what changed in this version (Document Control's Comments) */
  changeNote?: string;
  /** call flow diagrams uploaded for this pack, one per auto attendant */
  diagrams?: PackDiagram[];
  /** the cover's project line; the last pack's when not given */
  projectName?: string;
  siteIds?: string[];
  sectionKeys?: string[];
  /** go ahead although some port ranges on the pack's sites are not ported yet (see unportedRanges) */
  acceptUnported?: boolean;
}

export interface PackDiagram {
  name: string;
  fileId: string;
  width: number;
  height: number;
}

export interface HandoverNoteInput {
  sectionKey: HandoverNoteSection;
  siteId?: string | null;
  body: string;
}

/** The resolved site filter used by every section query. */
interface SiteScope {
  ids: string[];
  codes: string[];
}

/** "5 November 2026" - the pack's dates. */
const handoverDate = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** US Letter when every site in the pack is in the US or Canada, A4 otherwise (the template is Letter for US sites). */
const LETTER_COUNTRIES = /^(us|usa|united states( of america)?|ca|can|canada)$/i;

/** What the cover and page set-up need beyond the sections: the project line, the site line, the paper size. */
interface PackLayout {
  projectName: string | null;
  siteLabel: string;
  pageSize: 'letter' | 'a4';
}

/**
 * A queue action in words. The threshold means different things (Microsoft Learn, New-CsCallQueue): -OverflowThreshold is a number of
 * calls waiting in the queue, -TimeoutThreshold a number of seconds. The overflow used to print "(2s)" for two calls (feature request
 * "Service Handover Pack", item 6).
 */
function targetSummary(
  settings: QueueAction | null,
  threshold: 'calls' | 'seconds' = 'seconds',
  /** A shared voicemail target is a group's object id: its name, when known. */
  groupName: (id: string) => string | undefined = () => undefined,
): string {
  if (!settings?.action) return '—';
  const parts = [settings.action];
  if (settings.target) parts.push(`→ ${settings.action === 'SharedVoicemail' ? (groupName(settings.target.trim().toLowerCase()) ?? settings.target) : settings.target}`);
  else if (settings.action === 'SharedVoicemail' && settings.groupName?.trim()) parts.push(`→ ${settings.groupName.trim()} (group to be made)`);
  if (settings.threshold != null) parts.push(threshold === 'calls' ? `(${settings.threshold} ${settings.threshold === 1 ? 'call' : 'calls'} waiting)` : `(${settings.threshold}s)`);
  return parts.join(' ');
}

/** A call queue's overflow, timeout or no-agent setting, as Design & Build keeps it. */
type QueueAction = { action?: string; threshold?: number; target?: string | null; groupName?: string | null };

/** Staff who build packs see drafts and internal notes; everyone else only issued packs. */
function isPackAuthor(user: AuthedUser): boolean {
  return can(user.role, 'handover:generate');
}

/** The Generate dialog's internal note is for Voxshift only - not sent to customers. */
function withoutInternalNote<T extends { source: unknown }>(pack: T): T {
  const source = (pack.source ?? {}) as Record<string, unknown>;
  const { notes: _internal, ...rest } = source;
  return { ...pack, source: rest };
}

function jsonArrayLength(v: unknown): number {
  return Array.isArray(v) ? v.length : 0;
}

@Injectable()
export class HandoverService {
  constructor(
    @InjectDb() private readonly db: Db,
    private readonly files: FilesService,
    private readonly documentBuilder: HandoverDocumentService,
    private readonly audit: AuditService,
    /** whose branding packs carry (docs/BRANDING.md); optional so tests can leave it out (Voxshift's) */
    @Optional() private readonly branding?: DocumentBrandingService,
    /** the Validation issues listed under Deployment Issues; optional so tests can leave it out (no issues listed) */
    @Optional() private readonly build?: BuildService,
  ) {}

  /**
   * A pack covers the whole customer (every site's users, numbers and network
   * data), so a site contact - a customer user pinned to certain sites - can't
   * read, build or issue one. The files endpoint already refuses them the .docx.
   */
  async list(t: TenantContext, user: AuthedUser) {
    assertCustomerWide(t, 'The Service Handover pack');
    const staff = isPackAuthor(user);
    const rows = await tenantDb(this.db, t.schema)
      .selectFrom('handover_packs')
      .select(['id', 'version', 'version_label', 'status', 'generated_by', 'generated_at', 'file_id', 'issued_by', 'issued_at', 'source', 'created_at'])
      // A draft is still being prepared - customers only ever see issued packs.
      .$if(!staff, (qb) => qb.where('status', '=', 'issued'))
      .orderBy('version', 'desc')
      .execute();
    // who generated and issued each one, by name, for the site page's history
    const ids = [...new Set(rows.flatMap((r) => [r.generated_by, r.issued_by]).filter((x): x is string => !!x))];
    const names = new Map(ids.length ? (await platformDb(this.db).selectFrom('users').select(['id', 'display_name']).where('id', 'in', ids).execute()).map((u) => [u.id, u.display_name] as [string, string]) : []);
    const named = rows.map((r) => ({ ...r, generated_by_name: r.generated_by ? (names.get(r.generated_by) ?? null) : null, issued_by_name: r.issued_by ? (names.get(r.issued_by) ?? null) : null }));
    return staff ? named : named.map(withoutInternalNote);
  }

  async get(t: TenantContext, user: AuthedUser, id: string) {
    assertCustomerWide(t, 'The Service Handover pack');
    const scoped = tenantDb(this.db, t.schema);
    const [pack, sections] = await Promise.all([
      scoped.selectFrom('handover_packs').selectAll().where('id', '=', id).executeTakeFirst(),
      scoped.selectFrom('handover_sections').selectAll().where('pack_id', '=', id).orderBy('ordinal').execute(),
    ]);
    const staff = isPackAuthor(user);
    if (!pack || (!staff && pack.status !== 'issued')) throw new NotFoundException('handover pack not found');
    return { pack: staff ? pack : withoutInternalNote(pack), sections };
  }

  /** The customer's reminder interval in days (0 = reminders off). */
  private async reminderDays(t: TenantContext): Promise<number> {
    const row = await platformDb(this.db).selectFrom('tenants').select('handover_reminder_days').where('id', '=', t.id).executeTakeFirst();
    return row?.handover_reminder_days ?? 0;
  }

  /** The reminder setting and how many open actions are overdue, for the menu's count (staff). */
  async overdue(t: TenantContext): Promise<{ reminderDays: number; overdue: number }> {
    assertCustomerWide(t, 'The Service Handover pack');
    const reminderDays = await this.reminderDays(t);
    if (reminderDays === 0) return { reminderDays, overdue: 0 };
    const row = await tenantDb(this.db, t.schema)
      .selectFrom('handover_actions')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('done_at', 'is', null)
      .where(sql<boolean>`created_at <= now() - make_interval(days => ${reminderDays})`)
      .executeTakeFirst();
    return { reminderDays, overdue: Number(row?.n ?? 0) };
  }

  /** Remind after this many days (0 = off): the customer's setting, on the Service Handover page. */
  async setReminderDays(t: TenantContext, user: AuthedUser, days: number) {
    assertCustomerWide(t, 'The Service Handover pack');
    if (!Number.isInteger(days) || days < 0 || days > HANDOVER_REMINDER_MAX_DAYS) throw new BadRequestException(`Choose a number of days from 0 to ${HANDOVER_REMINDER_MAX_DAYS}.`);
    await platformDb(this.db).updateTable('tenants').set({ handover_reminder_days: days }).where('id', '=', t.id).execute();
    await this.audit.tenant(t.schema, 'handover.reminder_days_set', { actor: { id: user.id, email: user.email }, targetType: 'tenant', targetId: t.id, detail: { days } });
    return { reminderDays: days };
  }

  /**
   * Every site with its handover status (docs/HANDOVER-VIEW.md): set by the packs for that one site only. Customer users see issued
   * packs only, so a site whose only pack is a draft is "Not created" to them, and they don't see the outstanding actions.
   */
  async sites(t: TenantContext, user: AuthedUser): Promise<HandoverSiteRow[]> {
    assertCustomerWide(t, 'The Service Handover pack');
    const staff = isPackAuthor(user);
    const s = tenantDb(this.db, t.schema);
    const [sites, packs, actions] = await Promise.all([
      s.selectFrom('discovery_sites').select(['id', 'sitecode', 'name', 'country', 'region', 'overview']).orderBy('sitecode').execute(),
      s
        .selectFrom('handover_packs')
        .select(['version', 'version_label', 'status', 'generated_by', 'generated_at', 'issued_by', 'issued_at', 'created_at', 'source'])
        .$if(!staff, (qb) => qb.where('status', '=', 'issued'))
        .execute(),
      staff
        ? this.reminderDays(t).then((days) =>
            s
              .selectFrom('handover_actions')
              .select((eb) => [
                'site_id',
                eb.fn.countAll<string>().as('total'),
                sql<string>`count(*) filter (where done_at is null)`.as('open'),
                sql<string>`count(*) filter (where done_at is null and ${days} > 0 and created_at <= now() - make_interval(days => ${days}))`.as('overdue'),
              ])
              .groupBy('site_id')
              .execute(),
          )
        : Promise.resolve([]),
    ]);

    const packsBySite = new Map<string, typeof packs>();
    for (const p of packs) {
      const ids = ((p.source ?? {}) as { siteIds?: string[] }).siteIds ?? [];
      if (ids.length !== 1) continue;
      packsBySite.set(ids[0]!, [...(packsBySite.get(ids[0]!) ?? []), p]);
    }
    const count = (siteId: string | null) => {
      const r = actions.find((a) => a.site_id === siteId);
      return { open: Number(r?.open ?? 0), total: Number(r?.total ?? 0), overdue: Number(r?.overdue ?? 0) };
    };
    const everySite = count(null);

    // Provider PMs: the overview's contacts, or (older overviews) the project managers among its assigned staff.
    const overviews = sites.map((x) => (x.overview ?? {}) as DiscoverySiteOverview);
    const statuses = sites.map((x) => handoverSiteStatus(packsBySite.get(x.id) ?? []));
    const userIds = new Set<string>();
    for (const o of overviews) for (const id of o.contacts ? (o.contacts.providerPm ?? []).map((c) => c.userId) : (o.assignedUserIds ?? [])) if (id) userIds.add(id);
    for (const st of statuses) if (st.lastChange?.byId) userIds.add(st.lastChange.byId);
    const users = userIds.size
      ? new Map((await platformDb(this.db).selectFrom('users').select(['id', 'display_name', 'role']).where('id', 'in', [...userIds]).execute()).map((u) => [u.id, u]))
      : new Map<string, { id: string; display_name: string; role: string }>();
    const providerPms = (o: DiscoverySiteOverview): string[] => {
      const list: SiteContacts['providerPm'] = o.contacts
        ? (o.contacts.providerPm ?? [])
        : (o.assignedUserIds ?? []).filter((id) => users.get(id)?.role === 'PROJECT_MANAGER').map((userId) => ({ userId }));
      return (list ?? []).map((c) => contactLabel(c, c.userId ? users.get(c.userId)?.display_name : null));
    };

    return sites.map((x, i) => {
      const st = statuses[i]!;
      const own = count(x.id);
      return {
        id: x.id,
        sitecode: x.sitecode,
        name: x.name,
        country: x.country,
        region: x.region,
        status: st.status,
        latestVersion: st.latestVersion,
        issuedVersion: st.issuedVersion,
        lastChange: st.lastChange ? { at: st.lastChange.at.toISOString(), by: st.lastChange.byId ? (users.get(st.lastChange.byId)?.display_name ?? null) : null, what: st.lastChange.what } : null,
        actions: staff ? { open: own.open + everySite.open, total: own.total + everySite.total, overdue: own.overdue + everySite.overdue } : null,
        providerPms: providerPms(overviews[i]!),
      };
    });
  }

  /** The sites a pack is limited to, checked against this tenant. No ids = every site (null). */
  private async resolveScope(t: TenantContext, siteIds?: string[]): Promise<SiteScope | null> {
    const wanted = [...new Set(siteIds ?? [])];
    if (wanted.length === 0) return null;
    const rows = await tenantDb(this.db, t.schema).selectFrom('discovery_sites').select(['id', 'sitecode']).where('id', 'in', wanted).execute();
    if (rows.length !== wanted.length) throw new BadRequestException('One or more of the chosen sites does not exist in this customer.');
    return { ids: rows.map((r) => r.id), codes: rows.map((r) => r.sitecode) };
  }

  /**
   * The call flows to draw for a pack: what Teams has (Discovery's last read), as this is the as-built document. One graph per auto
   * attendant the sites have that is live, starting from those with a phone number and leaving out one already inside another's
   * graph (a Main Number's graph follows its transfers, so its Overflow attendant is on the same picture). Built here because the
   * names of a queue's agents need the whole user list, which is far too big to send to a browser on a large tenant.
   */
  async callFlowGraphs(t: TenantContext, siteIds?: string[]): Promise<{ name: string; graph: CallFlowGraph }[]> {
    assertCustomerWide(t, 'The Service Handover pack');
    const s = tenantDb(this.db, t.schema);
    const scope = await this.resolveScope(t, siteIds);
    const designed = await s
      .selectFrom('build_auto_attendants')
      .select('name')
      .$if(!!scope, (q) => q.where('site_id', 'in', scope!.ids))
      .execute();
    if (designed.length === 0) return [];
    const wanted = new Set(designed.map((a) => a.name.toLowerCase()));
    const objects = await s.selectFrom('tenant_objects').select(['object_type', 'object_key', 'display_name', 'data']).where('object_type', 'in', ['auto_attendant', 'call_queue', 'schedule', 'resource_account']).where('removed_at', 'is', null).execute();
    const live = (type: string) => objects.filter((o) => o.object_type === type).map((o) => ({ name: o.display_name ?? o.object_key, data: (o.data ?? {}) as Record<string, unknown> }));
    const autoAttendants = live('auto_attendant');
    const callQueues = live('call_queue');
    const schedules = objects.filter((o) => o.object_type === 'schedule').map((o) => ({ key: o.object_key, data: (o.data ?? {}) as Record<string, unknown> }));
    const resourceAccounts = new Map<string, CallFlowResourceAccount>(
      objects
        .filter((o) => o.object_type === 'resource_account')
        .map((o) => {
          const d = (o.data ?? {}) as Record<string, unknown>;
          return [o.object_key.toLowerCase(), { name: o.display_name ?? null, upn: typeof d.UserPrincipalName === 'string' ? d.UserPrincipalName : null, number: typeof d.PhoneNumber === 'string' && d.PhoneNumber ? d.PhoneNumber : null }];
        }),
    );
    // Agents and transfer targets are Entra ids. A user since removed from the sync still has a name, better than a shortened id; a current one wins.
    const users = await s.selectFrom('tenant_users').select(['entra_id', 'upn', 'removed_at']).where('entra_id', 'is not', null).orderBy(sql`removed_at is null`).execute();
    const usersByEntraId = new Map(users.map((u) => [u.entra_id!.toLowerCase(), u.upn]));
    // Groups the queues and attendants use (agent groups, shared voicemail), named and with their members, so the pack shows names, not ids.
    const groupsById = await this.groupsUsedBy(s, [...callQueues, ...autoAttendants].map((o) => o.data));

    const hasNumber = (data: Record<string, unknown>) => (Array.isArray(data.ApplicationInstances) ? (data.ApplicationInstances as unknown[]) : []).some((id) => typeof id === 'string' && !!resourceAccounts.get(id.toLowerCase())?.number);
    const ordered = autoAttendants
      .filter((a) => wanted.has(a.name.toLowerCase()))
      .sort((a, b) => Number(hasNumber(b.data)) - Number(hasNumber(a.data)) || a.name.localeCompare(b.name));
    const drawn = new Set<string>();
    const out: { name: string; graph: CallFlowGraph }[] = [];
    for (const aa of ordered) {
      const identity = typeof aa.data.Identity === 'string' ? aa.data.Identity.toLowerCase() : null;
      if (identity && drawn.has(identity)) continue;
      const graph = buildAutoAttendantFlowGraphFromLive(aa, autoAttendants, callQueues, schedules, usersByEntraId, resourceAccounts, groupsById);
      for (const n of graph.nodes) if (n.id.startsWith('aa:')) drawn.add(n.id.slice('aa:'.length).toLowerCase());
      if (graph.nodes.length) out.push({ name: aa.name, graph });
    }
    return out;
  }

  /**
   * The Microsoft 365 groups named anywhere in these rows (any object id that is a known group: agent groups, shared voicemail targets), by
   * lower-case id, with their members when Discovery has read them. Only the ids found are looked up: a big tenant has thousands of groups.
   */
  private async groupsUsedBy(s: ReturnType<typeof tenantDb>, rows: unknown[]): Promise<Map<string, CallFlowAgentGroup>> {
    const ids = [...new Set(rows.flatMap((r) => JSON.stringify(r ?? null).match(GUID_IN_TEXT) ?? []).map((id) => id.toLowerCase()))];
    if (!ids.length) return new Map();
    const found = await s.selectFrom('tenant_groups').select(['object_id', 'display_name', 'members']).where('object_id', 'in', ids).execute();
    return new Map(
      found.map((g): [string, CallFlowAgentGroup] => [
        g.object_id.toLowerCase(),
        Array.isArray(g.members) ? { name: g.display_name, members: g.members.map((m) => m.name) } : { name: g.display_name },
      ]),
    );
  }

  /**
   * Section 13's rows: every shared voicemail group the voice apps on these sites (all sites when `siteIds` is null) send calls to, one row per
   * group, with where it is used. Names, addresses and members come from Discovery's group list (read with Microsoft Graph); a group not in
   * that list shows its id, and a group Site Data asked for that isn't chosen yet is listed as still to be made.
   */
  private async voicemailGroupRows(s: ReturnType<typeof tenantDb>, siteIds: string[] | null): Promise<{ name: string; email: string; members: string; usedBy: string }[]> {
    if (siteIds && !siteIds.length) return [];
    const [aas, cqs] = await Promise.all([
      s
        .selectFrom('build_auto_attendants')
        .select(['name', 'operator', 'default_call_flow', 'after_hours_call_flow', 'holiday_call_flows'])
        .$if(!!siteIds, (q) => q.where('site_id', 'in', siteIds!))
        .orderBy('name')
        .execute(),
      s
        .selectFrom('build_call_queues')
        .select(['name', 'overflow', 'timeout', 'no_agent_action'])
        .$if(!!siteIds, (q) => q.where('site_id', 'in', siteIds!))
        .orderBy('name')
        .execute(),
    ]);
    const uses = voicemailGroupUses(aas as unknown as Parameters<typeof voicemailGroupUses>[0], cqs as unknown as Parameters<typeof voicemailGroupUses>[1]);
    if (!uses.length) return [];
    const ids = [...new Set(uses.flatMap((u) => (u.groupId ? [u.groupId] : [])))];
    const groups = new Map(
      ids.length
        ? (await s.selectFrom('tenant_groups').select(['object_id', 'display_name', 'mail', 'members']).where('object_id', 'in', ids).execute()).map((g) => [g.object_id.toLowerCase(), g])
        : [],
    );
    const byKey = new Map<string, { name: string; email: string; members: string; usedBy: string[] }>();
    for (const u of uses) {
      const key = u.groupId ?? `to-make:${u.groupName!.toLowerCase()}`;
      let row = byKey.get(key);
      if (!row) {
        const g = u.groupId ? groups.get(u.groupId) : undefined;
        const members = Array.isArray(g?.members) ? g.members.map((m) => m.name) : null;
        row = {
          name: g?.display_name ?? (u.groupId ? u.groupId : `${u.groupName} (still to be made)`),
          email: g?.mail ?? '—',
          members: members ? (members.length ? `${members.slice(0, 20).join('\n')}${members.length > 20 ? `\nand ${members.length - 20} more` : ''}` : 'No members') : '—',
          usedBy: [],
        };
        byKey.set(key, row);
      }
      if (!row.usedBy.includes(u.usedBy)) row.usedBy.push(u.usedBy);
    }
    return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name)).map((r) => ({ ...r, usedBy: r.usedBy.join('\n') }));
  }

  /** Keeps a call flow diagram the browser drew for a pack it is about to generate. Only a PNG is accepted. */
  async uploadDiagram(t: TenantContext, user: AuthedUser, file: { originalname: string; buffer: Buffer } | undefined) {
    assertCustomerWide(t, 'The Service Handover pack');
    if (!file) throw new BadRequestException('Choose a diagram to upload.');
    if (file.buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new BadRequestException('A call flow diagram must be a PNG picture.');
    const stored = await this.files.store(t, {
      category: 'handover_diagram',
      sourceType: 'handover_diagram',
      sourceId: randomUUID(),
      siteId: null,
      filename: file.originalname || 'call-flow.png',
      contentType: 'image/png',
      data: file.buffer,
      uploadedBy: user.id,
    });
    return { fileId: stored.id };
  }

  /** The diagrams named in a generate request that really are this customer's stored diagrams. */
  private async knownDiagrams(t: TenantContext, diagrams: PackDiagram[] | undefined): Promise<PackDiagram[]> {
    if (!diagrams?.length) return [];
    const rows = await tenantDb(this.db, t.schema).selectFrom('files').select('id').where('category', '=', 'handover_diagram').where('id', 'in', diagrams.map((d) => d.fileId)).execute();
    const known = new Set(rows.map((r) => r.id));
    return diagrams.filter((d) => known.has(d.fileId));
  }

  /** The bytes of the pictures a pack's sections name, for the document. One that can't be read is left out, never failing the pack. */
  private async packImages(t: TenantContext, sections: { content: HandoverSectionContent }[]): Promise<Map<string, Buffer>> {
    const out = new Map<string, Buffer>();
    for (const sec of sections) {
      if (sec.content.kind !== 'blocks') continue;
      for (const b of sec.content.blocks) {
        if (b.kind !== 'image' || out.has(b.fileId)) continue;
        try {
          out.set(b.fileId, (await this.files.readBytes(t, b.fileId)).data);
        } catch {
          // drawn without it: the document says the diagram isn't available
        }
      }
    }
    return out;
  }

  /**
   * The cover's site line (one site's name, else "All sites" or the site codes) and the paper size, from the pack's sites;
   * the project line as given, else the last pack's.
   */
  private async packLayout(t: TenantContext, scope: SiteScope | null, projectName: string | undefined): Promise<PackLayout> {
    const s = tenantDb(this.db, t.schema);
    let q = s.selectFrom('discovery_sites').select(['sitecode', 'name', 'country']);
    if (scope) q = q.where('id', 'in', scope.ids);
    const sites = await q.execute();
    const siteLabel = sites.length === 1 ? sites[0]!.name || sites[0]!.sitecode : scope ? handoverScopeLabel(scope.codes) : 'All sites';
    const pageSize = sites.length > 0 && sites.every((x) => x.country && LETTER_COUNTRIES.test(x.country.trim())) ? 'letter' : 'a4';
    let project = projectName?.trim() || null;
    if (projectName === undefined) {
      const last = await s.selectFrom('handover_packs').select('source').orderBy('version', 'desc').limit(1).executeTakeFirst();
      project = ((last?.source ?? {}) as { projectName?: string | null }).projectName ?? null;
    }
    return { projectName: project, siteLabel, pageSize };
  }

  /**
   * Port ranges on the pack's sites (none chosen = every site) whose port is not marked complete. Asked before a draft is made
   * (bug report "Service Handover - Pre creation check"): the pack hands over the service, and these numbers are not on Teams yet.
   */
  async unportedRanges(t: TenantContext, siteIds?: string[]): Promise<HandoverUnportedRange[]> {
    assertCustomerWide(t, 'The Service Handover pack');
    const scope = await this.resolveScope(t, siteIds);
    const rows = await tenantDb(this.db, t.schema)
      .selectFrom('discovery_number_ranges as r')
      .innerJoin('discovery_sites as ds', 'ds.sitecode', 'r.sitecode')
      // the FOC date as text: a date column comes back as a Date, and portStageText reads YYYY-MM-DD
      .select(['ds.sitecode as sitecode', 'ds.name as siteName', 'r.range_start as start', 'r.range_end as end', 'r.kind', 'r.port_status', 'r.port_submitted_to_carrier_at', 'r.port_completed_at'])
      .select(sql<string | null>`to_char(r.port_foc_date, 'YYYY-MM-DD')`.as('port_foc_date'))
      .where('r.kind', '=', 'port')
      .where('r.port_completed_at', 'is', null)
      .$if(!!scope, (q) => q.where('ds.id', 'in', scope!.ids))
      .orderBy('ds.sitecode')
      .orderBy('r.range_start')
      .execute();
    return rows.map((r) => ({ sitecode: r.sitecode, siteName: r.siteName, start: r.start, end: r.end, stage: portStageText(r) }));
  }

  async generate(t: TenantContext, user: AuthedUser, body: HandoverGenerateInput) {
    assertCustomerWide(t, 'The Service Handover pack');
    const scoped = tenantDb(this.db, t.schema);
    const scope = await this.resolveScope(t, body.siteIds);
    if (!body.acceptUnported) {
      const ranges = await this.unportedRanges(t, body.siteIds);
      if (ranges.length) {
        throw new ConflictException({
          code: 'confirm_unported',
          ranges,
          message: `${ranges.length === 1 ? 'A number range on these sites has' : `${ranges.length} number ranges on these sites have`} not been ported yet. Create the draft anyway?`,
        });
      }
    }
    const layout = await this.packLayout(t, scope, body.projectName);
    const customerLogo = (await this.branding?.customerLogo(t.id)) ?? null;
    // Sections are read before the transaction so the lock is held only for the writes.
    const brand = await this.branding?.forDocuments(t.id);
    const built = await this.buildSections(t, scope, brand?.name, await this.knownDiagrams(t, body.diagrams));
    const sections = selectSections(built.sections, body.sectionKeys);
    if (sections.length === 0) throw new BadRequestException('Choose at least one section for the pack.');
    const generatedAt = new Date();
    const packId = randomUUID();
    const scopeLabel = handoverScopeLabel(scope?.codes);

    // The version read and the pack + section inserts share one transaction under
    // an advisory lock, so two concurrent Generate requests can't both take the
    // same max(version) + 1, and a failed insert can't leave a half-written pack.
    const { pack, version, versionLabel, data } = await this.db.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(hashtext(${t.schema} || ':handover_pack'))`.execute(trx);
      const s = tenantDb(trx, t.schema);
      const last = await s.selectFrom('handover_packs').select((eb) => eb.fn.max('version').as('v')).executeTakeFirst();
      const version = Number(last?.v ?? 0) + 1;
      const versionLabel = nextHandoverVersionLabel(await this.packsForSites(s, scope?.ids ?? []));
      const history = await this.historyRows(s, scope?.ids ?? [], version, {
        author: user.displayName,
        version: `${versionLabel} (draft)`,
        date: handoverDate(generatedAt),
        comments: body.changeNote?.trim() || 'Draft for review',
      });

      const data = await this.documentBuilder.build({
        brand,
        images: await this.packImages(t, sections),
        customerLogo,
        ...layout,
        tenantName: t.name,
        version,
        versionLabel,
        history,
        generatedBy: user.displayName,
        generatedAt,
        scope: scopeLabel,
        sections,
        liveAsOf: built.liveAsOf ? new Date(built.liveAsOf) : null,
        status: { kind: 'draft' },
      });

      const pack = await s
        .insertInto('handover_packs')
        .values({
          id: packId,
          version,
          version_label: versionLabel,
          status: 'draft',
          generated_by: user.id,
          generated_at: generatedAt.toISOString(),
          source: {
            notes: body.notes ?? null,
            changeNote: body.changeNote?.trim() || null,
            // the cover's project and site lines and the paper size, so issuing draws the same front page
            ...layout,
            snapshotAt: generatedAt.toISOString(),
            siteIds: scope?.ids ?? [],
            siteCodes: scope?.codes ?? [],
            sectionKeys: sections.map((x) => x.key),
            // when Discovery last read Teams - the "live" every as-built table is checked against
            liveAsOf: built.liveAsOf,
          },
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      await s
        .insertInto('handover_sections')
        .values(sections.map((sec, i) => ({ pack_id: pack.id, key: sec.key, title: sec.title, ordinal: i, content: sec.content })))
        .execute();

      return { pack, version, versionLabel, data };
    });

    let file;
    try {
      file = await this.files.store(t, {
        category: 'handover_pack',
        sourceType: 'handover_pack',
        sourceId: pack.id,
        siteId: null,
        filename: handoverFileName(scope?.codes, versionLabel),
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        data,
        uploadedBy: user.id,
        metadata: { version },
      });
    } catch (err) {
      // Don't leave a draft pack behind with no file to download (sections cascade).
      await scoped.deleteFrom('handover_packs').where('id', '=', pack.id).execute();
      throw err;
    }

    const updated = await scoped
      .updateTable('handover_packs')
      .set({ file_id: file.id })
      .where('id', '=', pack.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    await this.audit.tenant(t.schema, 'handover.pack_generated', {
      actor: { id: user.id, email: user.email },
      targetType: 'handover_pack',
      targetId: pack.id,
      detail: { version, fileId: file.id, scope: scopeLabel, sections: sections.length },
    });

    return { ...updated, sections: sections.length };
  }

  /**
   * Locks a draft pack as final. The pack's .docx was generated when the draft was
   * created, so this records who issued it and when rather than regenerating.
   */
  /**
   * A pack edited in Word, uploaded as the next version of the same sites' pack (docs/HANDOVER-VIEW.md step 3). It is a draft like any
   * other and is issued the usual way, as uploaded: Voxshift doesn't rebuild it, it only moves the version and DRAFT markings.
   */
  async upload(t: TenantContext, user: AuthedUser, baseId: string, file: { originalname: string; buffer: Buffer } | undefined, changeNote?: string) {
    assertCustomerWide(t, 'The Service Handover pack');
    if (!file) throw new BadRequestException('Choose the edited Word document to upload.');
    const scoped = tenantDb(this.db, t.schema);
    const base = await scoped.selectFrom('handover_packs').selectAll().where('id', '=', baseId).executeTakeFirst();
    if (!base) throw new NotFoundException('handover pack not found');
    let zip;
    try {
      zip = await checkUploadedDocx(file.buffer, file.originalname);
    } catch (e) {
      if (e instanceof UploadedPackError) throw new BadRequestException(e.message);
      throw e;
    }
    const baseSource = (base.source ?? {}) as Record<string, unknown> & { siteIds?: string[]; siteCodes?: string[] };
    const { notes: _notes, approval: _approval, changeNote: _change, ...kept } = baseSource;
    const uploadedAt = new Date();
    const packId = randomUUID();

    const { pack, version, versionLabel } = await this.db.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(hashtext(${t.schema} || ':handover_pack'))`.execute(trx);
      const s = tenantDb(trx, t.schema);
      const last = await s.selectFrom('handover_packs').select((eb) => eb.fn.max('version').as('v')).executeTakeFirst();
      const version = Number(last?.v ?? 0) + 1;
      const versionLabel = nextHandoverVersionLabel(await this.packsForSites(s, baseSource.siteIds ?? []));
      const pack = await s
        .insertInto('handover_packs')
        .values({
          id: packId,
          version,
          version_label: versionLabel,
          status: 'draft',
          generated_by: user.id,
          generated_at: uploadedAt.toISOString(),
          source: {
            ...kept,
            origin: 'uploaded',
            uploadedFrom: { id: base.id, version: base.version_label ?? String(base.version) },
            uploadedFileName: file.originalname.slice(0, 200),
            changeNote: changeNote?.trim() || null,
            snapshotAt: uploadedAt.toISOString(),
          },
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return { pack, version, versionLabel };
    });

    let stored;
    try {
      stored = await this.files.store(t, {
        category: 'handover_pack',
        sourceType: 'handover_pack',
        sourceId: pack.id,
        siteId: null,
        filename: handoverFileName(baseSource.siteCodes, versionLabel),
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        data: await relabelUploadedDraft(zip, versionLabel),
        uploadedBy: user.id,
        metadata: { version, uploaded: true },
      });
    } catch (err) {
      await scoped.deleteFrom('handover_packs').where('id', '=', pack.id).execute();
      throw err;
    }
    const updated = await scoped.updateTable('handover_packs').set({ file_id: stored.id }).where('id', '=', pack.id).returningAll().executeTakeFirstOrThrow();
    await this.audit.tenant(t.schema, 'handover.pack_uploaded', {
      actor: { id: user.id, email: user.email },
      targetType: 'handover_pack',
      targetId: pack.id,
      detail: { version, versionLabel, fileId: stored.id, from: base.id, fileName: file.originalname.slice(0, 200) },
    });
    return updated;
  }

  async issue(t: TenantContext, user: AuthedUser, id: string, body: { approverCompany?: string; approverName?: string; approvalDate?: string } = {}) {
    assertCustomerWide(t, 'The Service Handover pack');
    const scoped = tenantDb(this.db, t.schema);
    const pack = await scoped.selectFrom('handover_packs').select(['id', 'version', 'status', 'file_id']).where('id', '=', id).executeTakeFirst();
    if (!pack) throw new NotFoundException('handover pack not found');
    if (pack.status === 'issued') throw new ConflictException('This pack has already been issued.');
    if (!pack.file_id) throw new BadRequestException('This pack has no document, so it cannot be issued. Generate it again.');

    // The draft's document says DRAFT, so issuing re-renders it from the pack's
    // saved sections (the same snapshot - nothing is re-read from live data)
    // with who issued it and when. Before, the issued pack kept the draft's
    // file, so a draft sent out early looked exactly like the final one.
    const full = await scoped.selectFrom('handover_packs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    if (((full.source ?? {}) as { origin?: string }).origin === 'uploaded') return this.issueUploaded(t, user, full);
    const savedSections = await scoped.selectFrom('handover_sections').selectAll().where('pack_id', '=', id).orderBy('ordinal').execute();
    const author = await platformDb(this.db).selectFrom('users').select('display_name').where('id', '=', full.generated_by).executeTakeFirst();
    const issuedAt = new Date();
    const source = (full.source ?? {}) as { siteCodes?: string[]; siteIds?: string[]; liveAsOf?: string | null; changeNote?: string | null } & Partial<PackLayout>;
    const brand = await this.branding?.forDocuments(t.id);
    const versionLabel = issuedHandoverVersionLabel(full.version_label, await this.packsForSites(scoped, source.siteIds ?? []));
    // Approvals & Sign-Off: who approved it, as entered when issuing (the company defaults to the pack's brand)
    const approval: HandoverApproval = {
      company: body.approverCompany?.trim() || brand?.name || 'Voxshift',
      name: body.approverName?.trim() || '',
      date: body.approvalDate ?? issuedAt.toISOString().slice(0, 10),
    };
    const history = await this.historyRows(scoped, source.siteIds ?? [], full.version, {
      author: author?.display_name ?? 'Voxshift',
      version: versionLabel,
      date: handoverDate(issuedAt),
      comments: source.changeNote || 'Issued',
    });
    const data = await this.documentBuilder.build({
      brand,
      images: await this.packImages(
        t,
        savedSections.map((sec) => ({ content: sec.content as HandoverSectionContent })),
      ),
      versionLabel,
      approval,
      history,
      customerLogo: (await this.branding?.customerLogo(t.id)) ?? null,
      projectName: source.projectName ?? null,
      siteLabel: source.siteLabel ?? handoverScopeLabel(source.siteCodes),
      pageSize: source.pageSize ?? 'a4',
      tenantName: t.name,
      version: full.version,
      generatedBy: author?.display_name ?? 'Voxshift',
      generatedAt: new Date(full.generated_at ?? full.created_at),
      scope: handoverScopeLabel(source.siteCodes),
      sections: savedSections.map((sec) => ({ key: sec.key, title: sec.title, content: sec.content as HandoverSectionContent })),
      liveAsOf: source.liveAsOf ? new Date(source.liveAsOf) : null,
      status: { kind: 'issued', issuedBy: user.displayName, issuedAt },
    });
    const file = await this.files.store(t, {
      category: 'handover_pack',
      sourceType: 'handover_pack',
      sourceId: id,
      siteId: null,
      filename: handoverFileName(source.siteCodes, versionLabel),
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data,
      uploadedBy: user.id,
      metadata: { version: full.version, versionLabel, issued: true },
    });

    // Guarded on status so two people issuing at once cannot both succeed.
    const updated = await scoped
      .updateTable('handover_packs')
      .set({ status: 'issued', issued_by: user.id, issued_at: issuedAt.toISOString(), file_id: file.id, version_label: versionLabel, source: JSON.stringify({ ...source, approval }) as never })
      .where('id', '=', id)
      .where('status', '=', 'draft')
      .returningAll()
      .executeTakeFirst();
    if (!updated) throw new ConflictException('This pack was just issued by someone else.');

    await this.audit.tenant(t.schema, 'handover.pack_issued', {
      actor: { id: user.id, email: user.email },
      targetType: 'handover_pack',
      targetId: id,
      detail: { version: pack.version, versionLabel, approval },
    });
    return updated;
  }

  /**
   * Issues an uploaded pack as it was uploaded, with Voxshift's DRAFT markings taken out and its version set. If anything else still says
   * DRAFT, it isn't issued: the person fixes it in Word and uploads it again. Approvals and Document Control are whatever the document has.
   */
  private async issueUploaded(t: TenantContext, user: AuthedUser, full: { id: string; version: number; version_label: string | null; file_id: string | null; source: unknown }) {
    const scoped = tenantDb(this.db, t.schema);
    const source = (full.source ?? {}) as { siteIds?: string[]; siteCodes?: string[] };
    const versionLabel = issuedHandoverVersionLabel(full.version_label, await this.packsForSites(scoped, source.siteIds ?? []));
    const { data: uploaded } = await this.files.readBytes(t, full.file_id!);
    const { data, draftLeft } = await markUploadedIssued(uploaded, versionLabel);
    if (draftLeft) {
      throw new ConflictException({
        code: 'draft_marking_left',
        message: 'The document still says DRAFT somewhere Voxshift didn’t put it. Take it out in Word, upload the document again, and issue that version.',
      });
    }
    const issuedAt = new Date();
    const file = await this.files.store(t, {
      category: 'handover_pack',
      sourceType: 'handover_pack',
      sourceId: full.id,
      siteId: null,
      filename: handoverFileName(source.siteCodes, versionLabel),
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data,
      uploadedBy: user.id,
      metadata: { version: full.version, versionLabel, issued: true, uploaded: true },
    });
    const updated = await scoped
      .updateTable('handover_packs')
      .set({ status: 'issued', issued_by: user.id, issued_at: issuedAt.toISOString(), file_id: file.id, version_label: versionLabel })
      .where('id', '=', full.id)
      .where('status', '=', 'draft')
      .returningAll()
      .executeTakeFirst();
    if (!updated) throw new ConflictException('This pack was just issued by someone else.');
    await this.audit.tenant(t.schema, 'handover.pack_issued', {
      actor: { id: user.id, email: user.email },
      targetType: 'handover_pack',
      targetId: full.id,
      detail: { version: full.version, versionLabel, uploaded: true },
    });
    return updated;
  }

  /**
   * Document Control: the customer's earlier packs covering the same sites, oldest first, then this one. Each row is who
   * generated it, its version (a draft says so), when, and what changed (the note given when generating).
   */
  /** The packs for exactly these sites: each site's packs have their own version numbers. */
  private async packsForSites(s: ReturnType<typeof tenantDb>, siteIds: string[]) {
    const packs = await s.selectFrom('handover_packs').select(['status', 'version_label', 'source']).execute();
    return packs.filter((p) => sameHandoverScope(((p.source ?? {}) as { siteIds?: string[] }).siteIds, siteIds));
  }

  private async historyRows(s: ReturnType<typeof tenantDb>, siteIds: string[], version: number, current: HandoverHistoryRow): Promise<HandoverHistoryRow[]> {
    const rows = (await s.selectFrom('handover_packs').select(['version', 'version_label', 'status', 'generated_by', 'generated_at', 'issued_at', 'created_at', 'source']).where('version', '<', version).orderBy('version').execute()).filter((r) =>
      sameHandoverScope(((r.source ?? {}) as { siteIds?: string[] }).siteIds, siteIds),
    );
    const ids = [...new Set(rows.map((r) => r.generated_by))];
    const names = new Map(ids.length ? (await platformDb(this.db).selectFrom('users').select(['id', 'display_name']).where('id', 'in', ids).execute()).map((u) => [u.id, u.display_name] as [string, string]) : []);
    return [
      ...rows.map((r) => {
        const src = (r.source ?? {}) as { changeNote?: string | null; origin?: string };
        const issued = r.status === 'issued';
        return {
          author: names.get(r.generated_by) ?? 'Voxshift',
          version: `${r.version_label ?? r.version}${issued ? '' : ' (draft)'}`,
          date: handoverDate(new Date(r.issued_at ?? r.generated_at ?? r.created_at)),
          comments: src.changeNote || (src.origin === 'uploaded' ? 'Edited in Word and uploaded' : issued ? 'Issued' : 'Draft for review'),
        };
      }),
      current,
    ];
  }

  /* --------------------------- outstanding actions --------------------------- */

  /** Every outstanding action, open first, with who added and ticked each one. `siteId` narrows to one site (plus the all-sites ones). */
  async listActions(t: TenantContext, siteId?: string): Promise<HandoverAction[]> {
    assertCustomerWide(t, 'The Service Handover pack');
    const rows = await tenantDb(this.db, t.schema)
      .selectFrom('handover_actions as a')
      .leftJoin('discovery_sites as ds', 'ds.id', 'a.site_id')
      .select(['a.id as id', 'a.site_id as site_id', 'ds.sitecode as sitecode', 'a.description as description', 'a.owner as owner', 'a.created_by as created_by', 'a.created_at as created_at', 'a.done_at as done_at', 'a.done_by as done_by'])
      .$if(!!siteId, (qb) => qb.where((eb) => eb.or([eb('a.site_id', '=', siteId!), eb('a.site_id', 'is', null)])))
      .orderBy(sql`a.done_at is not null`)
      .orderBy('ds.sitecode', (ob) => ob.nullsFirst())
      .orderBy('a.position')
      .orderBy('a.created_at')
      .execute();
    const ids = [...new Set(rows.flatMap((r) => [r.created_by, r.done_by]).filter((x): x is string => !!x))];
    const names = new Map(ids.length ? (await platformDb(this.db).selectFrom('users').select(['id', 'display_name']).where('id', 'in', ids).execute()).map((u) => [u.id, u.display_name] as [string, string]) : []);
    const days = await this.reminderDays(t);
    return rows.map((r) => ({
      ...r,
      overdue: handoverActionOverdue(r, days),
      created_at: new Date(r.created_at).toISOString(),
      done_at: r.done_at ? new Date(r.done_at).toISOString() : null,
      created_by_name: names.get(r.created_by) ?? null,
      done_by_name: r.done_by ? (names.get(r.done_by) ?? null) : null,
    }));
  }

  async createAction(t: TenantContext, user: AuthedUser, input: HandoverActionCreateInput) {
    assertCustomerWide(t, 'The Service Handover pack');
    const s = tenantDb(this.db, t.schema);
    if (input.siteId && !(await s.selectFrom('discovery_sites').select('id').where('id', '=', input.siteId).executeTakeFirst())) throw new NotFoundException('site not found');
    const last = await s
      .selectFrom('handover_actions')
      .select((eb) => eb.fn.max('position').as('p'))
      .$if(!!input.siteId, (qb) => qb.where('site_id', '=', input.siteId!))
      .$if(!input.siteId, (qb) => qb.where('site_id', 'is', null))
      .executeTakeFirst();
    const row = await s
      .insertInto('handover_actions')
      .values({ site_id: input.siteId, description: input.description, owner: input.owner ?? '', position: Number(last?.p ?? 0) + 1, created_by: user.id })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.audit.tenant(t.schema, 'handover.action_added', { actor: { id: user.id, email: user.email }, targetType: 'handover_action', targetId: row.id, detail: { siteId: input.siteId } });
    return row;
  }

  /** Edits an action's words, or ticks it off (`done: true`) or opens it again (`done: false`). */
  async updateAction(t: TenantContext, user: AuthedUser, id: string, input: HandoverActionPatchInput) {
    assertCustomerWide(t, 'The Service Handover pack');
    const patch: Record<string, unknown> = {};
    if (input.description !== undefined) patch.description = input.description;
    if (input.owner !== undefined) patch.owner = input.owner;
    if (input.done === true) Object.assign(patch, { done_at: new Date().toISOString(), done_by: user.id });
    if (input.done === false) Object.assign(patch, { done_at: null, done_by: null });
    let q = tenantDb(this.db, t.schema).updateTable('handover_actions').set(patch as never).where('id', '=', id);
    // ticking an action that is already done keeps who did it first
    if (input.done === true) q = q.where('done_at', 'is', null);
    const row = await q.returning('id').executeTakeFirst();
    if (!row) {
      const exists = await tenantDb(this.db, t.schema).selectFrom('handover_actions').select('id').where('id', '=', id).executeTakeFirst();
      if (!exists) throw new NotFoundException('action not found');
    }
    await this.audit.tenant(t.schema, input.done === undefined ? 'handover.action_edited' : input.done ? 'handover.action_done' : 'handover.action_reopened', {
      actor: { id: user.id, email: user.email },
      targetType: 'handover_action',
      targetId: id,
    });
    return { id };
  }

  async deleteAction(t: TenantContext, user: AuthedUser, id: string) {
    assertCustomerWide(t, 'The Service Handover pack');
    const row = await tenantDb(this.db, t.schema).deleteFrom('handover_actions').where('id', '=', id).returning(['id', 'description']).executeTakeFirst();
    if (!row) throw new NotFoundException('action not found');
    await this.audit.tenant(t.schema, 'handover.action_deleted', { actor: { id: user.id, email: user.email }, targetType: 'handover_action', targetId: id, detail: { description: row.description } });
    return { ok: true };
  }

  /* ------------------------------- notes ------------------------------- */

  listNotes(t: TenantContext) {
    assertCustomerWide(t, 'The Service Handover pack');
    return tenantDb(this.db, t.schema)
      .selectFrom('handover_notes as n')
      .leftJoin('discovery_sites as ds', 'ds.id', 'n.site_id')
      .select(['n.id as id', 'n.section_key as section_key', 'n.site_id as site_id', 'ds.sitecode as sitecode', 'n.body as body', 'n.updated_at as updated_at'])
      .orderBy('n.section_key')
      .orderBy('ds.sitecode')
      .execute();
  }

  /** Saves the note for one section and site (site null = every site). An empty body clears it. */
  async saveNote(t: TenantContext, user: AuthedUser, input: HandoverNoteInput) {
    assertCustomerWide(t, 'The Service Handover pack');
    const siteId = input.siteId ?? null;
    const scoped = tenantDb(this.db, t.schema);
    if (siteId) {
      const site = await scoped.selectFrom('discovery_sites').select('id').where('id', '=', siteId).executeTakeFirst();
      if (!site) throw new NotFoundException('site not found');
    }
    const body = input.body.trim();

    if (body === '') {
      let del = scoped.deleteFrom('handover_notes').where('section_key', '=', input.sectionKey);
      del = siteId ? del.where('site_id', '=', siteId) : del.where('site_id', 'is', null);
      await del.execute();
    } else {
      // The unique index is on (section_key, COALESCE(site_id, <zero uuid>)), so
      // this has to be raw SQL to name the expression.
      await sql`
        INSERT INTO ${sql.id(t.schema, 'handover_notes')} (section_key, site_id, body, updated_by)
        VALUES (${input.sectionKey}, ${siteId}, ${body}, ${user.id})
        ON CONFLICT (section_key, COALESCE(site_id, '00000000-0000-0000-0000-000000000000'::uuid))
        DO UPDATE SET body = EXCLUDED.body, updated_by = EXCLUDED.updated_by, updated_at = now()
      `.execute(this.db);
    }

    await this.audit.tenant(t.schema, 'handover.note_saved', {
      actor: { id: user.id, email: user.email },
      targetType: 'handover_note',
      targetId: `${input.sectionKey}:${siteId ?? 'all'}`,
      detail: { sectionKey: input.sectionKey, siteId, cleared: body === '' },
    });
    return { ok: true, cleared: body === '' };
  }

  /* ------------------------------ sections ------------------------------ */

  /**
   * The pack documents what is deployed, not what was asked for. Users, common
   * area phones and resource accounts come from Design & Build, each planned
   * against Discovery's live snapshot with the same diff a deployment uses
   * (planIdentityRows): a row that plans nothing is live and goes in the main
   * table, with the values Teams actually has. Anything that would still
   * change - not created, not found, a different number or policy - is listed
   * under "Designed but Not Yet Live" instead, so the pack never claims what
   * isn't there. Auto attendants and call queues count as live when Teams has
   * one by that name. Numbers show who holds them in Teams.
   */
  private async buildSections(t: TenantContext, scope: SiteScope | null, brandName = 'Voxshift', diagrams: PackDiagram[] = []): Promise<{ sections: HandoverSectionData[]; liveAsOf: string | null }> {
    const scoped = tenantDb(this.db, t.schema);
    const bySite = scope !== null;
    const ids = scope?.ids ?? [];
    const codes = scope?.codes ?? [];

    const [sites, phoneNumbers, analogue, voicemailGroups, network, noteRows, lastSync, ranges, openActions] = await Promise.all([
      scoped
        .selectFrom('discovery_sites')
        .select(['id', 'sitecode', 'name', 'address', 'country', 'region', 'overview'])
        .$if(bySite, (qb) => qb.where('id', 'in', ids))
        .orderBy('sitecode')
        .execute(),

      scoped
        .selectFrom('phone_numbers as pn')
        .leftJoin('discovery_number_ranges as r', 'r.id', 'pn.range_id')
        .select(['pn.e164 as e164', 'pn.status as status', 'r.sitecode as sitecode', 'r.carrier as carrier', 'r.kind as range_kind'])
        .where((eb) => eb.or([eb('pn.holder_type', 'is', null), eb('pn.holder_type', '!=', 'analogue')]))
        .$if(bySite, (qb) => qb.where('r.sitecode', 'in', codes))
        .orderBy('pn.e164')
        .execute(),

      scoped
        .selectFrom('phone_numbers as pn')
        .leftJoin('discovery_number_ranges as r', 'r.id', 'pn.range_id')
        .select(['pn.e164 as e164', 'r.sitecode as sitecode', 'pn.note as note'])
        .where('pn.holder_type', '=', 'analogue')
        .$if(bySite, (qb) => qb.where('r.sitecode', 'in', codes))
        .orderBy('pn.e164')
        .execute(),

      // The groups the pack's voice apps send calls to (shared voicemail), with their names, addresses and members from Discovery.
      this.voicemailGroupRows(scoped, bySite ? ids : null),

      scoped
        .selectFrom('discovery_network as n')
        .leftJoin('discovery_sites as ds', 'ds.id', 'n.site_id')
        .select(['ds.sitecode as sitecode', 'n.scope as scope', 'n.subnet as subnet', 'n.mask as mask', 'n.vlan_id as vlan_id', 'n.network_type as network_type', 'n.location as location'])
        .$if(bySite, (qb) => qb.where('n.site_id', 'in', ids))
        .orderBy('n.subnet')
        .execute(),

      // An all-sites note always applies; a site's note only when that site is in the pack.
      scoped
        .selectFrom('handover_notes as hn')
        .leftJoin('discovery_sites as ds', 'ds.id', 'hn.site_id')
        .select(['hn.section_key as section_key', 'hn.body as body', 'ds.sitecode as sitecode'])
        .$if(bySite, (qb) => qb.where((eb) => eb.or([eb('hn.site_id', 'is', null), eb('hn.site_id', 'in', ids)])))
        .execute(),

      // How fresh "live" is: the last time Discovery read Teams (a sync, a Validate check or a post-deploy check).
      scoped
        .selectFrom('tenant_discovery_runs')
        .select('finished_at')
        .where('status', '=', 'completed')
        .orderBy('finished_at', 'desc')
        .executeTakeFirst(),

      // The site's number ranges, for the table that opens the phone numbers section.
      scoped
        .selectFrom('discovery_number_ranges')
        .select(['range_start', 'range_end', 'kind', 'carrier', 'sitecode'])
        .$if(bySite, (qb) => qb.where('sitecode', 'in', codes))
        .orderBy('sitecode')
        .orderBy('range_start')
        .execute(),

      // Outstanding actions still open: the all-sites ones always, a site's when that site is in the pack.
      scoped
        .selectFrom('handover_actions as a')
        .leftJoin('discovery_sites as ds', 'ds.id', 'a.site_id')
        .select(['ds.sitecode as sitecode', 'a.description as description', 'a.owner as owner'])
        .where('a.done_at', 'is', null)
        .$if(bySite, (qb) => qb.where((eb) => eb.or([eb('a.site_id', 'is', null), eb('a.site_id', 'in', ids)])))
        .orderBy('ds.sitecode', (ob) => ob.nullsFirst())
        .orderBy('a.position')
        .orderBy('a.created_at')
        .execute(),
    ]);

    // Deployment issues: what Design & Build's Validation issues tab lists for each site (accept/reject records left out).
    const siteIssues = this.build ? (await Promise.all(sites.map((x) => this.build!.siteIssues(t, x.id).then((rows) => rows.map((r) => ({ r, sitecode: x.sitecode })))))).flat() : [];

    const built = await this.asBuilt(t, sites);

    // Who holds each number in Teams right now.
    const liveHolders = await scoped
      .selectFrom('tenant_users')
      .select(['upn', 'display_name', 'account_type', 'line_uri'])
      .where('removed_at', 'is', null)
      .where('line_uri', 'is not', null)
      .execute();
    const holderOf = new Map<string, string>();
    for (const u of liveHolders) {
      const n = lineUriToNumber(u.line_uri);
      if (!n) continue;
      const type = u.account_type === 'ResourceAccount' ? 'Resource account' : 'User';
      holderOf.set(n, `${u.display_name || u.upn} (${type})`);
    }

    // Names of the users picked as Site contact(s), for the site information table.
    const pickedIds = [
      ...new Set(
        sites.flatMap((s) => ((s.overview ?? {}) as DiscoverySiteOverview).contacts?.siteContacts?.map((c) => c.userId).filter((v): v is string => !!v) ?? []),
      ),
    ];
    const contactNames = new Map<string, string>(
      pickedIds.length
        ? (await platformDb(this.db).selectFrom('users').select(['id', 'display_name']).where('id', 'in', pickedIds).execute()).map((r) => [r.id, r.display_name] as [string, string])
        : [],
    );

    const notesFor = (key: string): HandoverNote[] => noteRows.filter((n) => n.section_key === key).map((n) => ({ sitecode: n.sitecode, body: n.body }));
    const hasNotes = (key: string) => notesFor(key).some((n) => n.body.trim() !== '');
    const blocks = (b: HandoverBlock[]): HandoverSectionContent => ({ kind: 'blocks', blocks: b });
    const plural = (n: number, one: string, many = `${one}s`) => `${n} x ${n === 1 ? one : many}`;

    // Phone numbers by how they came to the site (the range's type), then the allocation summary.
    const numberRows = phoneNumbers.map((p) => {
      const holder = holderOf.get(p.e164);
      const status = holder ? 'In use' : p.status === 'reserved' ? 'Reserved' : p.status === 'parked' ? 'Parked' : 'Spare';
      return { kind: p.range_kind as 'new' | 'port' | 'retain' | null, row: [p.e164, status, holder ?? '—', p.sitecode ?? '—', p.carrier ?? '—'] };
    });
    const numberColumns = ['Number', 'Status', 'Assigned to (in Teams)', 'Site', 'Carrier'];
    const numberGroup = (kind: 'new' | 'port' | 'retain' | null) => numberRows.filter((n) => n.kind === kind).map((n) => n.row);
    const count = (status: string) => numberRows.filter((n) => n.row[1] === status).length;
    const phoneBlocks: HandoverBlock[] = [];
    // Number Ranges: every range at the site, how it reaches Teams, and how many numbers it holds.
    if (ranges.length) {
      const size = (r: { range_start: string; range_end: string }) => {
        const a = r.range_start.replace(/\D/g, '');
        const b = r.range_end.replace(/\D/g, '');
        if (!a || !b) return 1;
        const n = BigInt(b) - BigInt(a) + 1n;
        return n > 0n ? Number(n) : 1;
      };
      const rangeRows = ranges.map((r) => {
        const n = size(r);
        return { n, row: [r.range_start === r.range_end ? r.range_start : `${r.range_start} – ${r.range_end}`, NUMBER_RANGE_KIND_LABELS[r.kind] ?? r.kind, r.carrier ?? '—', r.sitecode ?? '—', String(n)] };
      });
      const total = rangeRows.reduce((a, r) => a + r.n, 0);
      phoneBlocks.push(
        { kind: 'heading', title: 'Number Ranges' },
        { kind: 'text', text: `A total of ${plural(total, 'number')} in ${plural(ranges.length, 'range')} were provided for this site:` },
        { kind: 'table', columns: ['Number range', 'Number transition', 'Carrier', 'Site', 'Numbers'], rows: rangeRows.map((r) => r.row), caption: 'Number Ranges Table' },
      );
    }
    // Number Allocations: always the same four rows, so packs read alike (Reserved only appears when a number is reserved).
    if (numberRows.length || ranges.length) {
      const parkedCarriers = [...new Set(numberRows.filter((n) => n.row[1] === 'Parked').map((n) => n.row[4]).filter((c) => c && c !== '—'))];
      const carriers = parkedCarriers.length ? parkedCarriers : [...new Set(ranges.map((r) => r.carrier).filter((c): c is string => !!c))];
      const carrier = carriers.length === 1 ? `${carriers[0]} retains` : 'The carrier retains';
      const allocation: string[][] = [
        ['Assigned to an object', String(count('In use')), 'For example, User, CAP, Auto Attendant.'],
        ['Spare', String(count('Spare')), 'Available for immediate use.'],
        ...(count('Reserved') ? [['Reserved', String(count('Reserved')), 'Held for a planned use.']] : []),
        ['Parked', String(count('Parked')), `${carrier} control of the number, but a contractual change will be required to bring the number back into service.`],
        ['Customer to cease', '0', "Provide the quantity of numbers that are to be requested to be ceased 'Post Migration'."],
      ];
      phoneBlocks.push({ kind: 'heading', title: 'Number Allocations' }, { kind: 'table', columns: ['Allocation', 'Quantity', 'Comments'], rows: allocation, caption: 'Number Allocations Table' });
    }
    const groups: { kind: 'new' | 'port' | 'retain' | null; title: string; none: string | null; lead: (n: number) => string; caption: string }[] = [
      { kind: 'new', title: 'New Numbers', none: 'No new numbers were provided for the site.', lead: (n) => `A total of ${plural(n, 'new number')} were provided for this site:`, caption: "'New' Numbers Table" },
      { kind: 'port', title: 'Ported Numbers', none: null, lead: (n) => `A total of ${plural(n, 'number')} were ported in for this site:`, caption: "'Ported' Numbers Table" },
      { kind: 'retain', title: 'Re-pointed Numbers', none: 'No numbers were re-pointed for the site.', lead: (n) => `A total of ${plural(n, 'number')} were re-pointed for this site. The numbers re-pointed are as below:`, caption: "'Re-pointed' Numbers Table" },
      { kind: null, title: 'Other Numbers', none: null, lead: (n) => `${plural(n, 'number')} at this site are not in a number range:`, caption: "'Other' Numbers Table" },
    ];
    for (const g of groups) {
      const rows = numberGroup(g.kind);
      if (rows.length === 0 && g.none === null) continue;
      phoneBlocks.push({ kind: 'heading', title: g.title });
      if (rows.length === 0) phoneBlocks.push({ kind: 'text', text: g.none! });
      else phoneBlocks.push({ kind: 'text', text: g.lead(rows.length) }, { kind: 'table', columns: numberColumns, rows, caption: g.caption });
    }
    // The policies used at the site, read from what its users and common area phones have in Teams.
    const used = (type: keyof typeof built.policiesUsed) => [...built.policiesUsed[type]].sort();
    const emergency = used('TeamsEmergencyCallingPolicy');
    const ecpRows = emergency.filter((n) => n !== 'Global').length
      ? await scoped.selectFrom('tenant_policies').select(['name', 'data']).where('policy_type', '=', 'TeamsEmergencyCallingPolicy').where('name', 'in', emergency).where('removed_at', 'is', null).execute()
      : [];
    const notifyOf = new Map(ecpRows.map((r) => [r.name, String(((r.data ?? {}) as Record<string, unknown>).NotificationGroup ?? '').trim()]));
    const anyIdentities = built.users.length + built.caps.length > 0;
    const policyTable = (title: string, names: string[], caption: string): HandoverBlock => ({ kind: 'table', columns: [title], rows: names.map((n) => [n]), caption, share: 0.6 });
    const teamsConfig: HandoverBlock[] = anyIdentities
      ? [
          { kind: 'heading', title: 'Voice Routing Policies' },
          { kind: 'text', text: 'The following voice routing policies were used for this site:' },
          policyTable('Voice Routing Policy', used('OnlineVoiceRoutingPolicy'), 'Voice Routing Policies Table'),
          { kind: 'heading', title: 'Dial Plan Policies' },
          { kind: 'text', text: used('TenantDialPlan').every((n) => n === 'Global') ? 'As there were no custom requirements, the Global dial plan was used.' : 'The following dial plans were used for this site:' },
          policyTable('Dial Plan Policies', used('TenantDialPlan'), 'Dial Plan Policies Table'),
          { kind: 'heading', title: 'Teams Calling Policies' },
          { kind: 'text', text: 'The following calling policies were used for users and common area phones:' },
          policyTable('Teams Calling Policies', used('TeamsCallingPolicy'), 'Teams Calling Policies Table'),
          { kind: 'heading', title: 'Emergency Calling Policies' },
          ...emergency.map(
            (n): HandoverBlock => ({
              kind: 'labels',
              title: 'Emergency Calling Policies',
              rows: [
                ['Emergency Calling Policy', n],
                ['Emergency notification recipients', notifyOf.get(n) || (n === 'Global' ? 'None set (Global policy)' : 'None set')],
              ],
              caption: 'Emergency Calling Policies Table',
            }),
          ),
        ]
      : [{ kind: 'text', text: 'No users or common area phones are live at these sites yet, so no Teams policies are in use.' }];
    // anything written by hand in Edit notes follows the figures
    const configNotes = noteSectionContent('teams_configuration', notesFor('teams_configuration'));
    if (configNotes.kind === 'paragraphs') teamsConfig.push(...configNotes.paragraphs.map((t): HandoverBlock => ({ kind: 'text', text: t })));

    const intro: HandoverSectionContent = hasNotes('introduction')
      ? noteSectionContent('introduction', notesFor('introduction'))
      : blocks([
          {
            kind: 'text',
            text: `The purpose of this document is to provide a standard formal hand-over pack to the ${t.name} and ${brandName} teams upon completion of the site migration. The provision of this documentation represents the clear demarcation and transition from ‘Project’ to ‘Day 2’ service, and provides all necessary information on:`,
          },
          {
            kind: 'bullets',
            items: [
              `The Service Support Model provided by ${brandName}`,
              'The Site Information including but not limited to:',
              '  Site name',
              '  Site address',
              '  Site code',
              '  Site contact/s',
              'The phone numbers provisioned for the site, and which are in use, spare or parked',
              'The MS Teams configuration information including but not limited to:',
              "  Provisioned 'Desktop Client End-Points / Users'",
              "  Provisioned 'Common Area Phones'",
              '  Auto attendants, call queues and their resource accounts',
              "The Site 'Paging' information, where paging was deployed",
            ],
          },
        ]);

    const byKey: Record<string, HandoverSectionContent> = {
      introduction: intro,

      site_information: blocks(
        sites.length === 0
          ? [{ kind: 'text', text: 'No site information was recorded.' }]
          : sites.map((x): HandoverBlock => {
              const ov = (x.overview ?? {}) as DiscoverySiteOverview;
              // Picked users by name; typed people as typed. Older overviews only have the one primary contact email.
              const contacts = ov.contacts?.siteContacts ?? (ov.primaryContactEmail ? [{ email: ov.primaryContactEmail }] : []);
              const people = contacts.map((c) => contactLabel(c, c.userId ? contactNames.get(c.userId) : null));
              const goLive = ov.targetGoLive && /^\d{4}-\d{2}-\d{2}$/.test(ov.targetGoLive) ? new Date(`${ov.targetGoLive}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : (ov.targetGoLive ?? '—');
              return {
                kind: 'labels',
                rows: [
                  ['Site Name', x.name ?? x.sitecode],
                  ['Site Address', x.address ?? '—'],
                  ['Site Code', x.sitecode],
                  ['Country / Region', [x.country, x.region].filter(Boolean).join(' / ') || '—'],
                  ['Site Contacts', people.join('\n') || '—'],
                  ['Target Go-Live', goLive],
                ],
                caption: sites.length > 1 ? `Site Information Table – ${x.sitecode}` : 'Site Information Table',
              };
            }),
      ),

      phone_numbers: blocks(phoneBlocks.length ? phoneBlocks : [{ kind: 'text', text: 'No phone numbers were recorded for the site.' }]),

      teams_users: blocks(
        built.users.length
          ? [
              { kind: 'text', text: 'The following users were enabled:' },
              { kind: 'table', columns: ['User Principal Name (UPN)', 'DID Number', 'Physical Phone', 'Voice Routing Policy'], rows: built.users, caption: "Teams 'User' Table" },
            ]
          : [{ kind: 'text', text: 'No Teams users were enabled.' }],
      ),

      common_area_phones: blocks(
        built.caps.length
          ? [
              { kind: 'text', text: `The following common area phones were deployed.${built.capModels.size ? ` The model used was ${[...built.capModels].sort().join(', ')}.` : ''}` },
              {
                kind: 'text',
                text: 'Please note the password is not stored in this document. If one of these devices is signed out, its password will need to be reset before the phone can be signed in again.',
              },
              { kind: 'table', columns: ['User Principal Name (UPN)', 'E.164 Number', 'Voice Routing Policy'], rows: built.caps, caption: 'Common Area Phones Table' },
            ]
          : [{ kind: 'text', text: 'No common area phones were deployed.' }],
      ),

      analogue_phones: blocks(
        analogue.length
          ? [
              { kind: 'text', text: 'The following analogue phones were deployed:' },
              { kind: 'table', columns: ['Number', 'Site', 'Note'], rows: analogue.map((a) => [a.e164, a.sitecode ?? '—', a.note ?? '—']), caption: 'Analogue Phones Table' },
            ]
          : [{ kind: 'text', text: 'No analogue phones were deployed.' }],
      ),

      auto_attendants: blocks(
        built.autoAttendants.length
          ? [
              { kind: 'text', text: 'The following auto attendants were deployed:' },
              { kind: 'table', columns: ['Name', 'Site', 'Language', 'Time zone', 'Resource accounts'], rows: built.autoAttendants, caption: 'Auto Attendants Information Table' },
              // the diagram of each auto attendant that is live (a diagram also shows the ones it hands calls to)
              ...((): HandoverBlock[] => {
                const live = new Set(built.autoAttendants.map((a) => a[0]!.toLowerCase()));
                const shown = diagrams.filter((d) => live.has(d.name.toLowerCase()));
                return shown.length
                  ? [{ kind: 'heading', title: 'Call Flow Diagram' }, ...shown.map((d): HandoverBlock => ({ kind: 'image', fileId: d.fileId, title: d.name, width: d.width, height: d.height, caption: `Call Flow Diagram – ${d.name}` }))]
                  : [];
              })(),
            ]
          : [{ kind: 'text', text: 'No auto attendants were deployed.' }],
      ),

      call_queues: blocks(
        built.callQueues.length
          ? [
              { kind: 'text', text: 'The following call queues were created:' },
              ...built.callQueues.map((card): HandoverBlock => ({ kind: 'cards', cards: [card], perRow: 1, caption: `Call Queue – ${card[0]?.[1] ?? 'Call queue'}` })),
            ]
          : [{ kind: 'text', text: 'No call queues were created.' }],
      ),

      resource_accounts: blocks(
        built.resourceAccounts.length
          ? [
              { kind: 'text', text: 'The following resource accounts were created:' },
              { kind: 'table', columns: ['UPN', 'Display name', 'Type', 'Site', 'Phone number', 'Voice routing policy'], rows: built.resourceAccounts, caption: 'Resource Accounts Information Table' },
            ]
          : [{ kind: 'text', text: 'No resource accounts were created.' }],
      ),

      voicemail_groups: blocks(
        voicemailGroups.length
          ? [
              { kind: 'text', text: 'The following Microsoft 365 groups take voicemail for the auto attendants and call queues:' },
              {
                kind: 'table',
                columns: ['Name', 'Email', 'Members', 'Used by'],
                rows: voicemailGroups.map((g) => [g.name, g.email, g.members, g.usedBy]),
                caption: 'Voicemail Groups Table',
              },
            ]
          : [{ kind: 'text', text: 'No auto attendant or call queue sends calls to a shared voicemail group.' }],
      ),

      teams_configuration: blocks(teamsConfig),

      network_data: blocks(
        network.length
          ? [
              {
                kind: 'table',
                columns: ['Site', 'Scope', 'Subnet', 'Mask', 'VLAN', 'Type', 'Location'],
                rows: network.map((n) => [n.sitecode ?? '—', n.scope, n.subnet, n.mask != null ? String(n.mask) : '—', n.vlan_id != null ? String(n.vlan_id) : '—', n.network_type ?? '—', n.location ?? '—']),
                caption: 'Network Data Table',
              },
            ]
          : [{ kind: 'text', text: 'No network data was recorded.' }],
      ),

      // Deployment Issues: what is designed but not live in Teams, then the outstanding validation issues.
      not_yet_live: ((): HandoverSectionContent => {
        const issues = siteIssues.filter((x) => x.r.issue.severity !== 'info');
        if (!built.notLive.length && !issues.length) return blocks([{ kind: 'text', text: 'No deployment issues were observed.' }]);
        const out: HandoverBlock[] = [];
        if (built.notLive.length) {
          out.push(
            { kind: 'heading', title: 'Designed but Not Yet Live' },
            { kind: 'text', text: 'These items are in Design & Build but are not yet as designed in Teams:' },
            { kind: 'table', columns: ['Item', 'Type', 'Site', 'What differs from the design'], rows: built.notLive, caption: "'Designed but Not Yet Live' Table" },
          );
        }
        if (issues.length) {
          const sheet = { users: 'User', caps: 'Common area phone', 'resource-accounts': 'Resource account', 'auto-attendants': 'Auto attendant', 'call-queues': 'Call queue', e911: 'Emergency location', 'emergency-calling': 'Emergency calling policy' } as Record<string, string>;
          out.push(
            { kind: 'heading', title: 'Validation Issues' },
            { kind: 'text', text: 'These validation issues were still open when the pack was produced:' },
            {
              kind: 'table',
              columns: ['Item', 'Type', 'Site', 'Issue', 'Detail'],
              rows: issues.map(({ r, sitecode }) => [r.upn || r.displayName || '—', sheet[r.sheet] ?? r.sheet, sitecode, `${r.issue.label}${r.issue.severity === 'blocking' ? ' (blocks deployment)' : ''}`, r.issue.detail]),
              caption: 'Validation Issues Table',
            },
          );
        }
        return blocks(out);
      })(),

      outstanding_actions: outstandingActionsContent(openActions),

      emergency_calling: blocks(await e911HandoverBlocks(scoped, sites)),
    };

    // Service support model and paging are written by hand as notes (bullets and sub-headings drawn from the note's lines).
    for (const key of ['service_support_model', 'paging'] as const) byKey[key] = noteSectionContent(key, notesFor(key));

    return {
      sections: HANDOVER_SECTIONS.map((s) => ({
        key: s.key,
        title: s.title,
        content: byKey[s.key] ?? { kind: 'placeholder', note: 'No data available for this section.' },
      })),
      liveAsOf: lastSync?.finished_at ? new Date(lastSync.finished_at).toISOString() : null,
    };
  }

  /** Design & Build rows split into what's live (table rows, live values) and what isn't (with why). */
  private async asBuilt(t: TenantContext, sites: { id: string; sitecode: string }[]) {
    const s = tenantDb(this.db, t.schema);
    const users: string[][] = [];
    const caps: string[][] = [];
    const resourceAccounts: string[][] = [];
    const autoAttendants: string[][] = [];
    const callQueues: [string, string][][] = [];
    const notLive: string[][] = [];
    // the policies the site's live users and common area phones have, by Teams policy type, and the phones' models
    const policiesUsed = { OnlineVoiceRoutingPolicy: new Set<string>(), TenantDialPlan: new Set<string>(), TeamsCallingPolicy: new Set<string>(), TeamsEmergencyCallingPolicy: new Set<string>() };
    const capModels = new Set<string>();
    const empty = { users, caps, resourceAccounts, autoAttendants, callQueues, notLive, policiesUsed, capModels };
    if (sites.length === 0) return empty;
    const siteIds = sites.map((x) => x.id);
    const codeOf = new Map(sites.map((x) => [x.id, x.sitecode]));

    const [userRows, capRows, raRows, aaRows, cqRows, liveNames, capDetails] = await Promise.all([
      s
        .selectFrom('build_users as b')
        .leftJoin('discovery_users as du', 'du.id', 'b.discovery_user_id')
        .select(['b.id as id', 'b.site_id as site_id', 'b.upn as upn', 'b.number_type as number_type', 'b.revoke_ev as revoke_ev', 'b.voicemail as voicemail', 'du.requires_handset as requires_handset', 'du.handset_model as handset_model'])
        .where('b.site_id', 'in', siteIds)
        .where('b.hidden', '=', false)
        .orderBy('b.upn')
        .execute(),
      s.selectFrom('build_caps').select(['id', 'site_id', 'upn', 'number_type', 'revoke_ev', 'discovery_cap_id']).where('site_id', 'in', siteIds).where('hidden', '=', false).orderBy('upn').execute(),
      s.selectFrom('build_resource_accounts').select(['id', 'site_id', 'upn', 'display_name', 'kind', 'application_id']).where('site_id', 'in', siteIds).orderBy('display_name').execute(),
      s.selectFrom('build_auto_attendants').select(['name', 'site_id', 'language_id', 'language', 'time_zone_id', 'timezone', 'resource_accounts']).where('site_id', 'in', siteIds).orderBy('name').execute(),
      s.selectFrom('build_call_queues').select(['name', 'site_id', 'routing_method', 'agent_alert_time', 'agents', 'distribution_lists', 'overflow', 'timeout', 'no_agent_action']).where('site_id', 'in', siteIds).orderBy('name').execute(),
      s.selectFrom('tenant_objects').select(['object_type', 'display_name']).where('object_type', 'in', ['auto_attendant', 'call_queue']).where('removed_at', 'is', null).execute(),
      s.selectFrom('discovery_caps').select(['id', 'display_name', 'device_model']).where('site_id', 'in', siteIds).execute(),
    ]);

    // Plan every row against live, per site (the helper is site-scoped).
    const planned = new Map<string, PlannedIdentityRow>();
    for (const siteId of siteIds) {
      for (const p of [
        ...(await planIdentityRows(s, 'build_users', 'user', siteId)),
        ...(await planIdentityRows(s, 'build_caps', 'cap', siteId)),
        ...(await planResourceAccountRows(s, siteId)),
      ]) {
        planned.set(p.id, p);
      }
    }

    // A row is live when the deployment diff has nothing left to do. Voicemail
    // is only known for accounts a targeted check has read, so "unknown" isn't
    // counted as a difference - it's shown as the designed value, unchecked.
    const differencesOf = (p: PlannedIdentityRow | undefined): string[] => {
      if (!p) return ['Not planned'];
      if (!p.live) return ['Not found in Teams'];
      const live = p.live;
      const calls = p.calls.filter((c) => !(c.cmdlet === 'Set-CsOnlineVoicemailUserSettings' && live.voicemailEnabled === undefined));
      return verificationRowDifferences(calls, live);
    };
    const policy = (live: LiveIdentityState, type: string) => live.policies?.[type] || 'Global';
    const notePolicies = (live: LiveIdentityState) => {
      for (const type of Object.keys(policiesUsed) as (keyof typeof policiesUsed)[]) policiesUsed[type].add(policy(live, type));
    };
    const number = (live: LiveIdentityState) => lineUriToNumber(live.lineUri) ?? '—';

    for (const r of userRows) {
      const p = planned.get(r.id);
      const diffs = differencesOf(p);
      if (r.revoke_ev) {
        // A removal: done means Teams calling is off, so the person isn't listed as a Teams Phone user.
        if (diffs.length) notLive.push([r.upn, 'User (remove calling)', codeOf.get(r.site_id) ?? '—', 'Teams calling still to be removed']);
        continue;
      }
      if (diffs.length) {
        notLive.push([r.upn, 'User', codeOf.get(r.site_id) ?? '—', diffs.join('; ')]);
        continue;
      }
      const live = p!.live!;
      notePolicies(live);
      // the template's four columns: UPN, number, whether the person has a desk phone, voice routing policy
      const phone = r.handset_model ? `Yes (${r.handset_model})` : r.requires_handset ? 'Yes' : 'No';
      users.push([r.upn, number(live), phone, policy(live, 'OnlineVoiceRoutingPolicy')]);
    }

    const capInfo = new Map(capDetails.map((c) => [c.id, c]));
    for (const r of capRows) {
      const p = planned.get(r.id);
      const diffs = differencesOf(p);
      if (r.revoke_ev) {
        if (diffs.length) notLive.push([r.upn, 'Common area phone (remove calling)', codeOf.get(r.site_id) ?? '—', 'Teams calling still to be removed']);
        continue;
      }
      if (diffs.length) {
        notLive.push([r.upn, 'Common area phone', codeOf.get(r.site_id) ?? '—', diffs.join('; ')]);
        continue;
      }
      const live = p!.live!;
      notePolicies(live);
      const info = r.discovery_cap_id ? capInfo.get(r.discovery_cap_id) : undefined;
      if (info?.device_model) capModels.add(info.device_model);
      caps.push([r.upn, number(live), policy(live, 'OnlineVoiceRoutingPolicy')]);
    }

    for (const r of raRows) {
      const p = planned.get(r.id);
      const diffs = !r.application_id || !r.upn ? ['Not created yet'] : differencesOf(p);
      const kind = r.kind === 'auto_attendant' ? 'Auto Attendant' : 'Call Queue';
      if (diffs.length) {
        notLive.push([r.upn || r.display_name || '—', `Resource account (${kind})`, codeOf.get(r.site_id) ?? '—', diffs.join('; ')]);
        continue;
      }
      const live = p!.live!;
      resourceAccounts.push([r.upn, r.display_name ?? '—', kind, codeOf.get(r.site_id) ?? '—', number(live), policy(live, 'OnlineVoiceRoutingPolicy')]);
    }

    const liveAa = new Set(liveNames.filter((o) => o.object_type === 'auto_attendant').map((o) => (o.display_name ?? '').toLowerCase()));
    const liveCq = new Set(liveNames.filter((o) => o.object_type === 'call_queue').map((o) => (o.display_name ?? '').toLowerCase()));
    for (const a of aaRows) {
      if (!liveAa.has(a.name.toLowerCase())) {
        notLive.push([a.name, 'Auto attendant', codeOf.get(a.site_id) ?? '—', 'Not found in Teams']);
        continue;
      }
      autoAttendants.push([
        a.name,
        codeOf.get(a.site_id) ?? '—',
        a.language_id ?? a.language ?? '—',
        a.time_zone_id ?? a.timezone ?? '—',
        String(jsonArrayLength(a.resource_accounts)),
      ]);
    }
    // Group agents are kept by object id; named from Discovery's group list where it has them.
    const groupIdsOf = (q: (typeof cqRows)[number]) => (Array.isArray(q.distribution_lists) ? (q.distribution_lists as unknown[]).filter((g): g is string => typeof g === 'string' && !!g.trim()) : []);
    // Shared voicemail targets are group ids too: named the same way, rather than printed as an id.
    const voicemailIdsOf = (q: (typeof cqRows)[number]) =>
      [q.overflow, q.timeout, q.no_agent_action]
        .map((a) => a as QueueAction | null)
        .filter((a) => a?.action === 'SharedVoicemail' && !!a.target?.trim())
        .map((a) => a!.target!.trim());
    const allGroupIds = [...new Set(cqRows.flatMap((q) => [...groupIdsOf(q), ...voicemailIdsOf(q)]).map((g) => g.trim().toLowerCase()))];
    const groupName = new Map(
      allGroupIds.length ? (await s.selectFrom('tenant_groups').select(['object_id', 'display_name']).where('object_id', 'in', allGroupIds).execute()).map((g) => [g.object_id.toLowerCase(), g.display_name]) : [],
    );
    const nameOf = (id: string) => groupName.get(id);
    for (const q of cqRows) {
      if (!liveCq.has(q.name.toLowerCase())) {
        notLive.push([q.name, 'Call queue', codeOf.get(q.site_id) ?? '—', 'Not found in Teams']);
        continue;
      }
      // Agent names, one per line - the customer needs to know who answers.
      const agents = [...(Array.isArray(q.agents) ? (q.agents as string[]) : []), ...groupIdsOf(q).map((g) => `Group: ${groupName.get(g.trim().toLowerCase()) ?? g}`)];
      const agentText = agents.length ? `${agents.slice(0, 20).join('\n')}${agents.length > 20 ? `\nand ${agents.length - 20} more` : ''}` : 'None';
      // one label/value card per queue, printed two across
      callQueues.push([
        ['Name', q.name],
        ['Site', codeOf.get(q.site_id) ?? '—'],
        ['Routing Method', q.routing_method],
        ['Alert Time (Sec)', String(q.agent_alert_time)],
        ['Agents', agentText],
        ['Overflow', targetSummary(q.overflow as QueueAction | null, 'calls', nameOf)],
        ['Timeout (Sec)', targetSummary(q.timeout as QueueAction | null, 'seconds', nameOf)],
        ['No Agents', targetSummary(q.no_agent_action as QueueAction | null, 'seconds', nameOf)],
      ]);
    }

    return { users, caps, resourceAccounts, autoAttendants, callQueues, notLive, policiesUsed, capModels };
  }
}
