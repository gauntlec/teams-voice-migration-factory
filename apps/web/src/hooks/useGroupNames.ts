import { useMemo } from 'react';
import { useQueries } from '@tanstack/react-query';
import type { CallFlowAgentGroup, Paginated, TenantGroupSummary } from '@tvmf/shared';
import { api } from '../api';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The display names of M365 groups (Shared Voicemail targets are stored as the group's Object ID), read from the customer's cached group
 * list (`GET /t/:id/tenant-discovery/groups`, filled by the optional Microsoft Graph sign-in on Discovery). Keyed by the lower-case id.
 * A value that is not an id, or a group that is not in the cache (Graph not connected, or the group is newer than the last sync), gets no
 * entry: show the id itself then.
 */
export function useGroupNames(tenantId: string | null | undefined, ids: string[]): Record<string, string> {
  const groups = useGroups(tenantId, ids);
  const key = JSON.stringify(Object.entries(groups).map(([id, g]) => [id, g.name]));
  // The same object while the names are the same, so a caller can memoise on it (a call-flow diagram is laid out again when it changes).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => Object.fromEntries(Object.entries(groups).map(([id, g]) => [id, g.name])), [key]);
}

/**
 * The same lookup with each group's members (read by Discovery for the groups the voice apps use; `members` undefined = not read yet), for a
 * call queue diagram that lists a group's members under it. Keyed by the lower-case id; a group not in the cache gets no entry.
 */
export function useGroups(tenantId: string | null | undefined, ids: string[]): Record<string, CallFlowAgentGroup> {
  const wanted = [...new Set(ids.map((i) => i.trim().toLowerCase()).filter((i) => GUID.test(i)))];
  const results = useQueries({
    queries: wanted.map((id) => ({
      queryKey: ['group-info', tenantId, id],
      enabled: !!tenantId,
      staleTime: 5 * 60_000,
      queryFn: async (): Promise<CallFlowAgentGroup | null> => {
        const r = await api<Paginated<TenantGroupSummary>>(`/t/${tenantId}/tenant-discovery/groups?q=${encodeURIComponent(id)}&limit=5`);
        const g = r.items.find((x) => x.object_id.toLowerCase() === id);
        if (!g) return null;
        return g.members ? { name: g.display_name, members: g.members.map((m) => m.name) } : { name: g.display_name };
      },
    })),
  });
  const groups: Record<string, CallFlowAgentGroup> = {};
  wanted.forEach((id, i) => {
    const g = results[i]?.data;
    if (g) groups[id] = g;
  });
  const key = JSON.stringify(groups);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => groups, [key]);
}
