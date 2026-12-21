import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Text, makeStyles, tokens } from '@fluentui/react-components';
import type { ComparePerson } from '@tvmf/shared';
import { api } from '../api';
import { useAuth } from '../auth';
import { CompareWithDialog } from '../pages/discovery/compareWith';
import { personLabel } from '../pages/discovery/compareText';

const useStyles = makeStyles({
  box: { display: 'grid', rowGap: '4px' },
  row: { display: 'flex', alignItems: 'center', columnGap: '8px', flexWrap: 'wrap' },
  muted: { color: tokens.colorNeutralForeground3 },
});

/**
 * "Compare with..." on an incident: for each person the incident names (an affected person linked to it, or whoever reported it when they
 * are a person in the tenant), open Compare users with them on one side and a person to pick on the other. Only for someone who can read
 * Discovery (engineers and Super Admins); `itemsKey` changes when the linked items do, so the list follows them.
 */
export function IncidentCompare({ incidentId, itemsKey }: { incidentId: string; itemsKey: string }) {
  const s = useStyles();
  const { activeTenantId, can } = useAuth();
  const allowed = !!activeTenantId && can('tenantdiscovery:read');
  const [open, setOpen] = useState<(ComparePerson & { id: string }) | null>(null);
  const q = useQuery({
    queryKey: ['incident-compare', activeTenantId, incidentId, itemsKey],
    enabled: allowed,
    queryFn: () => api<ComparePerson[]>(`/t/${activeTenantId}/tenant-discovery/compare/incident/${incidentId}`),
  });
  if (!allowed || !q.data?.length) return null;
  return (
    <div className={s.box}>
      <Text size={200} weight="semibold">
        Compare voice setup
      </Text>
      {q.data.map((p) => (
        <div key={`${p.source}-${p.upn}`} className={s.row}>
          <Text size={200}>{personLabel(p)}</Text>
          <Text size={200} className={s.muted}>
            {p.source === 'reporter' ? 'reported this' : 'affected'}
            {p.accountEnabled === false ? ', switched off in Teams' : ''}
          </Text>
          {p.id ? (
            <Button size="small" onClick={() => setOpen({ ...p, id: p.id! })}>
              Compare with...
            </Button>
          ) : (
            <Text size={200} className={s.muted}>
              (not in Discovery: run a sync, or check the address)
            </Text>
          )}
        </div>
      ))}
      {open && activeTenantId && <CompareWithDialog tenantId={activeTenantId} person={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
