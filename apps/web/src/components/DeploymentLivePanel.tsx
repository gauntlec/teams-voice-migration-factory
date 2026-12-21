import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Button,
  Card,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Text,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import { DismissRegular, PauseRegular, PlayRegular, StopRegular } from '@fluentui/react-icons';
import { liveLine, runMessage, type DeploymentCurrentStep, type DeploymentRunStatus } from '@tvmf/shared';
import { api, ApiError } from '../api';
import { useAuth } from '../auth';
import { Dialog } from './AppDialog';
import { DangerText } from './ui';
import { canStopRun, elapsedText, lastSeq, mergeBySeq } from '../lib/liveTranscript';

const POLL_MS = 2000;

const useStyles = makeStyles({
  card: { display: 'flex', flexDirection: 'column', ...shorthands.gap('8px') },
  header: { display: 'flex', alignItems: 'center', ...shorthands.gap('8px'), flexWrap: 'wrap' },
  grow: { flexGrow: 1, minWidth: 0 },
  // PowerShell's own colours: white on its dark blue.
  console: {
    backgroundColor: '#012456',
    color: '#EEEDF0',
    fontFamily: 'Consolas, "Cascadia Mono", ui-monospace, monospace',
    fontSize: '12px',
    lineHeight: '18px',
    ...shorthands.padding('8px', '12px'),
    ...shorthands.borderRadius('4px'),
    height: '320px',
    overflowY: 'auto',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  prompt: { color: '#F9F1A5' },
  ok: { color: '#8AE28A' },
  whatif: { color: '#9CDCFE' },
  skipped: { color: '#F5C26B' },
  failed: { color: '#FF8A8A', fontWeight: tokens.fontWeightSemibold },
  running: { color: '#9CDCFE' },
  note: { color: '#B9B9C9' },
  stop: {
    backgroundColor: tokens.colorPaletteRedBackground3,
    color: tokens.colorNeutralForegroundOnBrand,
    ':hover': { backgroundColor: tokens.colorPaletteRedForeground1, color: tokens.colorNeutralForegroundOnBrand },
    ':hover:active': { backgroundColor: tokens.colorPaletteRedForeground1, color: tokens.colorNeutralForegroundOnBrand },
  },
  list: { margin: '4px 0', paddingLeft: '18px' },
});

interface LiveRun extends DeploymentRunStatus {
  created_by: string;
  current_step: DeploymentCurrentStep | null;
}
interface LiveChange {
  seq: number;
  cmdlet: string;
  parameters?: unknown;
  result: string;
  message: string | null;
}

/**
 * The Live window (docs/DEPLOYMENT.md "Watching a run live"): every command of a run as the worker finishes it, with what happened,
 * and the command it is running now. While the run is going it reads what is new every 2 seconds; afterwards it shows the whole
 * transcript. Stop asks the worker to stop before its next command.
 */
export function DeploymentLivePanel({ base, deploymentId, onClose }: { base: string; deploymentId: string; onClose: () => void }) {
  const cs = useStyles();
  const qc = useQueryClient();
  const { me, can } = useAuth();
  const [rows, setRows] = useState<LiveChange[]>([]);
  const [follow, setFollow] = useState(true);
  const [confirmStop, setConfirmStop] = useState(false);
  const [now, setNow] = useState(Date.now());
  const rowsRef = useRef<LiveChange[]>([]);
  const inFlight = useRef(false);
  const consoleRef = useRef<HTMLDivElement>(null);

  const run = useQuery({
    queryKey: ['deployment-live', base, deploymentId],
    queryFn: () => api<LiveRun>(`${base}/${deploymentId}`),
    refetchInterval: (q) => (q.state.data && !['queued', 'running'].includes(q.state.data.status) ? false : POLL_MS),
  });
  const status = run.data?.status;
  const going = status === 'queued' || status === 'running';

  // Read what is new: every 2 seconds while the run is going, and once more when it ends, for the last commands.
  useEffect(() => {
    if (!status) return;
    let cancelled = false;
    const pull = async () => {
      if (inFlight.current) return;
      inFlight.current = true;
      try {
        const next = await api<LiveChange[]>(`${base}/${deploymentId}/changes?afterSeq=${lastSeq(rowsRef.current)}`);
        if (cancelled) return;
        rowsRef.current = mergeBySeq(rowsRef.current, next);
        setRows(rowsRef.current);
      } catch {
        /* the next poll tries again */
      } finally {
        inFlight.current = false;
      }
    };
    void pull();
    if (!going) return () => void (cancelled = true);
    const t = setInterval(() => {
      setNow(Date.now());
      void pull();
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [base, deploymentId, status, going]);

  // Keep the newest line in view, unless scrolling is paused.
  useEffect(() => {
    if (follow && consoleRef.current) consoleRef.current.scrollTop = consoleRef.current.scrollHeight;
  }, [rows, run.data?.current_step, follow]);

  const stop = useMutation({
    mutationFn: () => api(`${base}/${deploymentId}/stop`, { method: 'POST' }),
    onSuccess: () => {
      setConfirmStop(false);
      qc.invalidateQueries({ queryKey: ['deployment-live', base, deploymentId] });
      qc.invalidateQueries({ queryKey: ['deployments'] });
    },
  });

  const r = run.data;
  const live = r?.mode === 'execute';
  const stopping = !!r?.stop_requested_at && r.status === 'running';
  const showStop = !!r && canStopRun(r, me, can('deployment:execute'));
  const message = r ? runMessage(r) : null;
  const step = r?.status === 'running' ? r.current_step : null;

  return (
    <Card className={cs.card} aria-label="Live PowerShell window">
      <div className={cs.header}>
        <div className={cs.grow}>
          <Text weight="semibold">
            {going ? 'Live' : 'PowerShell transcript'} · {live ? 'live deployment' : 'What-If'} {deploymentId.slice(0, 8)}
          </Text>
          {message && (
            <Text size={200} block>
              {message.title} {message.detail}
            </Text>
          )}
        </div>
        <Button size="small" appearance="subtle" icon={follow ? <PauseRegular /> : <PlayRegular />} onClick={() => setFollow((f) => !f)}>
          {follow ? 'Pause scrolling' : 'Follow new lines'}
        </Button>
        {showStop && (
          <Button size="small" className={cs.stop} icon={<StopRegular />} disabled={stopping || stop.isPending} onClick={() => setConfirmStop(true)}>
            {stopping ? 'Stopping…' : 'Stop'}
          </Button>
        )}
        <Button size="small" appearance="subtle" icon={<DismissRegular />} aria-label="Close the Live window" onClick={onClose} />
      </div>

      <div
        ref={consoleRef}
        className={cs.console}
        role="log"
        aria-live="off"
        onWheel={(e) => {
          // Scrolling up to read stops the window jumping back down.
          if (e.deltaY < 0 && follow) setFollow(false);
        }}
      >
        <div className={cs.note}># {live ? 'Commands sent to Microsoft Teams' : 'What-If: worked out, nothing sent to Teams'}. Each line appears once it has finished.</div>
        {rows.length === 0 && !step && <div className={cs.note}># {going ? 'Waiting for the first command…' : 'No commands were run.'}</div>}
        {rows.map((row) => {
          const l = liveLine(row);
          return (
            <div key={row.seq}>
              <span className={cs.prompt}>PS&gt; </span>
              {l.command}
              <div className={l.result === 'applied' ? cs.ok : l.result === 'failed' ? cs.failed : l.result === 'whatif' ? cs.whatif : cs.skipped}>
                {'  '}
                {l.outcome}
              </div>
            </div>
          );
        })}
        {step && (
          <div>
            <span className={cs.prompt}>PS&gt; </span>
            {step.command}
            <div className={cs.running}>
              {'  '}Running… ({elapsedText(step.startedAt, now)})
            </div>
          </div>
        )}
        {stopping && <div className={cs.skipped}># Stop pressed: the run stops once this command has finished.</div>}
        {r && !going && <div className={cs.note}># {message?.title ?? r.status}</div>}
      </div>

      <Dialog open={confirmStop} onOpenChange={(_, d) => setConfirmStop(d.open)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Stop this {live ? 'deployment' : 'What-If'}?</DialogTitle>
            <DialogContent>
              {live ? (
                <>
                  <Text block>The run stops after the command it is running now. Voxshift never stops a command part way through.</Text>
                  <ul className={cs.list}>
                    <li>Anything already done stays done in Teams. Nothing is undone.</li>
                    <li>An object may be left half set up, for example a call queue created but its resource account not linked yet.</li>
                    <li>What Voxshift knows about the tenant may then be out of date.</li>
                  </ul>
                  <Text block>
                    <b>Before deploying again, run Discovery for this customer and check Planned changes.</b>
                  </Text>
                </>
              ) : (
                <Text block>The What-If stops after the command it is working out now. Nothing has been sent to Teams.</Text>
              )}
              {stop.isError && <DangerText>{stop.error instanceof ApiError ? stop.error.message : 'Could not stop the run.'}</DangerText>}
            </DialogContent>
            <DialogActions>
              <DialogTrigger disableButtonEnhancement>
                <Button appearance="secondary">Keep running</Button>
              </DialogTrigger>
              <Button className={cs.stop} icon={<StopRegular />} disabled={stop.isPending} onClick={() => stop.mutate()}>
                Stop the run
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </Card>
  );
}
