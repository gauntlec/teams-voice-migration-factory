import { sql } from 'kysely';
import { TENANT_POLICY_TYPES, type LiveCallingSettings, type VoiceProfile } from '@tvmf/shared';
import type { Scoped } from './live-state';

/*
 * People's Teams voice setup as Discovery last read it (tenant_users), each policy with the settings Discovery stored for it - what
 * "Compare users" (Discovery > Users, an incident) and "Compare with Teams" (Design & Build) put side by side (shared/voice-compare.ts,
 * shared/design-compare.ts).
 */

/** Each policy's stored settings, keyed `<policy type>:<lower-case name>`. */
export async function policySettingsByName(s: Scoped): Promise<Map<string, Record<string, unknown>>> {
  const policies = await s.selectFrom('tenant_policies').select(['policy_type', 'name', 'data']).where('removed_at', 'is', null).execute();
  return new Map(policies.map((p) => [`${p.policy_type}:${p.name.toLowerCase()}`, p.data as Record<string, unknown>]));
}

/**
 * Voice profiles for people in Discovery, keyed by tenant_users.id. `ids` picks by id, `upns` by sign-in address (any case); a person
 * Discovery has marked removed is left out when looked up by address.
 */
export async function loadVoiceProfiles(s: Scoped, by: { ids?: string[]; upns?: string[] }): Promise<Map<string, VoiceProfile>> {
  const out = new Map<string, VoiceProfile>();
  const ids = [...new Set(by.ids ?? [])];
  const upns = [...new Set((by.upns ?? []).map((u) => u.toLowerCase()))];
  if (!ids.length && !upns.length) return out;
  const users = await s
    .selectFrom('tenant_users')
    .selectAll()
    .where((eb) =>
      eb.or([
        ...(ids.length ? [eb('id', 'in', ids)] : []),
        ...(upns.length ? [eb.and([eb(sql<string>`lower(upn)`, 'in', upns), eb('removed_at', 'is', null)])] : []),
      ]),
    )
    .execute();
  if (!users.length) return out;
  const byKey = await policySettingsByName(s);
  for (const u of users) {
    const assigned = (u.policies as Record<string, string | null> | null) ?? {};
    const policies: VoiceProfile['policies'] = {};
    for (const type of TENANT_POLICY_TYPES) {
      const name = assigned[type] ?? 'Global';
      policies[type] = { name, settings: byKey.get(`${type}:${name.toLowerCase()}`) ?? null };
    }
    out.set(u.id, {
      id: u.id,
      upn: u.upn,
      displayName: u.display_name,
      accountEnabled: u.account_enabled,
      accountType: u.account_type,
      enterpriseVoice: u.enterprise_voice_enabled,
      number: u.line_uri ? u.line_uri.replace(/^tel:/i, '') : null,
      usageLocation: u.usage_location,
      featureTypes: u.feature_types ?? [],
      policies,
      callingSettings: (u.calling_settings as LiveCallingSettings | null) ?? null,
      voicemail: { enabled: u.voicemail_enabled, language: u.voicemail_prompt_language },
      voiceSettingsAt: u.voice_settings_at ? new Date(u.voice_settings_at).toISOString() : null,
    });
  }
  return out;
}

/** When Discovery last finished a sync of the tenant; null = never. */
export async function lastDiscoverySyncAt(s: Scoped): Promise<string | null> {
  const run = await s
    .selectFrom('tenant_discovery_runs')
    .select(sql<string | null>`max(finished_at)`.as('at'))
    .where('kind', '=', 'sync')
    .where('status', '=', 'completed')
    .executeTakeFirst();
  return run?.at ? new Date(run.at).toISOString() : null;
}
