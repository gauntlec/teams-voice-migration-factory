import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { countryToIso, localToday, nextTwelveMonths } from '@tvmf/shared';
import type { PublicHolidayLookup } from '../lib/publicHolidays';

/** What is known of a site's public holidays for the next 12 months. */
export type PublicHolidaysState =
  | { status: 'no_country' }
  /** a country we can't name, or one with no holidays known */
  | { status: 'unknown_country'; country: string }
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; lookup: PublicHolidayLookup; from: string; to: string };

/**
 * The public holidays of the site's country (and region) for the next 12 months. The holiday data is loaded only when `enabled`, as
 * its own download (see lib/publicHolidays.ts). `region`: a region's code, '' for the country's own holidays only, or undefined to find
 * it from the site's country and address.
 */
export function usePublicHolidays(site: { country?: string | null; address?: string | null }, region: string | undefined, enabled: boolean): PublicHolidaysState {
  const iso = countryToIso(site.country);
  const { from, to } = useMemo(() => nextTwelveMonths(localToday()), []);
  const q = useQuery({
    queryKey: ['public-holidays', iso, region ?? null, site.country ?? '', site.address ?? '', from],
    enabled: enabled && !!iso,
    staleTime: Infinity,
    queryFn: async () => (await import('../lib/publicHolidays')).lookUpPublicHolidays(iso!, { region, site, from, to }),
  });
  if (!(site.country ?? '').trim()) return { status: 'no_country' };
  if (!iso) return { status: 'unknown_country', country: site.country!.trim() };
  if (q.isError) return { status: 'error' };
  if (q.data === undefined) return { status: 'loading' };
  if (q.data === null) return { status: 'unknown_country', country: site.country!.trim() };
  return { status: 'ready', lookup: q.data, from, to };
}
