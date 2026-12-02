import { z } from 'zod';
import { countryToIso } from './country';
import type { ValidationIssue } from './validation-issues';

/*
 * E911 chunk C1b (docs/E911-LOCATIONS.md, sections 3a and 4): Design & Build turns what Site Data collected into what Teams
 * needs. Addresses are split into the fields New-CsOnlineLisCivicAddress takes, matched to the civic addresses and places
 * Discovery read from Teams, and every raw value that won't deploy is flagged. Site Data keeps what the customer typed.
 */

/* --------------------------- structured addresses --------------------------- */

/** The fields of a Teams civic address, in the order Teams admin center shows them. */
export const E911_ADDRESS_FIELDS = [
  'company_name',
  'house_number',
  'house_number_suffix',
  'pre_directional',
  'street_name',
  'street_suffix',
  'post_directional',
  'city',
  'state_or_province',
  'postal_code',
  'country_or_region',
] as const;
export type E911AddressField = (typeof E911_ADDRESS_FIELDS)[number];
export type E911AddressFields = Record<E911AddressField, string>;

export const E911_ADDRESS_FIELD_LABEL: Record<E911AddressField, string> = {
  company_name: 'Company name',
  house_number: 'House number',
  house_number_suffix: 'House number suffix',
  pre_directional: 'Direction before the street',
  street_name: 'Street name',
  street_suffix: 'Street suffix',
  post_directional: 'Direction after the street',
  city: 'City',
  state_or_province: 'State or province',
  postal_code: 'Postal code',
  country_or_region: 'Country (2 letters)',
};

/** The cmdlet parameter each field is written to (C3). */
export const E911_ADDRESS_FIELD_PARAM: Record<E911AddressField, string> = {
  company_name: 'CompanyName',
  house_number: 'HouseNumber',
  house_number_suffix: 'HouseNumberSuffix',
  pre_directional: 'PreDirectional',
  street_name: 'StreetName',
  street_suffix: 'StreetSuffix',
  post_directional: 'PostDirectional',
  city: 'City',
  state_or_province: 'StateOrProvince',
  postal_code: 'PostalCode',
  country_or_region: 'CountryOrRegion',
};

export function emptyE911Address(): E911AddressFields {
  return Object.fromEntries(E911_ADDRESS_FIELDS.map((f) => [f, ''])) as E911AddressFields;
}

/** What an engineer may save on an address: any of the fields, and which civic address in Teams it is. */
export const e911BuildAddressPatchSchema = z
  .object({
    ...(Object.fromEntries(E911_ADDRESS_FIELDS.map((f) => [f, z.string().trim().max(f === 'company_name' ? 200 : 120).optional()])) as Record<
      E911AddressField,
      z.ZodOptional<z.ZodString>
    >),
    /** 'auto' = Voxshift matches it; 'new' = create a new one even though some match; otherwise the CivicAddressId picked */
    live_link: z.union([z.literal('auto'), z.literal('new'), z.string().trim().min(1).max(100)]).optional(),
  })
  .strict();
export type E911BuildAddressPatch = z.infer<typeof e911BuildAddressPatchSchema>;

const DIRECTIONS: Record<string, string> = {
  n: 'N', north: 'N', s: 'S', south: 'S', e: 'E', east: 'E', w: 'W', west: 'W',
  ne: 'NE', northeast: 'NE', nw: 'NW', northwest: 'NW', se: 'SE', southeast: 'SE', sw: 'SW', southwest: 'SW',
};

/** Common street suffixes and their usual abbreviation (USPS style, which Teams admin center also uses). */
const SUFFIXES: Record<string, string> = {
  street: 'St', st: 'St', avenue: 'Ave', ave: 'Ave', av: 'Ave', road: 'Rd', rd: 'Rd', boulevard: 'Blvd', blvd: 'Blvd',
  drive: 'Dr', dr: 'Dr', lane: 'Ln', ln: 'Ln', way: 'Way', court: 'Ct', ct: 'Ct', place: 'Pl', pl: 'Pl',
  parkway: 'Pkwy', pkwy: 'Pkwy', highway: 'Hwy', hwy: 'Hwy', terrace: 'Ter', ter: 'Ter', circle: 'Cir', cir: 'Cir',
  square: 'Sq', sq: 'Sq', trail: 'Trl', trl: 'Trl', plaza: 'Plz', plz: 'Plz', expressway: 'Expy', expy: 'Expy',
  freeway: 'Fwy', fwy: 'Fwy', crescent: 'Cres', cres: 'Cres', close: 'Close', grove: 'Grove', gardens: 'Gdns',
  gdns: 'Gdns', mews: 'Mews', row: 'Row', walk: 'Walk', hill: 'Hill', green: 'Green', park: 'Park',
};

