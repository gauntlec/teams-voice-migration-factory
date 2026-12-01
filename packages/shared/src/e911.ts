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
}
