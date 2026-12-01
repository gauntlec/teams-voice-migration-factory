import { describe, expect, it } from 'vitest';
import {
  e911AddressText,
  e911DefaultRequested,
  e911EffectiveRequested,
  e911IsOn,
  e911NotificationSchema,
  e911RequestedOverrides,
  e911SwitchLabel,
  sameE911Address,
} from './e911';
import { discoverySiteSchema } from './dto';

describe('E911 switch', () => {
  it('is on automatically for a US site and off elsewhere, unless set', () => {
    expect(e911IsOn(null, 'United States')).toBe(true);
    expect(e911IsOn(null, 'USA')).toBe(true);
    expect(e911IsOn(null, 'us')).toBe(true);
    expect(e911IsOn(null, 'United Kingdom')).toBe(false);
    expect(e911IsOn(null, null)).toBe(false);
    expect(e911IsOn(true, 'UK')).toBe(true);
    expect(e911IsOn(false, 'US')).toBe(false);
  });

  it('labels the column', () => {
    expect(e911SwitchLabel(null, 'US')).toBe('Automatic (on, US site)');
    expect(e911SwitchLabel(null, 'GB')).toBe('Automatic (off)');
    expect(e911SwitchLabel(true, 'GB')).toBe('On');
    expect(e911SwitchLabel(false, 'US')).toBe('Off');
  });
});

describe('what the site is asked for', () => {
  it('defaults by how the site gets its numbers', () => {
    expect(e911DefaultRequested('CallingPlan')).toMatchObject({ places: 'required', internal_subnets: 'optional', trusted_ips: 'optional', switches: 'not_asked' });
    expect(e911DefaultRequested('DirectRouting')).toMatchObject({ places: 'required', internal_subnets: 'required', trusted_ips: 'required', switches: 'optional', network_site: 'not_asked' });
    expect(e911DefaultRequested('Mixed').internal_subnets).toBe('required');
    expect(e911DefaultRequested(null).internal_subnets).toBe('optional');
  });

  it('stores only what differs from the defaults, so the rest follows them', () => {
    const chosen = { ...e911DefaultRequested('CallingPlan'), network_site: 'optional' as const };
    const stored = e911RequestedOverrides(chosen, 'CallingPlan');
    expect(stored).toEqual({ network_site: 'optional' });
    // the licensing model moves to Direct Routing later: the untouched items follow the new defaults
    expect(e911EffectiveRequested(stored, 'DirectRouting')).toMatchObject({ network_site: 'optional', internal_subnets: 'required' });
  });

  it('ignores anything it does not recognise in what is stored', () => {
    expect(e911EffectiveRequested({ places: 'sometimes' }, null)).toEqual(e911DefaultRequested(null));
    expect(e911EffectiveRequested(null, null)).toEqual(e911DefaultRequested(null));
  });

  it('accepts the switch and the asked-for selects on the site form', () => {
    expect(discoverySiteSchema.partial().safeParse({ e911: 'on', e911_ask_places: 'optional', e911_ask_switches: '' }).success).toBe(true);
    expect(discoverySiteSchema.partial().safeParse({ e911: 'maybe' }).success).toBe(false);
    expect(discoverySiteSchema.partial().safeParse({ e911_ask_places: 'always' }).success).toBe(false);
  });
});

describe('the confirmed address', () => {
  it('joins the main and additional addresses, labelled', () => {
    expect(e911AddressText(' 1 Main St\nSpringfield ', [{ label: 'Warehouse', address: '2 Side St' }, { label: null, address: ' ' }])).toBe(
      '1 Main St\nSpringfield\nWarehouse: 2 Side St',
    );
    expect(e911AddressText(null)).toBe('');
  });

  it('treats spacing and case as the same address, anything else as different', () => {
    expect(sameE911Address('1 Main St\nSpringfield', '1  main st springfield')).toBe(true);
    expect(sameE911Address('1 Main St', '11 Main St')).toBe(false);
  });
});

describe('notification requirements', () => {
  it('needs someone to notify unless nobody is', () => {
    expect(e911NotificationSchema.safeParse({ mode: 'notification_only', notify: [] }).success).toBe(false);
    expect(e911NotificationSchema.safeParse({ mode: 'none' }).success).toBe(true);
    expect(e911NotificationSchema.safeParse({ mode: 'conference_muted', notify: [], dialOutNumber: '+15550100' }).success).toBe(true);
    expect(e911NotificationSchema.safeParse({ mode: 'conference_unmuted', notify: ['security@contoso.test'] }).success).toBe(true);
  });

  it('allows at most 10 entries, no repeats, and only addresses', () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `p${i}@contoso.test`);
    expect(e911NotificationSchema.safeParse({ mode: 'notification_only', notify: eleven }).success).toBe(false);
    expect(e911NotificationSchema.safeParse({ mode: 'notification_only', notify: ['a@contoso.test', 'A@contoso.test'] }).success).toBe(false);
    expect(e911NotificationSchema.safeParse({ mode: 'notification_only', notify: ['not an address'] }).success).toBe(false);
    expect(e911NotificationSchema.safeParse({ mode: 'notification_only', notify: ['a@contoso.test'], dialOutNumber: '555-0100' }).success).toBe(false);
  });
});

describe('C1: where things are and what is still needed', () => {
  it('turns the place picker value into columns and back', async () => {
    const { e911PlaceRef, e911PlaceColumns, e911PlaceRefSchema } = await import('./e911');
    const id = '0b7d1f3e-2c4a-4e5f-9a1b-2c3d4e5f6a7b';
    expect(e911PlaceColumns('main')).toEqual({ address_id: null, place_id: null });
    expect(e911PlaceColumns(null)).toEqual({ address_id: null, place_id: null });
    expect(e911PlaceColumns(`address:${id}`)).toEqual({ address_id: id, place_id: null });
    expect(e911PlaceColumns(id)).toEqual({ address_id: null, place_id: id });
    expect(e911PlaceRef({ address_id: id, place_id: null })).toBe(`address:${id}`);
    expect(e911PlaceRef({})).toBe('main');
    expect(e911PlaceRefSchema.safeParse('').success).toBe(true);
    expect(e911PlaceRefSchema.safeParse('address:nope').success).toBe(false);
  });

  it('lists the address, its confirmation and empty required items, only while E911 is on', async () => {
    const { e911Missing, e911DefaultRequested, E911_ITEMS } = await import('./e911');
    const none = Object.fromEntries(E911_ITEMS.map((i) => [i, 0])) as never;
    const requested = e911DefaultRequested('DirectRouting');
    expect(e911Missing({ on: true, addressText: '', confirmed: false, requested }, none)).toEqual([
      'the civic address',
      'places',
      'internal subnets',
      'trusted IP addresses',
    ]);
    expect(e911Missing({ on: true, addressText: '1 Main St', confirmed: true, requested }, { ...(none as object), places: 2, internal_subnets: 1, trusted_ips: 1 } as never)).toEqual([]);
    expect(e911Missing({ on: false, addressText: '', confirmed: false, requested }, none)).toEqual([]);
  });
});
