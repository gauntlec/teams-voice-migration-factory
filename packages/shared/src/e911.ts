import { z } from 'zod';
import { countryToIso } from './country';

/**
 * E911 per site (docs/E911-LOCATIONS.md, chunk C0): the site's switch, what Site Data asks the site for, the site contact's
 * confirmation of the civic address, and the notification requirements in the customer's words. Nothing here changes Teams.
 */

/** How the switch is set on Tenancy > Sites. Stored as discovery_sites.e911_enabled: automatic = null, on = true, off = false. */
export const E911_SETTINGS = ['automatic', 'on', 'off'] as const;
export type E911Setting = (typeof E911_SETTINGS)[number];

export function e911SettingOf(enabled: boolean | null | undefined): E911Setting {
  return enabled === true ? 'on' : enabled === false ? 'off' : 'automatic';
}

export function e911EnabledOf(setting: E911Setting): boolean | null {
  return setting === 'on' ? true : setting === 'off' ? false : null;
}

/** Automatic means on for a site in the United States, off everywhere else. */
export function e911IsOn(enabled: boolean | null | undefined, country: string | null | undefined): boolean {
  if (enabled === true || enabled === false) return enabled;
  return countryToIso(country) === 'US';
}

/** What Tenancy > Sites shows in its E911 column. */
export function e911SwitchLabel(enabled: boolean | null | undefined, country: string | null | undefined): string {
  if (enabled === true) return 'On';
  if (enabled === false) return 'Off';
  return e911IsOn(null, country) ? 'Automatic (on, US site)' : 'Automatic (off)';
}

/**
 * The things a site can be asked for beyond its address (section 3a). The address and its confirmation are always required
 * while E911 is on, so they are not in this list.
 */
export const E911_ITEMS = ['places', 'internal_subnets', 'wifi_access_points', 'switches', 'switch_ports', 'trusted_ips', 'network_site'] as const;
export type E911Item = (typeof E911_ITEMS)[number];

export const E911_ITEM_LABEL: Record<E911Item, string> = {
  places: 'Places (floors, wings, rooms)',
  internal_subnets: 'Internal subnets',
  wifi_access_points: 'Wi-Fi access points',
  switches: 'Network switches',
  switch_ports: 'Switch ports',
  trusted_ips: 'Trusted IP addresses',
  network_site: 'Network site',
};

/** The items in a sentence ("Still needed: places, internal subnets"). */
export const E911_ITEM_NOUN: Record<E911Item, string> = {
  places: 'places',
  internal_subnets: 'internal subnets',
  wifi_access_points: 'Wi-Fi access points',
  switches: 'network switches',
  switch_ports: 'switch ports',
  trusted_ips: 'trusted IP addresses',
  network_site: 'the network site',
};

export const E911_ASK_LEVELS = ['required', 'optional', 'not_asked'] as const;
export type E911AskLevel = (typeof E911_ASK_LEVELS)[number];

export const E911_ASK_LABEL: Record<E911AskLevel, string> = {
  required: 'Required',
  optional: 'Optional',
  not_asked: 'Not asked',
};

export type E911Requested = Record<E911Item, E911AskLevel>;

/**
 * The defaults when E911 is on (section 3a), by how the site gets its numbers. Direct Routing (or a mix) relies on dynamic
 * emergency calling, so it also needs the internal subnets and trusted IPs; Calling Plan, Operator Connect or not yet known
 * gets the lighter list.
 */
export function e911DefaultRequested(licensingModel: string | null | undefined): E911Requested {
  const directRouting = licensingModel === 'DirectRouting' || licensingModel === 'Mixed';
  return directRouting
    ? {
        places: 'required',
        internal_subnets: 'required',
        wifi_access_points: 'optional',
        switches: 'optional',
        switch_ports: 'optional',
        trusted_ips: 'required',
        network_site: 'not_asked',
      }
    : {
        places: 'required',
        internal_subnets: 'optional',
        wifi_access_points: 'optional',
        switches: 'not_asked',
        switch_ports: 'not_asked',
        trusted_ips: 'optional',
        network_site: 'not_asked',
      };
}

export const e911RequestedSchema = z.partialRecord(z.enum(E911_ITEMS), z.enum(E911_ASK_LEVELS));

/** What is saved (only the choices that differ from the defaults) laid over the defaults. Unknown keys and values are ignored. */
export function e911EffectiveRequested(stored: unknown, licensingModel: string | null | undefined): E911Requested {
  const out = e911DefaultRequested(licensingModel);
  const parsed = e911RequestedSchema.safeParse(stored ?? {});
  if (!parsed.success) return out;
  for (const item of E911_ITEMS) {
    const v = parsed.data[item];
    if (v) out[item] = v;
  }
  return out;
}

/** The choices to store: only those that differ from today's defaults, so a site that keeps the defaults follows them. */
export function e911RequestedOverrides(chosen: Partial<Record<E911Item, E911AskLevel>>, licensingModel: string | null | undefined): Partial<E911Requested> {
  const defaults = e911DefaultRequested(licensingModel);
  const out: Partial<E911Requested> = {};
  for (const item of E911_ITEMS) {
    const v = chosen[item];
    if (v && v !== defaults[item]) out[item] = v;
  }
  return out;
}

