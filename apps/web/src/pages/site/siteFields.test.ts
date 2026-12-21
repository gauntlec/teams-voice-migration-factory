// Bug report: one searchable phone number field. Site Data's user form has no "Requested number" box, the Phone number boxes (users and
// common area phones) can be typed or pasted into, and Design & Build's form has no "DID (if not yet in inventory)" box.
import { describe, expect, it } from 'vitest';
import { siteCapFields, siteUserFields } from './siteFields';
import { bulkIdentityFields, identityFields } from '../build/buildFields';

const noChoices = () => [];

describe('the phone number fields', () => {
  it('Site Data users: one searchable Phone number box, no Requested number', () => {
    const fields = siteUserFields(noChoices, []);
    expect(fields.map((f) => f.key)).not.toContain('requested_number');
    expect(fields.filter((f) => f.key === 'phone_number_id')).toEqual([
      expect.objectContaining({ label: 'Phone number', type: 'ref', searchable: true }),
    ]);
  });

  it('Site Data common area phones: the Phone number box is searchable too', () => {
    expect(siteCapFields(noChoices, []).find((f) => f.key === 'phone_number_id')).toMatchObject({ type: 'ref', searchable: true });
  });

  it('Design & Build: no DID box, the Phone number box is searchable, and bulk edit has neither', () => {
    const fields = identityFields([], noChoices);
    expect(fields.map((f) => f.key)).not.toContain('did');
    expect(fields.find((f) => f.key === 'phone_number_id')).toMatchObject({ searchable: true });
    const bulk = bulkIdentityFields([]).map((f) => f.key);
    expect(bulk).not.toContain('did');
    expect(bulk).not.toContain('phone_number_id');
    expect(bulk).not.toContain('upn');
  });
});
