import type { Paginated } from '@tvmf/shared';
import { api } from '../api';

/** Reads every page of a paginated list (200 at a time, up to 50,000 rows), as one page-shaped result. */
export async function fetchAllPages<T>(path: string): Promise<Paginated<T>> {
  const sep = path.endsWith('?') ? '' : path.includes('?') ? '&' : '?';
  const items: T[] = [];
  let total = 0;
  for (let page = 1; page <= 250; page++) {
    const res = await api<Paginated<T>>(`${path}${sep}page=${page}&limit=200`);
    items.push(...res.items);
    total = res.total;
    if (items.length >= res.total || res.items.length === 0) break;
  }
  return { items, total, page: 1, limit: items.length };
}

/**
 * Every available number for a site, for the phone-number pickers. The list endpoint returns at most 200 a page, so asking for one
 * page left a site with a bigger range (500 numbers, say) unable to pick its higher numbers. `discoveryBase` is `/t/<tenant>/discovery`.
 */
export function fetchAvailableNumbers(discoveryBase: string, siteId: string): Promise<Paginated<{ id: string; e164: string }>> {
  return fetchAllPages<{ id: string; e164: string }>(`${discoveryBase}/numbers?siteId=${encodeURIComponent(siteId)}&status=available`);
}