/** The Tenancy > Sites form holds one select per item, named e911_ask_<item>. */
export const e911AskField = (item: E911Item) => `e911_ask_${item}` as const;

/* ----------------------------- the address ----------------------------- */

/**
 * The site's civic addresses as one block of text: the main address, then each additional address. What the site contact
 * confirms, and kept with the confirmation, so a later change to any of them is noticed.
 */
export function e911AddressText(
  address: string | null | undefined,
  additional: readonly { label?: string | null; address: string | null | undefined }[] = [],
): string {
  const lines: string[] = [];
  const main = (address ?? '').trim();
  if (main) lines.push(main);
  for (const a of additional) {
    const text = (a.address ?? '').trim();
    if (!text) continue;
    const label = (a.label ?? '').trim();
    lines.push(label ? `${label}: ${text}` : text);
  }
  return lines.join('\n');
}

/** Two address texts are the same address when they differ only in spacing and case. */
export function sameE911Address(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  return norm(a) === norm(b);
}

/* ---------------------------- notifications ---------------------------- */

/** Who is told when someone at the site calls emergency services (the customer's requirement; Design & Build makes the policy). */
export const E911_NOTIFICATION_MODES = ['notification_only', 'conference_muted', 'conference_unmuted', 'none'] as const;
export type E911NotificationMode = (typeof E911_NOTIFICATION_MODES)[number];

export const E911_NOTIFICATION_MODE_LABEL: Record<E911NotificationMode, string> = {
  notification_only: 'Notify only',
  conference_muted: 'Conference them in, muted',
  conference_unmuted: 'Conference them in, able to speak',
  none: "Don't notify",
};

export const E911_NOTIFICATION_MODE_HINT: Record<E911NotificationMode, string> = {
  notification_only: 'A chat message in Teams tells them someone called emergency services.',
  conference_muted: 'They join the emergency call and can listen, but not speak.',
  conference_unmuted: 'They join the emergency call and can listen and speak.',
  none: 'Nobody is told.',
};

/** Teams allows at most 10 entries (users or groups) in an emergency calling policy's notification group, and 50 people in all. */
export const E911_MAX_NOTIFY_ENTRIES = 10;

const notifyEntry = z
  .string()
  .trim()
  .min(3)
  .max(256)
  .regex(/^[^\s@;,]+@[^\s@;,]+\.[^\s@;,]+$/, 'an email address or UPN of a user or group');

export const e911NotificationSchema = z
  .object({
    mode: z.enum(E911_NOTIFICATION_MODES),
    /** users or groups, by email address or UPN */
    notify: z.array(notifyEntry).max(E911_MAX_NOTIFY_ENTRIES, `at most ${E911_MAX_NOTIFY_ENTRIES} people or groups`).default([]),
    /** a phone number dialled into the call as well (it can listen, never speak) */
    dialOutNumber: z
      .string()
      .trim()
      .max(20)
      .regex(/^\+?[0-9]*$/, 'digits only, optional leading +')
      .optional()
      .or(z.literal('')),
    note: z.string().trim().max(1000).optional().or(z.literal('')),
  })
  .strict()
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    for (const [i, e] of v.notify.entries()) {
      const k = e.toLowerCase();
      if (seen.has(k)) ctx.addIssue({ code: 'custom', path: ['notify', i], message: `${e} is in the list twice` });
      seen.add(k);
    }
    if ((v.mode === 'notification_only' || v.mode.startsWith('conference')) && !v.notify.length && !v.dialOutNumber) {
      ctx.addIssue({ code: 'custom', path: ['notify'], message: 'Add at least one person or group to notify, or choose "Don\'t notify".' });
    }
  });
export type E911NotificationInput = z.input<typeof e911NotificationSchema>;
export type E911Notification = z.output<typeof e911NotificationSchema>;

export const e911ConfirmSchema = z.object({ confirmed: z.boolean() }).strict();
export type E911ConfirmInput = z.infer<typeof e911ConfirmSchema>;

/** A site's E911 state as Site Data reads it (siteSummary). */
export interface SiteE911 {
  setting: E911Setting;
  on: boolean;
  /** "On", "Off", "Automatic (on, US site)", "Automatic (off)" */
  label: string;
  requested: E911Requested;
  /** the site's addresses as one block of text, as they read now */
  addressText: string;
  confirmation: { byName: string | null; at: string; text: string } | null;
  notification: E911Notification | null;
  /** how many of each item the site has (siteSummary only; the site lists leave it out) */
  counts?: E911Counts;
  /** what's still needed while E911 is on (e911Missing); siteSummary only */
  missing?: string[];
}

/* ------------------------- collecting (chunk C1) ------------------------- */

/**
 * The lists Site Data's Emergency locations tab collects (section 3a). Internal subnets are the seventh item: they stay in the
 * Subnets list on the Network & E911 tab, with a place on each. Raw information only, kept as the customer typed it: Design &
 * Build checks it and turns it into Teams settings.
 */
