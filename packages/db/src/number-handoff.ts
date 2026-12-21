import { sql } from 'kysely';
import { numberAssignmentCall, numberMatchKey, planNumberHandoffs, type LiveNumberHolder, type NumberHandoffPlan, type NumberHandoffRow } from '@tvmf/shared';
import type { Scoped } from './live-state';
import { planIdentityRows, planResourceAccountRows } from './plan-rows';

/*
 * Who Teams has a number on now, for the "number still held by someone else" check (packages/shared/src/number-handoff.ts).
 * Both from the last Discovery sync: each user's or resource account's own number (tenant_users.line_uri, which a deployment's
 * re-check and Design & Build's Validate also refresh) first, then the number inventory's live holder for anything else Teams has
 * a number on (a user the sync leaves out, or something that isn't a user at all).
 */

const CHUNK = 2000;
const chunks = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));

/** Who Teams has each of these numbers on, keyed by numberMatchKey. A number nobody has is not in the map. */
export async function liveNumberHolders(s: Scoped, numbers: string[]): Promise<Map<string, LiveNumberHolder>> {
  const keys = [...new Set(numbers.map(numberMatchKey).filter((k) => k.length >= 7))];
  const out = new Map<string, LiveNumberHolder>();
  if (!keys.length) return out;

  for (const part of chunks(keys)) {
    const users = await s
      .selectFrom('tenant_users')
      .select(['upn', 'display_name', 'account_type', 'line_uri'])
      .where('removed_at', 'is', null)
      .where('line_uri', 'is not', null)
      .where(sql<string>`right(regexp_replace(split_part(line_uri, ';', 1), '\\D', '', 'g'), 10)`, 'in', part)
      .orderBy('upn')
      .execute();
    for (const u of users) {
      const k = numberMatchKey(u.line_uri);
      if (out.has(k)) continue;
      out.set(k, { upn: u.upn.toLowerCase(), name: u.display_name, kind: /resourceaccount/i.test(u.account_type ?? '') ? 'resource_account' : 'user' });
    }
  }

  const rest = keys.filter((k) => !out.has(k));
  const inventory: { e164: string; live_holder_kind: string | null; live_holder_upn: string | null; live_holder_name: string | null }[] = [];
  for (const part of chunks(rest)) {
    inventory.push(
      ...(await s
        .selectFrom('phone_numbers')
        .select(['e164', 'live_holder_kind', 'live_holder_upn', 'live_holder_name'])
        .where('live_status', 'is not', null)
        .where(sql<string>`right(regexp_replace(e164, '\\D', '', 'g'), 10)`, 'in', part)
        .execute()),
    );
  }
  // A holder the sync also read as a user, whose own number is now something else (moved by a deployment since): no longer holds it.
  const named = [...new Set(inventory.map((n) => n.live_holder_upn?.toLowerCase()).filter((u): u is string => !!u))];
  const known = new Set<string>();
  for (const part of chunks(named)) {
    const rows = await s.selectFrom('tenant_users').select('upn').where('removed_at', 'is', null).where(sql`lower(upn)`, 'in', part).execute();
    for (const r of rows) known.add(r.upn.toLowerCase());
  }
  for (const n of inventory) {
    const k = numberMatchKey(n.e164);
    if (out.has(k)) continue;
    const upn = n.live_holder_upn?.toLowerCase() ?? null;
    if (upn && known.has(upn)) continue;
    const kind = n.live_holder_kind === 'user' || n.live_holder_kind === 'resource_account' ? n.live_holder_kind : 'other';
    out.set(k, { upn, name: n.live_holder_name, kind });
  }
  return out;
}

/**
 * The number hand-offs for one deployment's users, common area phones and resource accounts (`rows`, all in the run): who still
 * holds each number they are given, the holders' own design rows when they are not in the run, and from those the order to deploy
 * in and the rows to hold back. Used by Planned changes and by the deployment run.
 */
export async function numberHandoffsFor(s: Scoped, siteId: string, rows: Omit<NumberHandoffRow, 'inRun' | 'sameSite'>[]): Promise<NumberHandoffPlan> {
  const run: NumberHandoffRow[] = rows.map((r) => ({ ...r, inRun: true, sameSite: true }));
  const wanted = run.filter((r) => !r.skipped).map((r) => numberAssignmentCall(r.calls)?.parameters.PhoneNumber).filter((n): n is string => typeof n === 'string');
  const holders = await liveNumberHolders(s, wanted);
  if (!holders.size) return planNumberHandoffs(run, holders);

  // The holders' own design rows, wherever they are, when they are not in this deployment: does the design move them off the number?
  const inRun = new Set(run.map((r) => r.upn.toLowerCase()));
  const runIds = new Set(run.map((r) => r.id));
  const outside = [...new Set([...holders.values()].map((h) => h.upn).filter((u): u is string => !!u && !inRun.has(u)))];
  const others: NumberHandoffRow[] = [];
  if (outside.length) {
    for (const [table, objectType] of [
      ['build_users', 'user'],
      ['build_caps', 'cap'],
    ] as const) {
      const found = await s.selectFrom(table).select(['id', 'site_id']).where('hidden', '=', false).where(sql`lower(upn)`, 'in', outside).execute();
      for (const [site, ids] of groupBySite(found.filter((f) => !runIds.has(f.id)))) {
        for (const p of await planIdentityRows(s, table, objectType, site, ids)) others.push({ id: p.id, objectType, upn: p.upn, calls: p.calls, inRun: false, sameSite: site === siteId });
      }
    }
    const ras = await s.selectFrom('build_resource_accounts').select(['id', 'site_id']).where(sql`lower(upn)`, 'in', outside).execute();
    for (const [site, ids] of groupBySite(ras.filter((f) => !runIds.has(f.id)))) {
      for (const p of await planResourceAccountRows(s, site, ids)) others.push({ id: p.id, objectType: 'resource_account', upn: p.upn, calls: p.calls, inRun: false, sameSite: site === siteId });
    }
  }
  return planNumberHandoffs([...run, ...others], holders);
}

function groupBySite(rows: { id: string; site_id: string }[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of rows) out.set(r.site_id, [...(out.get(r.site_id) ?? []), r.id]);
  return out;
}
