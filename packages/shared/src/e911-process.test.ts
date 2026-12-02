import { describe, expect, it } from 'vitest';
import {
  bssidProblems,
  chassisIdProblems,
  civicAddressDifferences,
  e911AddressLine,
  e911AddressMissing,
  internalSubnetProblems,
  ipv4NetworkId,
  networkSiteSubnetProblems,
  normalizeMac,
  sameCivicAddress,
  samePlaceName,
  splitE911Address,
  trustedIpProblems,
} from './e911-process';

describe('splitE911Address', () => {
  it('splits a US address, with the directions and suffix in their own fields', () => {
    expect(splitE911Address('1600 N Main Street NW, Springfield, IL 62701', 'United States', 'Contoso')).toEqual({
      company_name: 'Contoso',
      house_number: '1600',
      house_number_suffix: '',
      pre_directional: 'N',
      street_name: 'Main',
      street_suffix: 'St',
      post_directional: 'NW',
      city: 'Springfield',
      state_or_province: 'IL',
      postal_code: '62701',
      country_or_region: 'US',
    });
  });

  it('reads a country at the end, a ZIP+4, a house number suffix, and leaves a suite out', () => {
    const a = splitE911Address('221B Baker Avenue, Suite 400, Austin, TX 78701-1234, USA', null);
    expect(a).toMatchObject({ house_number: '221', house_number_suffix: 'B', street_name: 'Baker', street_suffix: 'Ave', city: 'Austin', state_or_province: 'TX', postal_code: '78701-1234', country_or_region: 'US' });
  });

  it('handles a US address written without commas before the state', () => {
    expect(splitE911Address('5 Elm St, Dayton OH 45402', 'USA')).toMatchObject({ house_number: '5', street_name: 'Elm', city: 'Dayton', state_or_province: 'OH', postal_code: '45402' });
  });

  it('splits a UK address with the postcode after the city', () => {
    expect(splitE911Address('10 High Street, London SW1A1AA', 'United Kingdom')).toMatchObject({
      house_number: '10',
      street_name: 'High',
      street_suffix: 'St',
      city: 'London',
      postal_code: 'SW1A 1AA',
      country_or_region: 'GB',
      state_or_province: '',
    });
  });

  it('splits a German address with the house number after the street and the postal code first', () => {
    expect(splitE911Address('Hauptstrasse 5, 10115 Berlin', 'Germany')).toMatchObject({ house_number: '5', street_name: 'Hauptstrasse', postal_code: '10115', city: 'Berlin', country_or_region: 'DE' });
  });

  it('stays quick on long runs of spaces', () => {
    const start = Date.now();
    splitE911Address(`a${' '.repeat(20000)}1 ${'  '.repeat(20000)}x`, 'United States');
    splitE911Address(`0 ${'  '.repeat(20000)}`, 'Germany');
    expect(Date.now() - start).toBeLessThan(200);
  });

  it('leaves what it cannot place empty', () => {
    expect(splitE911Address('Head office', 'United States')).toMatchObject({ house_number: '', street_name: 'Head office', city: '', postal_code: '' });
  });
});

describe('what an address is missing', () => {
  const full = splitE911Address('1 Main St, Springfield, IL 62701', 'US', 'Contoso');
  it('needs nothing more once complete with a map pin', () => {
    expect(e911AddressMissing(full, 39.8, -89.6)).toEqual([]);
  });
  it('asks for the company name, the state in the US, and the map pin', () => {
    expect(e911AddressMissing({ ...full, company_name: '', state_or_province: '' }, null, null)).toEqual(['company name', 'state or province', 'the map pin (latitude and longitude)']);
  });
  it('does not ask for a map pin in Australia', () => {
    expect(e911AddressMissing({ ...full, country_or_region: 'AU', state_or_province: '' }, null, null)).toEqual([]);
  });
  it('writes the address as one line', () => {
    expect(e911AddressLine(full)).toBe('1 Main St, Springfield, IL 62701, US');
  });
});

