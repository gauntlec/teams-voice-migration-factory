import { linkSiteDataResourceAccount, linkVoiceAppRowToObject, type ResourceAccountLink, type VoiceAppKind } from '@tvmf/db';
import { exactNameMatches, saveAutoAttendantSchedules, saveDiscoveredRecord, specForType, type Scoped } from './discovery/run';
import type { CmdletInvocation, TeamsExecutor } from './teams/executor';

/**
 * Linking what a live deployment creates to its design (docs/DEPLOYMENT.md, "Linking what a run creates"). Before this, a new auto
 * attendant or call queue only met its design when Discovery next ran and someone used Add to site, so until then the design and
 * Teams looked unrelated: drift, a second New-Cs* on the next run, call flow diagrams and handover with nothing live behind them.
 *
 * Never used for a What-If run: nothing was created, so there is nothing to link.
 */

type Rec = Record<string, unknown>;

/** The PowerShell variable a create keeps its result in, so its Teams Identity can be read straight from what the cmdlet returned. */
export const CREATED_VOICE_APP_VAR = 'voxshiftNewVoiceApp';

/**
 * The call as sent: a create that really goes to Teams keeps its result in CREATED_VOICE_APP_VAR, so its Identity can be read from
 * it. A What-If run, or a tenant set to read-only, sends nothing and is left exactly as planned (so its script is unchanged too).
 */
export function keepCreatedResult(call: CmdletInvocation, sendsToTeams: boolean): CmdletInvocation {
  if (!sendsToTeams || (call.cmdlet !== 'New-CsCallQueue' && call.cmdlet !== 'New-CsAutoAttendant')) return call;
  return { ...call, assignTo: CREATED_VOICE_APP_VAR };
}

export interface VoiceAppLinkResult {
  linked: boolean;
  /** The new object's Teams Identity, when known (from the create itself or the read-back). */
  identity?: string;
  /** Why it is not linked yet, in words: saved on the create's change row and shown in the Live window. */
  reason?: string;
  /** The row's Site Data voice app (or Call flow) now points at the object as well. */
  siteDataLinked?: boolean;
}

const WHAT: Record<VoiceAppKind, string> = { auto_attendant: 'auto attendants', call_queue: 'call queues' };

/**
 * Just after New-CsCallQueue / New-CsAutoAttendant succeeded: finds what was created, stores it as Discovery would, and links the
 * design row and its Site Data record to it.
 *
 * 1. The Identity comes from the create's own result when it was kept in `fromVar` (CREATED_VOICE_APP_VAR); otherwise the object is
 *    looked up by its exact name.
 * 2. The object is read back with the cmdlet and settings a Discovery sync uses (an auto attendant's schedules too) and stored.
 * 3. The row remembers the Identity and its Site Data voice app points at the stored object (linkVoiceAppRowToObject).
 *
 * When it can't be done safely it says why and links nothing: the read-back failed or found nothing (an Identity from the create is
 * still remembered, so the next run won't create it again), or several objects have that exact name (all are stored, as a sync
 * would, and none is picked). Discovery and Add to site still link it later. It never throws for a Teams problem: the create has
 * already happened, and the run carries on.
 */
