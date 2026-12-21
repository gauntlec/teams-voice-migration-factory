import { sql, type RawBuilder } from 'kysely';
import { TENANT_OBJECT_CHANGE_KINDS, TENANT_OBJECT_TYPES, TENANT_POLICY_TYPES, tenantPolicyColumnKey } from '@tvmf/shared';
import type { ListColumns } from '../../common/list-query';

/*
 * What each Discovery list can be sorted and filtered by, across every page (common/list-query.ts). The web's headings use the same keys
 * (apps/web/src/pages/discovery/tables.tsx, history.tsx). A customer can have 50,000 users, so none of this is done in the browser.
 */

/** A whole-tenant table in this customer's schema, for a lookup inside a column's SQL. */
const tbl = (schema: string, name: string) => sql.table(`${schema}.${name}`);

/** Users list: the column with the site its number points at is worked out in code (site suggestions), not stored. */
export const SITE_FROM_NUMBER = 'site_from_number';

/** Discovery > Users (`tenant_users as u`, left-joined to the Site Data user it is linked to as `d`). */
export function userListColumns(schema: string): ListColumns {
  const number = sql`regexp_replace(u.line_uri, '^tel:', '', 'i')`;
  const policies: ListColumns = Object.fromEntries(
    TENANT_POLICY_TYPES.map((type) => [tenantPolicyColumnKey(type), { sql: sql`u.policies->>${sql.lit(type)}`, filter: 'choice' as const }]),
  );
  return {
    upn: { sql: sql.ref('u.upn'), filter: 'text' },
    display_name: { sql: sql.ref('u.display_name'), filter: 'text' },
    account_type: { sql: sql.ref('u.account_type'), filter: 'choice' },
    // An account Teams says nothing about is treated as enabled, as everywhere else in Discovery.
    account_enabled: { sql: sql`coalesce(u.account_enabled, true)`, type: 'boolean', filter: 'choice', options: ['true', 'false'] },
    enterprise_voice_enabled: { sql: sql.ref('u.enterprise_voice_enabled'), type: 'boolean', filter: 'choice', options: ['true', 'false'] },
    line_uri: { sql: number, filter: 'text' },
    // The number's type is on the number Discovery read (Get-CsPhoneNumberAssignment), looked up by its unique (type, key) index.
    number_type: {
      sql: sql`(select p.data->>'NumberType' from ${tbl(schema, 'tenant_objects')} p where p.object_type = 'phone_number' and p.removed_at is null and p.object_key = split_part(${number}, ';', 1) limit 1)`,
      filter: 'choice',
    },
    feature_types: { sql: sql.ref('u.feature_types'), array: true, filter: 'choice' },
    ...policies,
    department: { sql: sql.ref('u.department'), filter: 'text' },
    usage_location: { sql: sql.ref('u.usage_location'), filter: 'choice' },
    site_data: { sql: sql`(d.id is not null)`, type: 'boolean', filter: 'choice', options: ['true', 'false'] },
    [SITE_FROM_NUMBER]: { filter: 'choice' },
  };
}

/** The Users list's own order (real, voice-enabled users first; leavers and ineligible accounts sink to the end), then the row. */
export const USER_LIST_ORDER = [sql`(u.account_type = 'User') desc`, sql`u.enterprise_voice_enabled desc`, sql.ref('u.display_name'), sql.ref('u.upn')];
export const USER_LIST_TIE = [sql.ref('u.id')];

/**
 * A value from an object's stored Teams data, as the list shows it: a list of values reads "a, b" (str() in the web's
 * discoveryShared.tsx), anything else as its text.
 */
function dataText(field: string): RawBuilder<unknown> {
  const f = sql.lit(field);
  return sql`case jsonb_typeof(o.data->${f}) when 'array' then (select string_agg(x, ', ') from jsonb_array_elements_text(o.data->${f}) x) else o.data->>${f} end`;
}
/** A whole number from an object's data (a port, a mask), so it sorts as a number; anything else is blank. */
function dataNumber(field: string): RawBuilder<unknown> {
  const f = sql.lit(field);
  return sql`case when o.data->>${f} ~ '^[0-9]{1,9}$' then (o.data->>${f})::int end`;
}

/**
 * The Teams data fields the object lists show (Discovery.tsx), each as `data.<column>`: [column, Teams field, filter]. A field that a type
 * doesn't have is simply empty for it.
 */
