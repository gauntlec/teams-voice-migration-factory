import { normalizeVoicemailLanguage } from '@tvmf/shared';

/**
 * Import from Excel on Site Data's Users and Common area phones tabs: what each kind of row looks like in a spreadsheet, the
 * template we hand out, and how a sheet is checked in the browser before anything is sent. ImportUsersDialog shows it; the API
 * only ever sees checked JSON rows (`POST .../users/import`, `.../caps/import`).
 */

export type ImportKind = 'users' | 'caps';

export type ImportRow = Record<string, string>;

export type ParsedImportRow = {
  /** the row number in the sheet (the header is row 1) */
  n: number;
  row: ImportRow;
  /** skip: already in Site Data (or repeated in the file), so the import leaves it alone */
  status: 'ok' | 'warn' | 'error' | 'skip';
  notes: string[];
  /** number-warning flavour, for a distinct badge - both still pass */
  numberFlag?: 'unknown' | 'other-site';
};

/** What the import preview reads fresh from the API when a file is loaded (`GET .../{users|caps}/import-context`). */
export interface ImportContext {
  /** UPNs already in Site Data as this kind of row (lower case) */
  upns: string[];
  /** common area phones only: UPNs that are Site Data users (a UPN can't be both) */
  userUpns?: string[];
  /** common area phones only: names of the phones already on this site (lower case) */
  names?: string[];
  /** every number still free on this site */
  freeNumbers: string[];
}

export interface ImportSetup {
  title: string;
  /** shown next to Download template */
  hint: string;
  /** canonical field -> accepted header names (lower case, trimmed) */
  aliases: Record<string, string[]>;
  /** the field a sheet must have a column for, and how that column is named in the error */
  requiredColumn: { field: string; label: string };
  /** which field holds the phone number */
  numberField: string;
  templateColumns: string[];
  templateExample: string[];
  /** the "How to fill this in" sheet: [column, required, notes] */
  templateNotes: string[][];
  sheetName: string;
  fileName: string;
  /** columns of the preview table */
  preview: { label: string; field: string }[];
  /** how a row is named in an error message */
  labelOf: (row: ImportRow) => string;
  /** why a row was skipped, for the result line */
  skippedBecause: string;
}

const UPN_ALIASES = ['upn', 'user principal name', 'userprincipalname', 'email', 'username', 'sign-in name'];
const NUMBER_ALIASES = ['phone number', 'phone', 'number', 'telephone', 'telephone number', 'did', 'line uri', 'lineuri', 'msisdn'];
const POLICY_ALIASES = ['calling policy', 'policy', 'calling policy name'];
const CALLER_ID_ALIASES = ['caller id', 'callerid', 'clid', 'calling line id'];
const PORT_ALIASES = ['access port id', 'access port', 'port', 'ata port'];
const COMMENT_ALIASES = ['comments', 'notes', 'comment', 'note'];