export async function linkCreatedVoiceApp(
  s: Scoped,
  exec: TeamsExecutor,
  args: { kind: VoiceAppKind; rowId: string; name: string; fromVar?: string },
): Promise<VoiceAppLinkResult> {
  const { kind, rowId, name } = args;
  const spec = specForType(kind);
  let identity: string | undefined;
  if (args.fromVar && exec.readVar) {
    try {
      const got = await exec.readVar(args.fromVar, ['Identity', 'Name']);
      // a result for something else (an older value of the variable) is not used
      if (got.Identity && (!got.Name || got.Name.trim().toLowerCase() === name.trim().toLowerCase())) identity = got.Identity;
    } catch {
      // fall back to the name below
    }
  }

  let records: Rec[];
  try {
    const recs = await exec.query(spec.command, identity ? { Identity: identity } : { NameFilter: name }, { select: spec.select, depth: spec.depth });
    records = identity
      ? recs.filter((r): r is Rec => !!r && typeof r === 'object').filter((r) => typeof r.Identity !== 'string' || r.Identity.toLowerCase() === identity!.toLowerCase())
      : exactNameMatches(recs, name);
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    return notReadBack(s, kind, rowId, identity, `it could not be read back from Teams (${message.slice(0, 200)})`);
  }

  if (records.length > 1) {
    // What a sync would store, so the next preview sees every one of them and holds the row back instead of creating a third.
    for (const r of records) await saveDiscoveredRecord(s, null, kind, r);
    return {
      linked: false,
      reason: `Created in Teams, but Teams has ${records.length} ${WHAT[kind]} called "${name}", so it is not linked to one of them. Link the right one with Discovery > Add to site.`,
    };
  }
  if (records.length === 0) return notReadBack(s, kind, rowId, identity, 'Teams did not return it when it was read back');

  const record = records[0]!;
  const tenantObjectId = await saveDiscoveredRecord(s, null, kind, record);
  const liveIdentity = typeof record.Identity === 'string' && record.Identity ? record.Identity : identity;
  if (!tenantObjectId) return notReadBack(s, kind, rowId, liveIdentity, 'what Teams returned had no Identity');
  if (kind === 'auto_attendant') {
    // Without its schedules the attendant reads as different from its design until the next sync; never a reason not to link.
    await saveAutoAttendantSchedules(s, exec, null, record).catch(() => undefined);
  }
  const link = await linkVoiceAppRowToObject(s, kind, rowId, tenantObjectId);
  if (link.conflict) {
    return { linked: false, identity: link.identity ?? undefined, reason: `Created in Teams, but its Design & Build row already deploys to another Teams object, so it is not linked. Check the row against Discovery.` };
  }
  return { linked: true, identity: link.identity ?? liveIdentity, siteDataLinked: link.siteDataLinked };
}

/** Created, but not read back: an Identity from the create is still remembered (only ever filled in), which keeps the next run from creating it again. */
async function notReadBack(s: Scoped, kind: VoiceAppKind, rowId: string, identity: string | undefined, why: string): Promise<VoiceAppLinkResult> {
  if (identity) {
    await s
      .updateTable(kind === 'call_queue' ? 'build_call_queues' : 'build_auto_attendants')
      .set({ teams_identity: identity })
      .where('id', '=', rowId)
      .where('teams_identity', 'is', null)
      .execute();
    return {
      linked: false,
      identity,
      reason: `Created in Teams, but ${why}. Its Teams id is kept, so it is not created again; it is linked to Site Data when Discovery next reads the voice apps.`,
    };
  }
  return { linked: false, reason: `Created in Teams, but ${why}, so it is not linked to its design yet. Run Discovery before deploying this site again.` };
}

/**
 * After a live run: the Site Data record of each resource account the run dealt with points at its discovered account (by UPN).
 * Voxshift never creates resource accounts live (New-CsOnlineApplicationInstance waits for licensing), so these are accounts that
 * already exist. One the run changed but Discovery has not stored is read back first (Get-CsOnlineApplicationInstance -Identity, as
 * a sync reads it). Returns each row's outcome; a Teams failure is reported for that row and never stops the others.
 */
export async function linkResourceAccountsAfterRun(
  s: Scoped,
  exec: TeamsExecutor | undefined,
  rows: { id: string; upn: string; changed: boolean }[],
): Promise<Map<string, ResourceAccountLink | 'read_failed'>> {
  const out = new Map<string, ResourceAccountLink | 'read_failed'>();
  const spec = specForType('resource_account');
  for (const row of rows) {
    let result: ResourceAccountLink | 'read_failed' = await linkSiteDataResourceAccount(s, row.id);
    if (result === 'not_discovered' && row.changed && exec && row.upn.trim()) {
      try {
        const recs = await exec.query(spec.command, { Identity: row.upn }, { select: spec.select, depth: spec.depth });
        const mine = recs.filter((r): r is Rec => !!r && typeof r === 'object' && typeof (r as Rec).UserPrincipalName === 'string' && ((r as Rec).UserPrincipalName as string).toLowerCase() === row.upn.toLowerCase());
        for (const r of mine) await saveDiscoveredRecord(s, null, 'resource_account', r);
        if (mine.length) result = await linkSiteDataResourceAccount(s, row.id);
      } catch {
        result = 'read_failed';
      }
    }
    out.set(row.id, result);
  }
  return out;
}