const OBJECT_DATA_FIELDS: [string, string, 'text' | 'choice'][] = [
  ['number_type', 'NumberType', 'choice'],
  ['activation_state', 'ActivationState', 'choice'],
  ['iso_country_code', 'IsoCountryCode', 'choice'],
  ['user_principal_name', 'UserPrincipalName', 'text'],
  ['application_id', 'ApplicationId', 'choice'],
  ['phone_number', 'PhoneNumber', 'text'],
  ['enabled', 'Enabled', 'choice'],
  ['number_pattern', 'NumberPattern', 'text'],
  ['online_pstn_gateway_list', 'OnlinePstnGatewayList', 'text'],
  ['online_pstn_usages', 'OnlinePstnUsages', 'text'],
  ['city', 'City', 'text'],
  ['country_or_region', 'CountryOrRegion', 'choice'],
  ['validation_status', 'ValidationStatus', 'choice'],
  ['location_id', 'LocationId', 'text'],
  ['description', 'Description', 'text'],
  ['language_id', 'LanguageId', 'choice'],
  ['time_zone_id', 'TimeZoneId', 'choice'],
  ['routing_method', 'RoutingMethod', 'choice'],
  ['type', 'Type', 'choice'],
];

/**
 * The object lists (phone numbers, resource accounts, voice apps, voice routing, emergency...): `tenant_objects as o`, left-joined to the
 * Site Data site the object is already on as `ds`.
 */
export function objectListColumns(schema: string): ListColumns {
  const data: ListColumns = Object.fromEntries(OBJECT_DATA_FIELDS.map(([key, field, filter]) => [`data.${key}`, { sql: dataText(field), filter }]));
  return {
    display_name: { sql: sql`coalesce(o.display_name, o.object_key)`, filter: 'text' },
    object_key: { sql: sql.ref('o.object_key'), filter: 'text' },
    // When it was last seen: its own change date, or the latest full read of its type when that is later (withLastSeen in the service).
    last_seen: {
      sql: sql`greatest(o.discovered_at, case when o.removed_at is null then (select w.swept_at from ${tbl(schema, 'tenant_object_sweeps')} w where w.object_type = o.object_type) end)`,
      type: 'date',
    },
    site: { sql: sql.ref('ds.sitecode'), filter: 'choice' },
    ...data,
    'data.sip_signaling_port': { sql: dataNumber('SipSignalingPort'), type: 'number', filter: 'choice' },
    'data.mask_bits': { sql: dataNumber('MaskBits'), type: 'number', filter: 'choice' },
    'data.agents': { sql: sql`case when jsonb_typeof(o.data->'Agents') = 'array' then jsonb_array_length(o.data->'Agents') end`, type: 'number' },
    'data.address': { sql: sql`nullif(concat_ws(' ', nullif(o.data->>'HouseNumber', ''), nullif(o.data->>'StreetName', '')), '')`, filter: 'text' },
    'data.assigned_to': {
      sql: sql`coalesce(nullif(o.data->'AssignedTo'->>'displayName', ''), nullif(o.data->'AssignedTo'->>'upn', ''), nullif(o.data->>'AssignedPstnTargetId', ''))`,
      filter: 'text',
    },
  };
}
export const OBJECT_LIST_ORDER = [sql.ref('o.object_type'), sql`coalesce(o.display_name, o.object_key)`];
export const OBJECT_LIST_TIE = [sql.ref('o.id')];

/** Discovery > Policies (`tenant_policies`). */
export const POLICY_LIST_COLUMNS: ListColumns = {
  policy_type: { sql: sql.ref('policy_type'), filter: 'choice', options: TENANT_POLICY_TYPES },
  name: { sql: sql.ref('name'), filter: 'text' },
  is_global: { sql: sql.ref('is_global'), type: 'boolean', filter: 'choice', options: ['true', 'false'] },
};
export const POLICY_LIST_ORDER = [sql.ref('policy_type'), sql`is_global desc`, sql.ref('name')];
export const POLICY_LIST_TIE = [sql.ref('id')];

/** Discovery > Changes: what one run added, changed or removed (`tenant_object_versions`). */
export const CHANGE_LIST_COLUMNS: ListColumns = {
  object_type: { sql: sql.ref('object_type'), filter: 'choice', options: TENANT_OBJECT_TYPES },
  display_name: { sql: sql`coalesce(display_name, object_key)`, filter: 'text' },
  change_kind: { sql: sql.ref('change_kind'), filter: 'choice', options: TENANT_OBJECT_CHANGE_KINDS },
  changed_fields: { sql: sql.ref('changed_fields'), array: true, filter: 'choice' },
};
export const CHANGE_LIST_ORDER = [sql.ref('object_type'), sql`coalesce(display_name, object_key)`];
export const CHANGE_LIST_TIE = [sql.ref('id')];

/** Discovery > M365 groups (`tenant_groups`). */
export const GROUP_LIST_COLUMNS: ListColumns = {
  display_name: { sql: sql.ref('display_name'), filter: 'text' },
  mail: { sql: sql.ref('mail'), filter: 'text' },
  object_id: { sql: sql.ref('object_id'), filter: 'text' },
  synced_at: { sql: sql.ref('synced_at'), type: 'date' },
};
export const GROUP_LIST_ORDER = [sql.ref('display_name')];
export const GROUP_LIST_TIE = [sql.ref('id')];