export const IMPORT_SETUP: Record<ImportKind, ImportSetup> = {
  users: {
    title: 'Import users from a spreadsheet',
    hint: '.xlsx or .csv · first row is the header · UPN and Phone number required.',
    aliases: {
      upn: UPN_ALIASES,
      requested_number: NUMBER_ALIASES,
      display_name: ['display name', 'name', 'full name', 'displayname'],
      calling_policy: POLICY_ALIASES,
      caller_id: CALLER_ID_ALIASES,
      voicemail_enabled: ['voicemail enabled', 'voicemail', 'vm', 'voicemail?'],
      voicemail_language: ['voicemail language', 'vm language', 'voicemail lang'],
      requires_handset: ['requires handset', 'handset', 'physical handset', 'requires a physical handset'],
      handset_model: ['handset model', 'model', 'device model'],
      access_port_id: PORT_ALIASES,
      comments: COMMENT_ALIASES,
    },
    requiredColumn: { field: 'upn', label: 'UPN' },
    numberField: 'requested_number',
    templateColumns: [
      'UPN',
      'Phone number',
      'Calling policy',
      'Caller ID',
      'Voicemail enabled',
      'Voicemail language',
      'Requires handset',
      'Handset model',
      'Access port ID',
      'Comments',
    ],
    templateExample: [
      'jane.doe@customer.com',
      '+441234567890',
      'UK-Standard',
      'user',
      'yes',
      'English (United Kingdom)',
      'no',
      '',
      '',
      'Ported from legacy PBX',
    ],
    templateNotes: [
      ['Column', 'Required', 'Notes'],
      ['UPN', 'Yes', 'The user’s Microsoft 365 sign-in address.'],
      ['Phone number', 'Yes', 'The number the customer wants. E.164 (+441234567890) is best. When it is free in this site’s number ranges the user is given it as their phone number. When it isn’t, it is kept as the number they asked for, flagged on the Users list, and given to them if a range holding it is added later.'],
      ['Calling policy', 'No', 'Name of an existing calling policy for this customer. Unknown names are ignored.'],
      ['Caller ID', 'No', 'user | anonymous | main number'],
      ['Voicemail enabled', 'No', 'yes / no (defaults to yes)'],
      ['Voicemail language', 'No', 'A Teams culture code (en-US, en-GB, fr-FR…) or a plain name like "English (United Kingdom)". Unknown values are dropped.'],
      ['Requires handset', 'No', 'yes / no'],
      ['Handset model', 'No', ''],
      ['Access port ID', 'No', ''],
      ['Comments', 'No', ''],
    ],
    sheetName: 'Users',
    fileName: 'voxshift-users-template.xlsx',
    preview: [
      { label: 'UPN', field: 'upn' },
      { label: 'Number', field: 'requested_number' },
    ],
    labelOf: (row) => row.upn ?? '',
    skippedBecause: 'UPN already present',
  },
  caps: {
    title: 'Import common area phones from a spreadsheet',
    hint: '.xlsx or .csv · first row is the header · Display name required.',
    aliases: {
      display_name: ['display name', 'name', 'displayname', 'phone name'],
      upn: UPN_ALIASES,
      phone_number: NUMBER_ALIASES,
      device_model: ['device model', 'device', 'model', 'phone model', 'handset model'],
      calling_policy: POLICY_ALIASES,
      caller_id: CALLER_ID_ALIASES,
      access_port_id: PORT_ALIASES,
      comments: COMMENT_ALIASES,
    },
    requiredColumn: { field: 'display_name', label: 'Display name' },
    numberField: 'phone_number',
    templateColumns: ['Display name', 'UPN', 'Phone number', 'Device model', 'Calling policy', 'Caller ID', 'Access port ID', 'Comments'],
    templateExample: ['Reception lobby', 'lobby.phone@contoso.test', '+442079460123', 'Yealink MP54', 'UK-Standard', 'main number', '', 'By the front desk'],
    templateNotes: [
      ['Column', 'Required', 'Notes'],
      ['Display name', 'Yes', 'The name the phone shows, like "Reception lobby". A phone with no UPN is skipped when one with the same name is already on this site.'],
      ['UPN', 'No', 'The phone’s Microsoft 365 sign-in address, if it has one yet. A phone whose UPN is already in Site Data is skipped.'],
      ['Phone number', 'No', 'E.164 (+441234567890) is best. The phone is given it only when it is free in this site’s number ranges; otherwise it is imported without a number.'],
      ['Device model', 'No', ''],
      ['Calling policy', 'No', 'Name of an existing calling policy for this customer. Unknown names are ignored.'],
      ['Caller ID', 'No', 'user | anonymous | main number'],
      ['Access port ID', 'No', ''],
      ['Comments', 'No', ''],
    ],
    sheetName: 'Common area phones',
    fileName: 'voxshift-common-area-phones-template.xlsx',
    preview: [
      { label: 'Display name', field: 'display_name' },
      { label: 'UPN', field: 'upn' },
      { label: 'Number', field: 'phone_number' },
    ],
    labelOf: (row) => row.display_name ?? row.upn ?? '',
    skippedBecause: 'already in Site Data',
  },
};

export const numKey = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-10);
const isEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

/**
 * Check every data row of a sheet (`grid[0]` is the header row). Throws when the sheet can't be used at all (empty, no
 * required column, no data rows).
 */