export const E911_COLLECT_KINDS = ['places', 'wifi_access_points', 'switches', 'switch_ports', 'trusted_ips', 'network_sites'] as const;
export type E911CollectKind = (typeof E911_COLLECT_KINDS)[number];

/** The table each list is kept in. */
export const E911_COLLECT_TABLE = {
  places: 'discovery_locations',
  wifi_access_points: 'discovery_wireless_access_points',
  switches: 'discovery_switches',
  switch_ports: 'discovery_switch_ports',
  trusted_ips: 'discovery_trusted_ips',
  network_sites: 'discovery_network_sites',
} as const satisfies Record<E911CollectKind, string>;

/** The item (E911_ITEMS) each list answers. */
export const E911_COLLECT_ITEM: Record<E911CollectKind, E911Item> = {
  places: 'places',
  wifi_access_points: 'wifi_access_points',
  switches: 'switches',
  switch_ports: 'switch_ports',
  trusted_ips: 'trusted_ips',
  network_sites: 'network_site',
};

/** The lists that say where something is: they carry a place (see e911PlaceRef). */
export const E911_PLACED_KINDS = ['wifi_access_points', 'switches', 'switch_ports'] as const satisfies readonly E911CollectKind[];

/**
 * Where something is, as one value for a picker:
 * - "main": the site's main address, whole building (the site's default place, and what an empty value means);
 * - "address:<id>": another of the site's addresses, whole building;
 * - "<place id>": a place (floor, wing, room) in one of the addresses.
 * Stored as two columns, address_id and place_id (both null for "main").
 */
export const E911_MAIN_PLACE = 'main';

export function e911PlaceRef(row: { address_id?: string | null; place_id?: string | null }): string {
  if (row.place_id) return row.place_id;
  if (row.address_id) return `address:${row.address_id}`;
  return E911_MAIN_PLACE;
}

/** The picker's value as columns; a place's own address is filled in by the API from the place. */
export function e911PlaceColumns(ref: string | null | undefined): { address_id: string | null; place_id: string | null } {
  if (!ref || ref === E911_MAIN_PLACE) return { address_id: null, place_id: null };
  if (ref.startsWith('address:')) return { address_id: ref.slice('address:'.length), place_id: null };
  return { address_id: null, place_id: ref };
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A place picker's value: '', null or "main" is the main address, whole building. */
export const e911PlaceRefSchema = z.preprocess(
  (v) => (v === '' || v == null ? null : v),
  z
    .string()
    .refine((v) => v === E911_MAIN_PLACE || GUID.test(v.startsWith('address:') ? v.slice('address:'.length) : v), 'pick a place from the list')
    .nullable()
    .optional(),
);

const text = (max: number) => z.string().trim().min(1).max(max);
const optText = (max: number) => z.string().trim().max(max).optional().or(z.literal(''));
const siteId = z.guid();
const optNumber = (min: number, max: number) =>
  z.preprocess((v) => (v === '' || v == null ? null : v), z.coerce.number().int().min(min).max(max).nullable().optional());

/** What each list takes. Values are free text on purpose (raw information): Design & Build flags any that won't deploy. */
export const e911CollectSchemas = {
  places: z
    .object({
      site_id: siteId,
      name: text(120),
      /** null = the site's main address */
      address_id: z.preprocess((v) => (v === '' || v == null ? null : v), z.guid().nullable().optional()),
      description: optText(500),
    })
    .strict(),
  wifi_access_points: z
    .object({ site_id: siteId, bssid: text(64), description: optText(500), place: e911PlaceRefSchema })
    .strict(),
  switches: z
    .object({ site_id: siteId, chassis_id: text(64), description: optText(500), place: e911PlaceRefSchema })
    .strict(),
  switch_ports: z
    .object({ site_id: siteId, switch_id: z.guid(), port_id: text(64), description: optText(500), place: e911PlaceRefSchema })
    .strict(),
  trusted_ips: z
    .object({ site_id: siteId, ip_address: text(64), mask: optNumber(0, 128), description: optText(500) })
    .strict(),
  network_sites: z
    .object({ site_id: siteId, name: text(120), subnets: optText(2000), description: optText(500) })
    .strict(),
} as const satisfies Record<E911CollectKind, z.ZodType>;
export type E911CollectInput<K extends E911CollectKind> = z.infer<(typeof e911CollectSchemas)[K]>;

/** How many of each item a site has; internal subnets are counted from the Subnets list (scope internal). */
export type E911Counts = Record<E911Item, number>;

/**
 * What a site with E911 on still needs, in plain words: the address, its confirmation, and every required item with nothing in
 * it. Empty when E911 is off or nothing is missing. Shown on the Emergency locations tab and in the site's progress.
 */
export function e911Missing(e: { on: boolean; addressText: string; confirmed: boolean; requested: E911Requested }, counts: E911Counts): string[] {
  if (!e.on) return [];
  const out: string[] = [];
  if (!e.addressText.trim()) out.push('the civic address');
  else if (!e.confirmed) out.push('the civic address confirmation');
  for (const item of E911_ITEMS) {
    if (e.requested[item] === 'required' && !(counts[item] > 0)) out.push(E911_ITEM_NOUN[item]);
  }
  return out;
}