/** Parts of an address that are inside the building, which a civic address has no field for (Teams puts them in places). */
const UNIT_PART = /^(suite|ste|unit|floor|fl|room|rm|building|bldg|apt|apartment|#)\b/i;

const US_STATE_ZIP = /^([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/;
const CA_PROV_POSTAL = /^([A-Za-z]{2})\s+([A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d)$/;
const US_ZIP = /^\d{5}(?:-\d{4})?$/;
const CA_POSTAL = /^[A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d$/;
const UK_POSTCODE = /([A-Za-z]{1,2}\d[A-Za-z\d]? ?\d[A-Za-z]{2})$/;
/** A postal code of 4 to 6 digits, as a word of its own ("75008 Paris", "Madrid 28001"). */
const DIGIT_POSTAL = /^\d{4,6}$/;

/** A part of an address as words, without empty ones. Matching on words, not on patterns over the whole text, keeps it fast. */
const wordsOf = (part: string) => part.split(' ').filter(Boolean);

/** The street line: house number (and suffix), the directions, the street name and its suffix. */
function splitStreet(line: string, out: E911AddressFields) {
  const words = wordsOf(line.replace(/,$/, ''));
  // "1600A Main St", "12-14 High St", "221B Baker Street"; or "Hauptstrasse 5"
  const lead = words.length > 1 ? words[0]!.match(/^(\d+(?:-\d+)?)([A-Za-z])?$/) : null;
  const trail = !lead && words.length > 1 ? words[words.length - 1]!.match(/^(\d+)([A-Za-z])?$/) : null;
  if (lead) {
    out.house_number = lead[1]!;
    out.house_number_suffix = (lead[2] ?? '').toUpperCase();
    words.shift();
  } else if (trail) {
    out.house_number = trail[1]!;
    out.house_number_suffix = (trail[2] ?? '').toUpperCase();
    words.pop();
  }
  const plain = (w: string) => w.toLowerCase().replace(/\.$/, '');
  if (words.length > 1 && DIRECTIONS[plain(words[0]!)]) out.pre_directional = DIRECTIONS[plain(words.shift()!)]!;
  if (words.length > 1 && DIRECTIONS[plain(words[words.length - 1]!)]) out.post_directional = DIRECTIONS[plain(words.pop()!)]!;
  if (words.length > 1 && SUFFIXES[plain(words[words.length - 1]!)]) out.street_suffix = SUFFIXES[plain(words.pop()!)]!;
  out.street_name = words.join(' ');
}

/**
 * Split an address typed as one block of text into the fields Teams needs. A best effort for the common forms
 * ("1 Main St, Springfield, IL 62701", "10 High Street, London SW1A 1AA", "Hauptstrasse 5, 10115 Berlin"); anything it
 * can't place is left empty for the engineer to fill. Unit, suite and floor parts are left out: in Teams they're places.
 */
export function splitE911Address(text: string, siteCountry: string | null | undefined, companyName = ''): E911AddressFields {
  const out = emptyE911Address();
  out.company_name = companyName.trim();
  out.country_or_region = countryToIso(siteCountry) ?? '';
  // One space between words, and no more text than an address needs: the rest of the parsing then works word by word.
  let parts = text
    .slice(0, 500)
    .split(/[\n,;]/)
    .map((p) => p.replace(/\s+/g, ' ').trim().replace(/\.$/, ''))
    .filter(Boolean);
  // A country at the end ("..., USA", "..., United Kingdom").
  if (parts.length > 1) {
    const iso = countryToIso(parts[parts.length - 1]);
    if (iso) {
      out.country_or_region = iso;
      parts = parts.slice(0, -1);
    }
  }
  parts = parts.filter((p) => !UNIT_PART.test(p));
  if (!parts.length) return out;

  const takeLast = () => parts.pop()!;
  const last = () => parts[parts.length - 1] ?? '';
  const country = out.country_or_region;

  if (country === 'US' || country === 'CA' || (!country && (US_STATE_ZIP.test(last()) || CA_PROV_POSTAL.test(last())))) {
    const m = last().match(US_STATE_ZIP) ?? last().match(CA_PROV_POSTAL);
    if (m) {
      takeLast();
      out.state_or_province = m[1]!.toUpperCase();
      out.postal_code = m[2]!.toUpperCase();
      if (!country) out.country_or_region = US_ZIP.test(m[2]!) ? 'US' : 'CA';
    } else if (US_ZIP.test(last()) || CA_POSTAL.test(last())) {
      out.postal_code = takeLast().toUpperCase();
      if (/^[A-Za-z]{2}$/.test(last())) out.state_or_province = takeLast().toUpperCase();
    } else if (/^[A-Za-z]{2}$/.test(last())) {
      out.state_or_province = takeLast().toUpperCase();
    }
    // "Springfield IL 62701" written without commas
    if (!out.postal_code && parts.length) {
      const w = wordsOf(last());
      if (w.length >= 3 && US_ZIP.test(w[w.length - 1]!) && /^[A-Za-z]{2}$/.test(w[w.length - 2]!)) {
        takeLast();
        out.postal_code = w[w.length - 1]!;
        out.state_or_province = w[w.length - 2]!.toUpperCase();
        parts.push(w.slice(0, -2).join(' '));
      }
    }
    if (parts.length > 1) out.city = takeLast();
  } else {
    const uk = last().match(UK_POSTCODE);
    if ((country === 'GB' || country === 'IE' || !country) && uk) {
      const code = uk[1]!.toUpperCase().replace(/\s+/g, '');
      out.postal_code = `${code.slice(0, -3)} ${code.slice(-3)}`;
      if (!country) out.country_or_region = 'GB';
      const before = last().slice(0, last().length - uk[1]!.length).trim();
      takeLast();
      if (before) parts.push(before);
    } else {
      const w = wordsOf(last());
      if (w.length > 1 && DIGIT_POSTAL.test(w[0]!)) {
        takeLast();
        out.postal_code = w[0]!;
        parts.push(w.slice(1).join(' '));
      } else if (w.length > 1 && parts.length > 1 && DIGIT_POSTAL.test(w[w.length - 1]!)) {
        takeLast();
        out.postal_code = w[w.length - 1]!;
        parts.push(w.slice(0, -1).join(' '));
      }
    }
    if (parts.length > 1) out.city = takeLast();
    // A county or region between the street and the city is left out (Teams' state field is for the US-style ones).
    while (parts.length > 1) parts.pop();
  }
  // Anything left between the street and the city (a second street line, a district) is dropped: the street is the first part.
  splitStreet(parts[0] ?? '', out);
  return out;
}

/** Countries whose Calling Plan addresses need a state or province (Microsoft Learn, "Emergency calling considerations"). */
export const E911_STATE_COUNTRIES = ['US', 'CA', 'IL', 'IT'] as const;

/** What a civic address is missing before Teams will take it: the fields every Calling Plan address needs, and the map pin. */
export function e911AddressMissing(a: E911AddressFields, latitude: number | null | undefined, longitude: number | null | undefined): string[] {
  const missing: string[] = [];
  const need: E911AddressField[] = ['company_name', 'house_number', 'street_name', 'city', 'postal_code', 'country_or_region'];
  for (const f of need) if (!a[f].trim()) missing.push(E911_ADDRESS_FIELD_LABEL[f].toLowerCase());
  if (a.country_or_region && !/^[A-Z]{2}$/.test(a.country_or_region)) missing.push('a two-letter country code');
  if ((E911_STATE_COUNTRIES as readonly string[]).includes(a.country_or_region) && !a.state_or_province.trim()) missing.push('state or province');
  // Latitude and longitude are required except in Australia and Japan.
  if ((latitude == null || longitude == null) && !['AU', 'JP'].includes(a.country_or_region)) missing.push('the map pin (latitude and longitude)');
  return missing;
}

/** The address as one line, for lists and What-If. */
export function e911AddressLine(a: Partial<E911AddressFields>): string {
  const street = [a.house_number ? `${a.house_number}${a.house_number_suffix ?? ''}` : '', a.pre_directional, a.street_name, a.street_suffix, a.post_directional]
    .filter((x) => x && x.trim())
    .join(' ');
  return [street, a.city, [a.state_or_province, a.postal_code].filter((x) => x && x.trim()).join(' '), a.country_or_region].filter((x) => x && x.trim()).join(', ');
}

/* -------------------------------- matching -------------------------------- */

/** A civic address as Discovery read it (Get-CsOnlineLisCivicAddress). */
export interface LiveCivicAddress {
  id: string;
  fields: E911AddressFields;
  description: string;
  validationStatus: string;
  latitude: string;
  longitude: string;
  defaultLocationId: string;
}

/** A place as Discovery read it (Get-CsOnlineLisLocation). An address's default location has no name. */
export interface LiveLisLocation {
  id: string;
  civicAddressId: string;
  name: string;
}

const str = (v: unknown) => (v == null ? '' : String(v).trim());

export function liveCivicAddressFrom(data: Record<string, unknown>): LiveCivicAddress {
  return {
    id: str(data.CivicAddressId),
    fields: {
      company_name: str(data.CompanyName),
      house_number: str(data.HouseNumber),
      house_number_suffix: str(data.HouseNumberSuffix),
      pre_directional: str(data.PreDirectional),
      street_name: str(data.StreetName),
      street_suffix: str(data.StreetSuffix),
      post_directional: str(data.PostDirectional),
      city: str(data.City),
      state_or_province: str(data.StateOrProvince),
      postal_code: str(data.PostalCode),
      country_or_region: str(data.CountryOrRegion).toUpperCase(),
    },
    description: str(data.Description),
    validationStatus: str(data.ValidationStatus) || 'Unknown',
    latitude: str(data.Latitude),
    longitude: str(data.Longitude),
    defaultLocationId: str(data.DefaultLocationId),
  };
}

export function liveLisLocationFrom(data: Record<string, unknown>): LiveLisLocation {
  return { id: str(data.LocationId), civicAddressId: str(data.CivicAddressId), name: str(data.Location) };
}

/** The street as comparable words: lower case, no punctuation, directions and suffixes in one spelling. */
function streetKey(a: E911AddressFields): string {
  return [a.pre_directional, a.street_name, a.street_suffix, a.post_directional]
    .join(' ')
    .toLowerCase()
    .replace(/[.,'’#-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (DIRECTIONS[w] ?? SUFFIXES[w] ?? w).toLowerCase())
    .join(' ');
}

const postalKey = (a: E911AddressFields) => {
  const p = a.postal_code.toUpperCase().replace(/[\s-]/g, '');
  return a.country_or_region === 'US' ? p.slice(0, 5) : p;
};

/** Section 4.1: the same country, postal code, house number and street, ignoring case, spacing, punctuation and abbreviations. */
export function sameCivicAddress(a: E911AddressFields, b: E911AddressFields): boolean {
  return (
    !!a.country_or_region &&
    a.country_or_region.toUpperCase() === b.country_or_region.toUpperCase() &&
    postalKey(a) === postalKey(b) &&
    `${a.house_number}${a.house_number_suffix}`.toLowerCase().replace(/[\s-]/g, '') === `${b.house_number}${b.house_number_suffix}`.toLowerCase().replace(/[\s-]/g, '') &&
    streetKey(a) !== '' &&
    streetKey(a) === streetKey(b)
  );
}

const STREET_FIELDS: readonly E911AddressField[] = ['pre_directional', 'street_name', 'street_suffix', 'post_directional'];

/**
 * The fields that differ between Design & Build's address and the one in Teams. The company name and case are ignored; the
 * street is compared as a whole (so "N. Main St" and "N" + "Main" + "St" are the same) and reported as the street name, and
 * the postal code as matching does (a US ZIP+4 is the same ZIP).
 */
export function civicAddressDifferences(a: E911AddressFields, live: E911AddressFields): E911AddressField[] {
  const norm = (v: string) => v.toLowerCase().replace(/[\s.,]/g, '');
  return E911_ADDRESS_FIELDS.filter((f) => {
    if (f === 'company_name' || (STREET_FIELDS.includes(f) && f !== 'street_name')) return false;
    if (f === 'street_name') return streetKey(a) !== streetKey(live);
    if (f === 'postal_code') return postalKey(a) !== postalKey(live);
    return norm(a[f]) !== norm(live[f]);
  });
}

/** Section 4.2: a place matches a live location of the linked address by name, ignoring case and spaces. */
export function samePlaceName(a: string, b: string): boolean {
  const n = (s: string) => s.toLowerCase().replace(/\s+/g, '');
  return n(a) !== '' && n(a) === n(b);
}

/** Where an address stands against Teams. */
/** 'created' (E911 C3): a deployment made it in Teams and Discovery hasn't read it since. */
export type E911AddressMatchState = 'not_split' | 'in_teams' | 'choose' | 'will_be_created' | 'created';

export const E911_MATCH_LABEL: Record<E911AddressMatchState, string> = {
  not_split: 'Not split yet',
  in_teams: 'In Teams',
  choose: 'Choose which one',
  will_be_created: 'Will be created',
  created: 'Created, waiting for validation',
};

/* ------------------------------ raw values ------------------------------ */

const MAC = /^([0-9A-F]{2}-){5}[0-9A-F]{2}$/;
/** A BSSID may end in a * for the last one or two characters (every radio on one access point). */
const BSSID = /^([0-9A-F]{2}-){5}([0-9A-F]{2}|[0-9A-F]\*|\*)$/;

/** A MAC address in the form Teams uses: upper case, pairs separated by hyphens. Colons, dots and no separators are accepted. */
export function normalizeMac(raw: string): string {
  const v = raw.trim().toUpperCase();
  if (/^[0-9A-F]{12}$/.test(v)) return v.match(/../g)!.join('-');
  if (/^[0-9A-F]{4}\.[0-9A-F]{4}\.[0-9A-F]{4}$/.test(v)) return v.replace(/\./g, '').match(/../g)!.join('-');
  return v.replace(/:/g, '-');
}

function ipv4Parts(ip: string): number[] | null {
  const m = ip.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p >= 0 && p <= 255) ? parts : null;
}
const isIpv6 = (ip: string) => /^[0-9a-f:]+$/i.test(ip.trim()) && ip.includes(':') && ip.split('::').length <= 2;

/** RFC 1918, link-local, loopback and carrier-grade NAT ranges: addresses the internet never sees. */
function isPrivateV4(p: number[]): boolean {
  const [a, b] = p as [number, number];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** The network ID of an IPv4 address and mask: Teams stores subnets by it (10.10.10.150/25 is 10.10.10.128). */
export function ipv4NetworkId(ip: string, mask: number): string | null {
  const p = ipv4Parts(ip);
  if (!p || mask < 0 || mask > 32) return null;
  const n = ((p[0]! << 24) >>> 0) + (p[1]! << 16) + (p[2]! << 8) + p[3]!;
  const m = mask === 0 ? 0 : (0xffffffff << (32 - mask)) >>> 0;
  const id = (n & m) >>> 0;
  return [id >>> 24, (id >>> 16) & 255, (id >>> 8) & 255, id & 255].join('.');
}

/** One raw value that won't deploy as typed, or looks wrong. Site Data keeps what the customer typed. */
export interface E911ValueProblem {
  severity: 'blocking' | 'warning';
  label: string;
  detail: string;
}

/** A Wi-Fi access point's BSSID. */
export function bssidProblems(raw: string): E911ValueProblem[] {
  if (BSSID.test(normalizeMac(raw))) return [];
  return [{ severity: 'blocking', label: 'BSSID not valid', detail: `"${raw}" isn't a BSSID. It's six pairs of hex digits, such as 00-1A-2B-3C-4D-5E, and may end in * to cover every radio on one access point.` }];
}

/** A switch's chassis ID (its MAC address). */
export function chassisIdProblems(raw: string): E911ValueProblem[] {
  if (MAC.test(normalizeMac(raw))) return [];
  return [{ severity: 'blocking', label: 'Chassis ID not valid', detail: `"${raw}" isn't a MAC address. It's six pairs of hex digits, such as 00-1A-2B-3C-4D-5E.` }];
}

/** An internal subnet: a network the Teams client is on, by its network ID and mask. */
export function internalSubnetProblems(subnet: string, mask: number | null | undefined): E911ValueProblem[] {
  const v4 = ipv4Parts(subnet);
  if (!v4 && !isIpv6(subnet)) return [{ severity: 'blocking', label: 'Subnet not valid', detail: `"${subnet}" isn't an IP address.` }];
  if (mask == null) return [{ severity: 'blocking', label: 'No mask', detail: `The subnet ${subnet} has no mask, so Teams can't tell how big the network is.` }];
  if (v4) {
    if (mask < 0 || mask > 32) return [{ severity: 'blocking', label: 'Mask not valid', detail: `/${mask} isn't a mask for an IPv4 subnet (0 to 32).` }];
    const out: E911ValueProblem[] = [];
    const id = ipv4NetworkId(subnet, mask)!;
    if (id !== subnet.trim())
      out.push({ severity: 'warning', label: 'Not the network ID', detail: `Teams stores a subnet by its network ID: ${subnet}/${mask} will be set as ${id}/${mask}. Check that's the network meant.` });
    if (!isPrivateV4(v4))
      out.push({ severity: 'warning', label: 'Public address in internal subnets', detail: `${subnet} is a public address. Internal subnets are the networks inside the building; the address the internet sees belongs in Trusted IP addresses.` });
    return out;
  }
  if (mask < 0 || mask > 128) return [{ severity: 'blocking', label: 'Mask not valid', detail: `/${mask} isn't a mask for an IPv6 subnet (0 to 128).` }];
  return [];
}

/** A trusted IP address: the site's address as the internet sees it. */
export function trustedIpProblems(ip: string, mask: number | null | undefined): E911ValueProblem[] {
  const v4 = ipv4Parts(ip);
  if (!v4 && !isIpv6(ip)) return [{ severity: 'blocking', label: 'IP address not valid', detail: `"${ip}" isn't an IP address.` }];
  if (mask != null && (mask < 0 || mask > (v4 ? 32 : 128))) return [{ severity: 'blocking', label: 'Mask not valid', detail: `/${mask} isn't a mask for this address.` }];
  if (v4 && isPrivateV4(v4))
    return [{ severity: 'warning', label: 'Private address', detail: `${ip} is a private address, which the internet never sees. A trusted IP address is the site's external address, such as the firewall's public one.` }];
  return [];
}

/** A network site's subnets, one per line or separated by commas, each as address/mask. */
export function networkSiteSubnetProblems(subnets: string | null | undefined): E911ValueProblem[] {
  const bad = (subnets ?? '')
    .split(/[\n,;]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .filter((x) => {
      const [ip, m] = x.split('/');
      const n = Number(m);
      return !(ipv4Parts(ip ?? '') || isIpv6(ip ?? '')) || m == null || !Number.isInteger(n) || n < 0 || n > (ipv4Parts(ip ?? '') ? 32 : 128);
    });
  if (!bad.length) return [];
  return [{ severity: 'warning', label: 'Subnet not valid', detail: `Not a subnet written as address/mask: ${bad.join(', ')}.` }];
}

/** An E911 problem as a line on the Validation issues tab. */
export function e911Issue(p: E911ValueProblem): ValidationIssue {
  return { code: 'e911_value', severity: p.severity, label: p.label, detail: p.detail };
}

/* ----------------------- Design & Build's E911 view ----------------------- */

/** One of a site's addresses as Design & Build > Emergency locations shows it. */
export interface E911BuildAddress {
  /** 'main', or the discovery_site_addresses id */
  ref: string;
  /** "Main address", or the additional address's label */
  label: string;
  /** the address as Site Data has it now */
  siteDataText: string;
  /** true once the engineer has split (or saved) it in Design & Build */
  split: boolean;
  /** the saved fields, or what "Split this address" would give when it hasn't been split yet */
  fields: E911AddressFields;
  /** the Site Data address changed after it was split */
  changedInSiteData: boolean;
  latitude: number | null;
  longitude: number | null;
  /** what Teams would still need (e911AddressMissing) */
  missing: string[];
  liveLink: string;
  match: {
    state: E911AddressMatchState;
    live: { id: string; line: string; validationStatus: string; differences: E911AddressField[] } | null;
    candidates: { id: string; line: string; validationStatus: string }[];
  };
  places: { id: string; name: string; state: 'in_teams' | 'will_be_created'; liveLocationId: string | null }[];
}

export interface E911BuildView {
  on: boolean;
  /** "On", "Automatic (on, US site)", ... */
  label: string;
  requested: Record<string, string> | null;
  missing: string[];
  addresses: E911BuildAddress[];
  /** each list Site Data collected: how many rows, and how many have a problem */
  items: { item: string; label: string; asked: string; count: number; problems: number }[];
}
