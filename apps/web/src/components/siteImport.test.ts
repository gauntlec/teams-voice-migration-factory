import { describe, expect, it } from 'vitest';
import { parseImportGrid } from './siteImport';

// Bug report: the Common area phones tab gets Import from Excel like the Users tab. Placeholder names and numbers only.
const look = {
  siteCode: 'LON01',
  siteNumbers: [
    { e164: '+442079460101', sitecode: 'LON01' },
    { e164: '+441614960101', sitecode: 'MAN01' },
  ],
  policyNames: ['UK-Standard'],
};

describe('checking a common area phone sheet', () => {
  const ctx = {
    upns: ['kitchen@contoso.test'],
    userUpns: ['alex@contoso.test'],
    names: ['reception lobby'],
    freeNumbers: ['+442079460101'],
  };

  it('needs a Display name column', () => {
    expect(() => parseImportGrid('caps', [['UPN'], ['a@contoso.test']], { ...look, ctx })).toThrow('No "Display name" column');
  });

  it('reads the template columns, skips phones already in Site Data and flags what will not go in as asked', () => {
    const rows = parseImportGrid(
      'caps',
      [
        ['Display name', 'UPN', 'Phone number', 'Device model', 'Calling policy', 'Caller ID', 'Access port ID', 'Comments'],
        ['Meeting room 1', 'room1@contoso.test', '+44 20 7946 0101', 'Yealink MP54', 'UK-Standard', 'main number', 'A1', 'Second floor'],
        ['Kitchen', 'KITCHEN@contoso.test', '', '', '', '', '', ''], // UPN already a phone
        ['Alex desk', 'alex@contoso.test', '', '', '', '', '', ''], // UPN is a Site Data user
        ['Reception lobby', '', '', '', '', '', '', ''], // no UPN, same name already on the site
        ['Meeting room 1', '', '', '', '', '', '', ''], // no UPN, same name as row 2
        ['Warehouse', '', '+441614960101', '', 'Unknown policy', '', '', ''], // another site's number, unknown policy
        ['', 'nameless@contoso.test', '', '', '', '', '', ''],
        ['Bad UPN', 'not-an-address', '', '', '', '', '', ''],
      ],
      { ...look, ctx },
    );
    const byRow = Object.fromEntries(rows.map((r) => [r.n, r]));
    expect(byRow[2]).toMatchObject({
      status: 'ok',
      row: { display_name: 'Meeting room 1', upn: 'room1@contoso.test', phone_number: '+44 20 7946 0101', device_model: 'Yealink MP54', calling_policy: 'UK-Standard', caller_id: 'main number', access_port_id: 'A1', comments: 'Second floor' },
    });
    expect(byRow[3].status).toBe('skip');
    expect(byRow[4]).toMatchObject({ status: 'error', notes: ['already in Site Data as a user'] });
    expect(byRow[5].status).toBe('skip');
    expect(byRow[6]).toMatchObject({ status: 'skip', notes: ['same phone as row 2 — skipped'] });
    expect(byRow[7]).toMatchObject({ status: 'warn', numberFlag: 'other-site' });
    expect(byRow[7].notes.join(' ')).toMatch(/MAN01 — imported without a number.*Unknown policy/);
    expect(byRow[8]).toMatchObject({ status: 'error', notes: ['missing display name'] });
    expect(byRow[9]).toMatchObject({ status: 'error', notes: ['invalid UPN'] });
  });
});

describe('checking a user sheet (unchanged)', () => {
  it('still needs a UPN and skips users already imported', () => {
    const rows = parseImportGrid(
      'users',
      [
        ['UPN', 'Phone number', 'Voicemail language'],
        ['sam@contoso.test', '+442079460101', 'English (United Kingdom)'],
        ['alex@contoso.test', '', ''],
        ['', '+442079469999', ''],
      ],
      { ...look, ctx: { upns: ['alex@contoso.test'], freeNumbers: ['+442079460101'] } },
    );
    expect(rows.map((r) => r.status)).toEqual(['ok', 'skip', 'error']);
    expect(rows[0].row).toMatchObject({ upn: 'sam@contoso.test', requested_number: '+442079460101', voicemail_language: 'en-GB' });
  });
});
