import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { disabledFeatures, getDeviceIncidentSettings, platformDb, tenantDb, tenantSchemaName } from '@tvmf/db';
import { INC_OPEN_STATUSES, deviceIncidentDedupKey, deviceIncidentFields, planDeviceIncidents, type DeviceForIncident, type DeviceKind, type DeviceState } from '@tvmf/shared';
import type { TenantContext } from '../../common/request';
import { InjectDb, type Db } from '../../db/db.module';
import { actorCols } from './agent-actor';
import { deviceMonitoringActor } from './intake-actor';
import { IncidentIntakeService } from './incident-intake.service';

export interface DeviceIncidentStats {
  raised: number;
  counted: number;
  recovered: number;
  errors: number;
}

const iso = (v: string | Date) => new Date(v).toISOString();
const UTC = (v: string) => `${iso(v).replace('T', ' ').slice(0, 16)} UTC`;

/**
 * Monitoring raising incidents (docs/INTAKE.md "Devices that go down"). For each customer who has switched it on (Monitoring > Alerts), a
 * device that has been down long enough raises an incident, once per down spell, with the key device:<monitor id>: a device that keeps
 * going down and coming back adds to the same open incident instead of raising more. When the device comes back the incident gets a note;
 * a person decides whether it is fixed. Nothing happens while Monitoring is off (for everyone or for the customer) or Managed Services is
 * off for the customer. A pass runs every 30 seconds (DEVICE_INCIDENTS_INTERVAL_SECONDS, 0 = off).
 */
@Injectable()
export class DeviceIncidentsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('DeviceIncidents');
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @InjectDb() private readonly db: Db,
    private readonly intake: IncidentIntakeService,
  ) {}

  onModuleInit() {
    const every = Number(process.env.DEVICE_INCIDENTS_INTERVAL_SECONDS ?? 30);
    if (process.env.NODE_ENV === 'test' || process.env.VITEST || !(every > 0)) return;
    this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(`pass failed: ${(e as Error).message}`)), every * 1000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(opts: { tenantId?: string; now?: Date } = {}): Promise<DeviceIncidentStats> {
    const stats: DeviceIncidentStats = { raised: 0, counted: 0, recovered: 0, errors: 0 };
    if (this.running) return stats;
    this.running = true;
    try {
      if ((await disabledFeatures(this.db)).includes('monitoring')) return stats;
      let q = platformDb(this.db)
        .selectFrom('tenants')
        .select(['id', 'slug', 'name', 'schema_name', 'teams_read_only'])
        .where('status', '=', 'active')
        .where('monitoring_enabled', '=', true)
        .where('managed_services_enabled', '=', true);
      if (opts.tenantId) q = q.where('id', '=', opts.tenantId);
      for (const row of await q.execute()) {
        const t: TenantContext = { id: row.id, slug: row.slug, name: row.name, schema: row.schema_name || tenantSchemaName(row.id), siteScope: null, teamsReadOnly: row.teams_read_only, managedServices: true };
        try {
          await this.forTenant(t, opts.now ?? new Date(), stats);
        } catch (e) {
          stats.errors++;
          this.log.warn(`${t.schema}: ${(e as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
    return stats;
  }

  private async forTenant(t: TenantContext, now: Date, stats: DeviceIncidentStats) {
    const s = tenantDb(this.db, t.schema);
    const settings = await getDeviceIncidentSettings(s);
    if (!settings.enabled) return;
    const rows = await s
      .selectFrom('device_monitors')
      .select(['kuma_id', 'name', 'sitecode', 'device_kind', 'state', 'since', 'message', 'incident_since'])
      .where((eb) => eb.or([eb('state', '=', 'down'), eb('incident_since', 'is not', null)]))
      .execute();
    const devices: DeviceForIncident[] = rows.map((r) => ({
      kumaId: r.kuma_id,
      name: r.name,
      sitecode: r.sitecode,
      deviceKind: r.device_kind as DeviceKind,
      state: r.state as DeviceState,
      since: iso(r.since),
      message: r.message,
      incidentSince: r.incident_since ? iso(r.incident_since) : null,
    }));
    const plan = planDeviceIncidents({ settings, enabledAt: settings.enabledAt, devices, now });
    const actor = deviceMonitoringActor();

    for (const d of plan.raise) {
      const f = deviceIncidentFields(d);
      const r = await this.intake.report(
        t,
        { actor, source: 'monitor', key: deviceIncidentDedupKey(d.kumaId), ...f, details: { source: actor.displayName, device: d.name, sitecode: d.sitecode }, againText: `${d.name} went down again at ${UTC(d.since)}.` },
        now,
      );
      if (r.action === 'created') stats.raised++;
      else stats.counted++;
      await s.updateTable('device_monitors').set({ incident_since: d.since }).where('kuma_id', '=', d.kumaId).execute();
    }

    for (const d of plan.recovered) {
      const open = await s
        .selectFrom('incidents')
        .select(['id'])
        .where('dedup_key', '=', deviceIncidentDedupKey(d.kumaId))
        .where('status', 'in', [...INC_OPEN_STATUSES])
        .executeTakeFirst();
      if (open) {
        await s
          .insertInto('incident_events')
          .values({ incident_id: open.id, kind: 'comment', body: `${d.name} is back up since ${UTC(d.since)}. Check with the customer before resolving the incident.`, internal: true, meta: JSON.stringify({ recovered: true }), ...actorCols(actor) })
          .execute();
        stats.recovered++;
      }
      await s.updateTable('device_monitors').set({ incident_since: null }).where('kuma_id', '=', d.kumaId).execute();
    }
  }
}
