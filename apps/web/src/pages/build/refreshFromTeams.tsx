import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import {
  Button,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
  Text,
  Tooltip,
  makeStyles,
  tokens,
} from '@fluentui/react-components';
import type { VoiceAppRefreshResult } from '@tvmf/shared';
import { Dialog } from '../../components/AppDialog';
import { api, ApiError } from '../../api';
import { DangerText } from '../../components/ui';

const useStyles = makeStyles({
  surface: { maxWidth: '820px' },
  app: { marginTop: '12px' },
  muted: { color: tokens.colorNeutralForeground3 },
  // the values are sentences: let them wrap
  cell: { whiteSpace: 'normal', overflowWrap: 'anywhere', verticalAlign: 'top' },
  field: { width: '30%' },
  gap: { display: 'grid', gap: '8px' },
});

/** Said before every refresh, one or all: what it replaces, and that it reads the last Discovery sync, not Teams itself. */
function RefreshWarning({ queues }: { queues: boolean }) {
  return (
    <>
      <Text size={300} block>
        Settings are read again from what Teams had at the last Discovery sync and replace what is saved here: call flows, schedules, targets{queues ? ', agents' : ''}. Anything you changed in Design & Build is lost. Nothing is changed in Teams.
      </Text>
      <Text size={300} block>
        If you have just made changes in Teams Admin Center, run a Discovery sync first, or the refresh won't see them.
      </Text>
    </>
  );
}

/** What each refresh changed, before and after, or why a voice app was not refreshed. */
export function RefreshResultsDialog({ results, onClose }: { results: VoiceAppRefreshResult[] | null; onClose: () => void }) {
  const s = useStyles();
  // The dialog's content is worked out while it is closed too (results null), on every page that has a refresh button.
  const list = results ?? [];
  const refreshed = list.filter((r) => r.refreshed);
  const changed = refreshed.filter((r) => r.changes.length > 0).length;
  const single = list.length === 1;
  return (
    <Dialog open={!!results} onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface className={s.surface}>
        <DialogBody>
          <DialogTitle>{single ? `Refreshed ${list[0]!.name}` : 'Refreshed from Teams'}</DialogTitle>
          <DialogContent>
            {!single && (
              <Text size={300} block>
                {list.length === 0
                  ? 'This site has no auto attendants or call queues.'
                  : `${refreshed.length} voice app${refreshed.length === 1 ? '' : 's'} refreshed, ${changed} with changes.${list.length > refreshed.length ? ` ${list.length - refreshed.length} not refreshed.` : ''}`}
              </Text>
            )}
            {list.map((r) => (
              <div key={r.rowId} className={s.app}>
                {!single && (
                  <Text weight="semibold" block>
                    {r.name} ({r.kind === 'auto_attendant' ? 'auto attendant' : 'call queue'})
                  </Text>
                )}
                {!r.refreshed ? (
                  <Text size={200} className={s.muted} block>
                    Not refreshed. {r.reason}
                  </Text>
                ) : r.changes.length === 0 ? (
                  <Text size={200} className={s.muted} block>
                    No changes: it already matched the last Discovery sync.
                  </Text>
                ) : (
                  <Table size="small" aria-label={`What changed on ${r.name}`}>
                    <TableHeader>
                      <TableRow>
                        <TableHeaderCell className={s.field}>Setting</TableHeaderCell>
                        <TableHeaderCell>Before</TableHeaderCell>
                        <TableHeaderCell>After</TableHeaderCell>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {r.changes.map((c, i) => (
                        <TableRow key={`${c.field}:${i}`}>
                          <TableCell className={s.cell}>{c.field}</TableCell>
                          <TableCell className={s.cell}>{c.before}</TableCell>
                          <TableCell className={s.cell}>{c.after}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </div>
            ))}
            {refreshed.length > 0 && (
              <Text size={200} className={`${s.muted} ${s.app}`} block>
                What changed is also kept in the audit log.
              </Text>
            )}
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

/**
 * Re-reads an auto attendant or call queue that was made from a discovered voice app from what the last Discovery sync found in
 * Teams. Shown only for a row that has a discovered voice app behind it. It replaces the row's settings, so it asks first, and then
 * shows what changed.
 */
export function RefreshFromTeamsButton({
  base,
  kind,
  row,
  onDone,
}: {
  base: string;
  kind: 'auto-attendants' | 'call-queues';
  row: { id: string; name: string; discovery_voice_app_id?: string | null };
  onDone: () => void;
}) {
  const s = useStyles();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<VoiceAppRefreshResult[] | null>(null);
  const refresh = useMutation({
    mutationFn: () => api<VoiceAppRefreshResult>(`${base}/${kind}/${row.id}/refresh`, { method: 'POST' }),
    onSuccess: (r) => {
      setOpen(false);
      setError(null);
      setResults([r]);
      onDone();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Refresh failed'),
  });
  if (!row.discovery_voice_app_id) return <>—</>;
  return (
    <>
      <Button size="small" appearance="subtle" onClick={() => setOpen(true)}>
        Refresh from Teams
      </Button>
      <Dialog open={open} onOpenChange={(_, d) => !d.open && setOpen(false)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Refresh {row.name} from Teams?</DialogTitle>
            <DialogContent className={s.gap}>
              <RefreshWarning queues={kind === 'call-queues'} />
              {error && <DangerText>{error}</DangerText>}
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button appearance="primary" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
                {refresh.isPending ? 'Refreshing…' : 'Refresh'}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
      <RefreshResultsDialog results={results} onClose={() => setResults(null)} />
    </>
  );
}

/**
 * "Refresh all voice apps on this site": for when changes were made in Teams Admin Center. One question, then every auto attendant
 * and call queue of the site that was made from a discovered voice app is refreshed, and what changed on each is shown.
 */
export function RefreshAllVoiceAppsButton({ base, siteId, onDone }: { base: string; siteId: string; onDone: () => void }) {
  const s = useStyles();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<VoiceAppRefreshResult[] | null>(null);
  const refresh = useMutation({
    mutationFn: () => api<VoiceAppRefreshResult[]>(`${base}/voice-apps/refresh`, { method: 'POST', body: JSON.stringify({ site_id: siteId }) }),
    onSuccess: (r) => {
      setOpen(false);
      setError(null);
      setResults(r);
      onDone();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Refresh failed'),
  });
  return (
    <>
      <Tooltip relationship="description" content="For changes made in Teams Admin Center: reads every auto attendant and call queue on this site that came from Teams again, from the last Discovery sync, and shows what changed on each.">
        <Button size="small" onClick={() => setOpen(true)}>
          Refresh all voice apps on this site
        </Button>
      </Tooltip>
      <Dialog open={open} onOpenChange={(_, d) => !d.open && setOpen(false)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Refresh all voice apps on this site from Teams?</DialogTitle>
            <DialogContent className={s.gap}>
              <Text size={300} block>
                Every auto attendant and call queue on this site that was made from a voice app found in Teams is refreshed.
              </Text>
              <RefreshWarning queues />
              {error && <DangerText>{error}</DangerText>}
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button appearance="primary" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
                {refresh.isPending ? 'Refreshing…' : 'Refresh all'}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
      <RefreshResultsDialog results={results} onClose={() => setResults(null)} />
    </>
  );
}