describe('matching an address and a place to Teams', () => {
  const ours = splitE911Address('1 North Main Street, Springfield, IL 62701', 'US', 'Contoso');
  const live = { ...ours, pre_directional: '', street_name: 'N. Main', street_suffix: 'St.', postal_code: '62701-0001', company_name: 'Contoso Ltd', city: 'SPRINGFIELD' };
  it('matches ignoring abbreviations, punctuation, case and ZIP+4', () => {
    expect(sameCivicAddress(ours, live)).toBe(true);
  });
  it('does not match another house number or country', () => {
    expect(sameCivicAddress(ours, { ...live, house_number: '3' })).toBe(false);
    expect(sameCivicAddress(ours, { ...live, country_or_region: 'CA' })).toBe(false);
  });
  it('lists the fields that differ, ignoring the company name', () => {
    expect(civicAddressDifferences(ours, { ...ours, city: 'Chatham', company_name: 'Other' })).toEqual(['city']);
  });
  it('matches places by name ignoring case and spaces', () => {
    expect(samePlaceName('Floor 2', 'floor2')).toBe(true);
    expect(samePlaceName('Floor 2', 'Floor 3')).toBe(false);
  });
});

describe('raw values', () => {
  it('accepts MAC addresses in the common forms and writes them with hyphens', () => {
    expect(normalizeMac('00:1a:2b:3c:4d:5e')).toBe('00-1A-2B-3C-4D-5E');
    expect(normalizeMac('001a2b3c4d5e')).toBe('00-1A-2B-3C-4D-5E');
    expect(normalizeMac('001a.2b3c.4d5e')).toBe('00-1A-2B-3C-4D-5E');
    expect(chassisIdProblems('00:1a:2b:3c:4d:5e')).toEqual([]);
    expect(chassisIdProblems('00-1A-2B-3C-4D')).toMatchObject([{ severity: 'blocking', label: 'Chassis ID not valid' }]);
  });
  it('allows a wildcard only at the end of a BSSID', () => {
    expect(bssidProblems('00-1A-2B-3C-4D-*')).toEqual([]);
    expect(bssidProblems('00-1A-2B-3C-4D-5*')).toEqual([]);
    expect(bssidProblems('00-1A-*-3C-4D-5E')).toHaveLength(1);
  });
  it('works out the network ID and flags a host address or a public one in internal subnets', () => {
    expect(ipv4NetworkId('10.10.10.150', 25)).toBe('10.10.10.128');
    expect(internalSubnetProblems('10.20.0.0', 24)).toEqual([]);
    expect(internalSubnetProblems('10.10.10.150', 25)).toMatchObject([{ severity: 'warning', label: 'Not the network ID' }]);
    expect(internalSubnetProblems('203.0.113.0', 24)).toMatchObject([{ label: 'Public address in internal subnets' }]);
    expect(internalSubnetProblems('10.0.0.0', null)).toMatchObject([{ severity: 'blocking', label: 'No mask' }]);
    expect(internalSubnetProblems('10.0.0.0', 33)).toMatchObject([{ severity: 'blocking', label: 'Mask not valid' }]);
    expect(internalSubnetProblems('not an ip', 24)).toMatchObject([{ severity: 'blocking' }]);
  });
  it('flags a private trusted IP address', () => {
    expect(trustedIpProblems('203.0.113.10', 32)).toEqual([]);
    expect(trustedIpProblems('192.168.1.1', 32)).toMatchObject([{ severity: 'warning', label: 'Private address' }]);
  });
  it('checks a network site subnet list', () => {
    expect(networkSiteSubnetProblems('10.20.0.0/24\n10.21.0.0/24')).toEqual([]);
    expect(networkSiteSubnetProblems('10.20.0.0/24, 10.21.0.0')).toMatchObject([{ detail: 'Not a subnet written as address/mask: 10.21.0.0.' }]);
  });
});
