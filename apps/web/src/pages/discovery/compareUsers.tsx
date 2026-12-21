import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Checkbox, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Spinner, Text, makeStyles, tokens } from '@fluentui/react-components';
import { Dialog } from '../../components/AppDialog';
import type { VoiceCompareRow, VoiceProfile } from '@tvmf/shared';
import { api } from '../../api';
import { LoadError } from '../../components/records';
import { differsSentence, visibleCompareRows } from './compareText';
import { SideHeading, VoiceCompareTable } from './voiceCompareTable';

const useStyles = makeStyles({
  surface: { width: '94vw', maxWidth: '1000px' },
  body: { display: 'grid', rowGap: '10px' },
  muted: { color: tokens.colorNeutralForeground3 },
});

/**
 * Two discovered users' Teams voice setup side by side (shared/voice-compare.ts). Differences are highlighted; where their
 * policies of one type differ, the settings inside those policies that differ are listed under it.
 */
export function CompareUsersDialog({ base, a, b, onClose }: { base: string; a: string; b: string; onClose: () => void }) {
  const s = useStyles();
  const [onlyDiffs, setOnlyDiffs] = useState(true);
  const q = useQuery({
    queryKey: ['tdisc', 'compare', base, a, b],
    queryFn: () => api<{ a: VoiceProfile; b: VoiceProfile; rows: VoiceCompareRow[]; dataAsOf: string | null }>(`${base}/users/compare?a=${a}&b=${b}`),
  });
  const rows = visibleCompareRows(q.data?.rows ?? [], onlyDiffs);
  const diffCount = (q.data?.rows ?? []).filter((r) => r.differs).length;
  const label = (p: VoiceProfile) => p.displayName ?? p.upn;

  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface className={s.surface}>
        <DialogBody>
          <DialogTitle>Compare voice setup</DialogTitle>
          <DialogContent>
            <div className={s.body}>
              {q.isLoading ? (
                <Spinner size="tiny" />
              ) : q.isError ? (
                <LoadError message={(q.error as Error).message} />
              ) : q.data ? (
                <>
                  <Text size={200} className={s.muted}>
                    From Discovery{q.data.dataAsOf ? `, last synced ${new Date(q.data.dataAsOf).toLocaleString()}` : ''}. Run a sync first if
                    something changed in the last hours. {differsSentence(diffCount)}
                  </Text>
                  <Checkbox label="Show only what differs" checked={onlyDiffs} onChange={(_, d) => setOnlyDiffs(!!d.checked)} />
                  <VoiceCompareTable
                    rows={rows}
                    a={<SideHeading name={label(q.data.a)} sub={q.data.a.upn} />}
                    b={<SideHeading name={label(q.data.b)} sub={q.data.b.upn} />}
                  />
                </>
              ) : null}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" onClick={onClose}>
              Close
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
