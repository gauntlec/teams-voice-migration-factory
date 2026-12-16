import { useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { Button, Popover, PopoverSurface, PopoverTrigger, Text, makeStyles, tokens } from '@fluentui/react-components';
import { CheckmarkCircleRegular, WarningRegular } from '@fluentui/react-icons';
import type { VoiceAppNeeds } from '@tvmf/shared';
import { api } from '../../api';

const useStyles = makeStyles({
  surface: { display: 'grid', gap: '6px', maxWidth: '420px' },
  line: { display: 'flex', alignItems: 'flex-start', gap: '6px' },
  ok: { color: tokens.colorPaletteGreenForeground1, flexShrink: 0, marginTop: '2px' },
  notOk: { color: tokens.colorPaletteDarkOrangeForeground1, flexShrink: 0, marginTop: '2px' },
  muted: { color: tokens.colorNeutralForeground3 },
});

/**
 * What every auto attendant and call queue of the site needs, keyed by row id (GET build/voice-apps/needs). Read again after any
 * change made on the page, the same way the Validation issues are, so the column follows what was just saved or deployed.
 */
export function useVoiceAppNeeds(base: string, tid: string | null | undefined, siteId: string, enabled: boolean) {
  const qc = useQueryClient();
  const key = useMemo(() => ['voice-app-needs', tid, siteId], [tid, siteId]);
  const q = useQuery({
    queryKey: key,
    enabled: enabled && !!tid && !!siteId,
    queryFn: () => api<VoiceAppNeeds[]>(`${base}/voice-apps/needs?siteId=${siteId}`),
  });
  useEffect(() => {
    if (!enabled || !tid) return;
    return qc.getMutationCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'success') void qc.invalidateQueries({ queryKey: key });
    });
  }, [qc, key, enabled, tid]);
  return useMemo(() => new Map((q.data ?? []).map((n) => [n.rowId, n])), [q.data]);
}

/**
 * The Needs cell of an auto attendant or call queue: a short summary that opens the list of what it needs (the queues and
 * attendants it sends calls to, its voicemail groups and resource accounts), each with whether it is ready, and "Deploy with what
 * it needs", which opens the Deployment page for the site. Ticking the voice app there brings in everything it needs that is not in
 * Teams yet ("included automatically", expandScopeWithDependencies). The link also carries the rows as ?select=, and the Deployment
 * page ticks them on arrival (lib/deploySelect.ts).
 */
export function VoiceAppNeedsCell({ name, needs, siteId, canDeploy }: { name: string; needs: VoiceAppNeeds | undefined; siteId: string; canDeploy: boolean }) {
  const s = useStyles();
  const navigate = useNavigate();
  if (!needs) return <>—</>;
  const notReady = needs.needs.filter((n) => !n.ready).length;
  // Something to deploy: the voice app itself is not in Teams, or it needs something that is not and that Voxshift can deploy.
  const others = needs.deployRowIds.length - 1;
  const toDeploy = !needs.live || others > 0;
  const summary = needs.needs.length === 0 ? 'Nothing needed' : notReady === 0 ? 'All ready' : `${notReady} not ready`;
  return (
    <Popover positioning="below-start" withArrow>
      <PopoverTrigger disableButtonEnhancement>
        <Button
          size="small"
          appearance="subtle"
          icon={notReady === 0 ? <CheckmarkCircleRegular className={s.ok} /> : <WarningRegular className={s.notOk} />}
          aria-label={`What it needs: ${summary}`}
        >
          {summary}
        </Button>
      </PopoverTrigger>
      <PopoverSurface className={s.surface}>
        <Text weight="semibold">{needs.live ? 'In Teams.' : 'Not in Teams yet.'} What it needs:</Text>
        {needs.needs.length === 0 ? (
          <Text size={200} className={s.muted}>
            No other queue, auto attendant, voicemail group or resource account.
          </Text>
        ) : (
          needs.needs.map((n, i) => (
            <div key={`${n.kind}:${n.rowId ?? n.name}:${i}`} className={s.line}>
              {n.ready ? <CheckmarkCircleRegular className={s.ok} /> : <WarningRegular className={s.notOk} />}
              <Text size={200}>{n.text}</Text>
            </div>
          ))
        )}
        {needs.needs.some((n) => n.kind === 'voicemail_group' && !n.ready) && (
          <Text size={200} className={s.muted}>
            Voxshift never makes Microsoft 365 groups: make the group, run Discovery, then choose it in Configure….
          </Text>
        )}
        {needs.needs.some((n) => n.kind === 'resource_account' && n.state === 'not_created') && (
          <Text size={200} className={s.muted}>
            A live deployment doesn't make a new resource account: it needs a licence first, so it goes in the exported script. Use Request accounts on the Resource accounts tab.
          </Text>
        )}
        {canDeploy && toDeploy && (
          <Button size="small" appearance="primary" onClick={() => navigate(`/deployment/sites/${siteId}?select=${needs.deployRowIds.map(encodeURIComponent).join(',')}`)}>
            Deploy with what it needs
          </Button>
        )}
        {canDeploy && toDeploy && (
          <Text size={200} className={s.muted}>
            {others > 0
              ? `Opens Deployment for this site with ${name} and the ${others} row${others === 1 ? '' : 's'} it needs that ${others === 1 ? "isn't" : "aren't"} in Teams yet already ticked. What-If or Deploy selected sends them in one run: resource accounts, then call queues, then auto attendants.`
              : `Opens Deployment for this site with ${name} already ticked, ready for What-If or Deploy selected.`}
          </Text>
        )}
      </PopoverSurface>
    </Popover>
  );
}