export function parseImportGrid(
  kind: ImportKind,
  grid: unknown[][],
  look: {
    ctx: ImportContext;
    /** this site's code, and every number in the customer with its site, to tell another site's number from an unknown one */
    siteCode: string;
    siteNumbers: { e164: string; sitecode: string }[];
    policyNames: string[];
  },
): ParsedImportRow[] {
  const setup = IMPORT_SETUP[kind];
  if (!grid.length) throw new Error('The sheet is empty.');
  const freeNumKeys = new Set(look.ctx.freeNumbers.map(numKey));
  const otherSiteByNumKey = new Map<string, string>();
  for (const n of look.siteNumbers) if (n.sitecode !== look.siteCode) otherSiteByNumKey.set(numKey(n.e164), n.sitecode);
  const policySet = new Set(look.policyNames.map((p) => p.trim().toLowerCase()));
  const existingUpns = new Set(look.ctx.upns);
  const userUpns = new Set(look.ctx.userUpns ?? []);
  const existingNames = new Set(look.ctx.names ?? []);
  const firstRowOfUpn = new Map<string, number>();
  const firstRowOfName = new Map<string, number>();

  const headerRow = (grid[0] ?? []).map((h) => String(h ?? '').trim().toLowerCase());
  const colOf: Record<string, number> = {};
  for (const [field, aliases] of Object.entries(setup.aliases)) {
    const i = headerRow.findIndex((h) => aliases.includes(h));
    if (i >= 0) colOf[field] = i;
  }
  if (colOf[setup.requiredColumn.field] === undefined) throw new Error(`No "${setup.requiredColumn.label}" column found in the first row.`);

  const out: ParsedImportRow[] = [];
  for (let r = 1; r < grid.length; r++) {
    const cells = grid[r];
    if (!cells || cells.every((c) => String(c ?? '').trim() === '')) continue;
    const row: ImportRow = {};
    for (const f of Object.keys(setup.aliases)) {
      const v = colOf[f] === undefined ? '' : String(cells[colOf[f]] ?? '').trim();
      if (v) row[f] = v;
    }
    const notes: string[] = [];
    // `as`, not a type annotation: fail() and skip() change it, which TypeScript can't see through the closures
    let status = 'ok' as ParsedImportRow['status'];
    let numberFlag: ParsedImportRow['numberFlag'];
    const fail = (note: string) => {
      status = 'error';
      notes.push(note);
    };
    const skip = (note: string) => {
      status = 'skip';
      notes.push(note);
    };

    if (kind === 'users') {
      if (!row.upn || !isEmail(row.upn)) fail('missing or invalid UPN');
      else {
        const upn = row.upn.toLowerCase();
        const earlier = firstRowOfUpn.get(upn);
        if (existingUpns.has(upn)) skip('already imported — skipped');
        else if (earlier !== undefined) skip(`same user as row ${earlier} — skipped`);
        else firstRowOfUpn.set(upn, r + 1);
      }
    } else {
      // A phone is the same phone when its UPN matches, or - with no UPN - its name matches one on this site.
      if (!row.display_name) fail('missing display name');
      if (row.upn && !isEmail(row.upn)) fail('invalid UPN');
      if (status !== 'error') {
        const upn = row.upn?.toLowerCase();
        const name = row.display_name.toLowerCase();
        if (upn) {
          const earlier = firstRowOfUpn.get(upn);
          if (existingUpns.has(upn)) skip('already imported — skipped');
          else if (userUpns.has(upn)) fail('already in Site Data as a user');
          else if (earlier !== undefined) skip(`same phone as row ${earlier} — skipped`);
          else firstRowOfUpn.set(upn, r + 1);
        } else {
          const earlier = firstRowOfName.get(name);
          if (existingNames.has(name)) skip('a phone with this name is already on this site — skipped');
          else if (earlier !== undefined) skip(`same phone as row ${earlier} — skipped`);
        }
        if (status === 'ok' && !firstRowOfName.has(name)) firstRowOfName.set(name, r + 1);
      }
    }

    const number = row[setup.numberField];
    if (status !== 'skip' && number && !freeNumKeys.has(numKey(number))) {
      if (status !== 'error') status = 'warn';
      const otherSite = otherSiteByNumKey.get(numKey(number));
      numberFlag = otherSite ? 'other-site' : 'unknown';
      if (kind === 'users') {
        notes.push(otherSite ? `number belongs to site ${otherSite} — confirm with customer before import` : 'number not free in this site’s ranges — kept as the number asked for, not given yet');
      } else {
        notes.push(otherSite ? `number belongs to site ${otherSite} — imported without a number` : 'number not free in this site’s inventory — imported without a number');
      }
    }
    if (status !== 'skip' && row.calling_policy && !policySet.has(row.calling_policy.toLowerCase())) {
      if (status !== 'error') status = 'warn';
      notes.push(`calling policy “${row.calling_policy}” unknown — imported without one`);
    }
    if (status !== 'skip' && row.voicemail_language) {
      // Stored as the culture code Teams wants; a name like "English (United Kingdom)" is fine, "Klingon" is not.
      const code = normalizeVoicemailLanguage(row.voicemail_language);
      if (code) row.voicemail_language = code;
      else {
        if (status !== 'error') status = 'warn';
        notes.push(`voicemail language “${row.voicemail_language}” not recognised — imported without one`);
        delete row.voicemail_language;
      }
    }
    out.push({ n: r + 1, row, status, notes, numberFlag });
  }
  if (!out.length) throw new Error('No data rows below the header.');
  return out;
}
