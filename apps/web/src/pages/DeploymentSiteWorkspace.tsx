import { Fragment, useEffect, useRef, useState } from 'react';
import { HandsetInstallCard } from './site/siteHandsets';
import { rowIdsFromSelectParam, rowsToTick } from '../lib/deploySelect';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link as RouterLink, useParams, useSearchParams } from 'react-router';
import {
  Badge,
  Button,
  Card,
  Checkbox,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Field,
  Link,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  Tab,
  TabList,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
  Text,
  makeStyles,
  shorthands,
  tokens,
  mergeClasses,
} from '@fluentui/react-components';
import { Dialog } from '../components/AppDialog';
import { ArrowLeftRegular, CheckmarkCircleRegular, WarningRegular } from '@fluentui/react-icons';
import {
  DEPLOYMENT_SHEETS,
  E911_DEPLOY_OBJECT_TYPES,
  DRIFT_ACCEPTABLE,
  groupDeploymentRows,
  heldBackItems,
  isRunActive,
  runMessage,
  runsSignature,
  runsToShow,
  runStage,
  runStatusLabel,
  verificationHeadline,
  verificationOutcome,
  VERIFY_STALE_MS,
  type HeldBackItem,
  type DeploymentGroupBy,
  type DeploymentPreviewRow,
  type DeploymentSiteRollup,
  type DeploymentVerification,
  type DriftRow,
  type FileRow,
  type SiteDriftSummary,
} from '@tvmf/shared';
import { api, apiDownload, ApiError } from '../api';
import { useAuth } from '../auth';
import { DataTable } from '../components/DataTable';
import { Page } from '../components/Page';
import { LoadError, NoTenant, useRecordStyles } from '../components/records';
import { ListHeaderCell, useClientList } from '../components/listControls';
import { DangerText } from '../components/ui';
import { DeploymentRunBanners, HeldBackList } from '../components/DeploymentRunBanners';
import { DeploymentLivePanel } from '../components/DeploymentLivePanel';
import { useNotify } from '../hooks/useNotify';

const useLocalStyles = makeStyles({
  justifySpacebetween: { justifyContent: "space-between" },
  mt8: { marginTop: '8px' },
  colored: { color: "var(--colorPaletteRedForeground1)" },
  flexWrapGap6: { display: "flex", ...shorthands.gap('6px'), flexWrap: "wrap" },
  flexColGap4: { display: "flex", flexDirection: "column", ...shorthands.gap('4px') },
  maxW420PreWrap: { maxWidth: '420px', whiteSpace: "pre-wrap" },
});


const useStyles = makeStyles({
  row: { display: 'flex', ...shorthands.gap('8px'), flexWrap: 'wrap', alignItems: 'center' },
  mono: { fontFamily: 'ui-monospace, monospace' },
  commands: { fontFamily: 'ui-monospace, monospace', fontSize: '12px', whiteSpace: 'pre-wrap', margin: 0 },
  // A Fluent `Badge` is a fixed-height pill meant for a short single-line
  // label - forcing one to wrap a full warning sentence (as this used to)
  // gave it more text than its fixed height has room for, so the wrapped
  // line(s) overflowed on top of whatever sat below it instead of pushing it
  // down, reading as garbled/overlapping text. This is a plain flex row
  // instead, which grows with its content like any other block element.
  warningRow: {
    display: 'flex',
    alignItems: 'flex-start',
    ...shorthands.gap('4px'),
    ...shorthands.borderRadius('4px'),
    ...shorthands.padding('2px', '6px'),
    marginTop: '4px',
    color: tokens.colorPaletteYellowForeground1,
    backgroundColor: tokens.colorPaletteYellowBackground2,
    fontSize: '12px',
    lineHeight: '16px',
  },
  warningIcon: { flexShrink: 0, marginTop: '2px' },
  // Same amber treatment as warningRow, but full-width and a touch roomier -
  // this is the "you're about to act on the whole site" notice, not a
  // per-row data problem, so it sits above the table rather than inside a cell.
  wholeSiteBanner: {
    display: 'flex',
    alignItems: 'center',
    ...shorthands.gap('8px'),
    ...shorthands.borderRadius('4px'),
    ...shorthands.padding('8px', '12px'),
    color: tokens.colorPaletteYellowForeground1,
    backgroundColor: tokens.colorPaletteYellowBackground2,
    ...shorthands.border('1px', 'solid', tokens.colorPaletteYellowBorder1),
  },
  groupHeaderCell: {
    backgroundColor: tokens.colorNeutralBackground3,
    color: tokens.colorBrandForeground1,
    fontWeight: tokens.fontWeightSemibold,
    fontSize: tokens.fontSizeBase200,
    textTransform: 'uppercase',
    letterSpacing: '.02em',
  },
  autoIncludedTag: {
    display: 'inline-block',
    marginLeft: '6px',
  },
  // Run History's version sits below the summary badges (a block element
  // breaks the line already) rather than beside inline text, so it wants
  // vertical breathing room instead of autoIncludedTag's horizontal gap.
  autoIncludedNote: {
    display: 'inline-block',
    marginTop: '4px',
  },
  verifyList: { margin: '4px 0 0', paddingLeft: '16px', fontSize: '12px', lineHeight: '16px' },
  // What callers will meet once a call queue or auto attendant is deployed: the first thing in its row, above the script.
  plainList: { margin: 0, paddingLeft: '16px', fontSize: tokens.fontSizeBase300, lineHeight: tokens.lineHeightBase300 },
  hangUpLine: { color: tokens.colorPaletteRedForeground1, fontWeight: tokens.fontWeightSemibold },
  // The run's own list of what it held back, above its change audit.
  heldBack: {
    display: 'flex',
    flexDirection: 'column',
    ...shorthands.gap('4px'),
    ...shorthands.borderRadius('4px'),
    ...shorthands.padding('8px', '12px'),
    backgroundColor: tokens.colorPaletteYellowBackground1,
    ...shorthands.border('1px', 'solid', tokens.colorPaletteYellowBorder1),
  },
  verifyDetail: { margin: 0, paddingLeft: '16px', color: tokens.colorNeutralForeground2 },
  verifyNote: { marginTop: '4px', color: tokens.colorNeutralForeground3 },
});

interface Connection {
  id: string;
  status: string;
}
interface TenantRow {
  id: string;
  teams_read_only: boolean;
}
interface Deployment {
  id: string;
  mode: string;
  status: string;
  scope: { siteId?: string; autoIncludedRowIds?: string[] } | null;
  summary: Record<string, number>;
  /** post-deploy live re-check (live runs only) - see apps/worker/src/deployment-verify.ts */
  verification: DeploymentVerification | null;
  /** scheduled cutover: when a queued live run starts; null = at once */
  run_at: string | null;
  finished_at: string | null;
  /** how many changes have gone out so far, while it is running */
  changes_done?: number;
  /** Stop was pressed (migration 0112), and by whom */
  stop_requested_at?: string | null;
  stopped_by_name?: string | null;
  created_by: string;
  created_at: string;
}
interface Change {
  id: string;
  seq: number;
  cmdlet: string;
  object_type: string;
  result: string;
  message: string | null;
  parameters?: Record<string, unknown>;
}

/**
 * A run's own `status` only says whether the run finished, not whether every change in it went out. The badge names failures and
 * anything not deployed (runStatusLabel), so a run with either never reads as a clean "completed" at a glance.
 */
function runStatusBadge(d: Deployment): { label: string; color: 'success' | 'danger' | 'warning' | 'informative'; icon?: boolean } {
  const { label, tone } = runStatusLabel(d);
  return { label, color: tone, icon: tone === 'danger' || tone === 'warning' };
}

const VERIFY_OBJECT_LABEL: Record<string, string> = { user: 'User', cap: 'Common Area Phone', resource_account: 'Resource Account', call_queue: 'Call Queue', auto_attendant: 'Auto Attendant' };

/**
 * The Run history's answer to "did it land?" for a live run: the one-line
 * verdict, then each person/account that still differs from the design and
 * what differs. Collapsed past a few rows so a big site stays readable.
 */
function VerificationCell({ v }: { v: DeploymentVerification }) {
  const cs = useStyles();
  const [showAll, setShowAll] = useState(false);
  if (v.status === 'pending' && Date.now() - new Date(v.startedAt).getTime() > VERIFY_STALE_MS) {
    return <Text size={200}>Not verified - the re-check didn't finish. Run Validate against tenant to check.</Text>;
  }
  const headline = verificationHeadline(v);
  if (v.status === 'pending') {
    return (
      <span className={cs.row}>
        <Spinner size="extra-tiny" /> <Text size={200}>{headline}</Text>
      </span>
    );
  }
  if (v.status !== 'verified') {
    return (
      <Text size={200} style={{ color: v.status === 'failed' ? tokens.colorPaletteRedForeground1 : undefined }}>
        {headline}
      </Text>
    );
  }
  const differ = v.differing.length;
  // Only "Verified" when everything checked matches: anything else is amber "Differs", or not verified at all.
  const outcome = verificationOutcome(v);
  const shown = showAll ? v.differing : v.differing.slice(0, 3);
  return (
    <div>
      <Badge
        appearance="tint"
        color={outcome === 'matches' ? 'success' : outcome === 'differs' ? 'warning' : 'informative'}
        icon={outcome === 'matches' ? <CheckmarkCircleRegular /> : <WarningRegular />}
        title={`Re-read from Teams ${new Date(v.checkedAt).toLocaleString()}`}
      >
        {headline}
      </Badge>
      {shown.length > 0 && (
        <ul className={cs.verifyList}>
          {shown.map((r) => (
            <li key={r.objectId}>
              <span className={cs.mono}>{r.upn}</span> <Text size={100}>({VERIFY_OBJECT_LABEL[r.objectType] ?? r.objectType})</Text>
              <ul className={cs.verifyDetail}>
                {r.differences.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      {differ > 3 && (
        <Link onClick={() => setShowAll((x) => !x)}>{showAll ? 'Show fewer' : `Show all ${differ}`}</Link>
      )}
      {differ > 0 && (
        <Text size={100} block className={cs.verifyNote}>
          Teams can take a few minutes to show a change - if these look right, run Validate against tenant later to re-check.
        </Text>
      )}
      {(v.notChecked > 0 || v.unverifiableSettings > 0) && (
        <Text size={100} block className={cs.verifyNote}>
          {v.notChecked > 0 && `${v.notChecked} more changed account(s) not re-checked (limit per run). `}
          {v.unverifiableSettings > 0 &&
            `${v.unverifiableSettings} call forwarding / delegate change(s) can't be read back from Teams, so aren't part of this check.`}
        </Text>
      )}
    </div>
  );
}

/** Result column badge for one deployment_changes row - 'failed' is the one that must never blend in with the rest. */
const RESULT_BADGE_COLOR: Record<string, 'success' | 'danger' | 'informative' | 'subtle'> = {
  applied: 'success',
  failed: 'danger',
  whatif: 'informative',
  skipped: 'subtle',
};

const OBJECT_TYPE_LABEL: Record<DeploymentPreviewRow['objectType'], string> = {
  user: 'User',
  cap: 'Common Area Phone',
  resource_account: 'Resource Account',
  call_queue: 'Call Queue',
  auto_attendant: 'Auto Attendant',
  shared_calling_policy: 'Shared Calling Policy',
  emergency_calling_policy: 'Emergency Calling Policy',
  emergency_call_routing_policy: 'Emergency Call Routing Policy',
  civic_address: 'Emergency Address',
  lis_location: 'Emergency Place',
  lis_subnet: 'Emergency Subnet',
  lis_wireless_access_point: 'Emergency Wi-Fi Access Point',
  lis_switch: 'Emergency Switch',
  lis_port: 'Emergency Switch Port',
  trusted_ip: 'Trusted IP Address',
};

/** Display/group order for the Planned changes table - matches the worker's own deployment order (users/caps first, auto attendants last), so the grouping doubles as a hint at what runs before what. */
const GROUP_ORDER: DeploymentPreviewRow['objectType'][] = ['emergency_calling_policy', 'emergency_call_routing_policy', 'civic_address', 'lis_location', 'lis_subnet', 'lis_wireless_access_point', 'lis_switch', 'lis_port', 'trusted_ip', 'shared_calling_policy', 'user', 'cap', 'resource_account', 'call_queue', 'auto_attendant'];

const GROUP_BY_KEY = 'tvmf.deployment.groupBy';

const DIFFERENCE_TEXT_MAX = 160;
/** A drifted row's settings, with the design's value and Teams' value, so an engineer can judge it before accepting or putting back. */
function DriftDifferences({ row }: { row: DriftRow }) {
  const items = row.differences ?? [];
  const value = (v: string) => (
    <Text size={200} title={v.length > DIFFERENCE_TEXT_MAX ? v : undefined} style={{ overflowWrap: 'anywhere' }}>
      {v.length > DIFFERENCE_TEXT_MAX ? `${v.slice(0, DIFFERENCE_TEXT_MAX)}…` : v}
    </Text>
  );
  if (!items.length) {
    return (
      <Text size={200}>
        Voxshift would send {row.cmdlets.join(', ') || 'a command'}, but can't name the setting. Check the command on Planned changes before accepting or putting this back.
      </Text>
    );
  }
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(120px, 1fr) minmax(0, 1.2fr) minmax(0, 1.2fr)', columnGap: 12, rowGap: 4 }}>
        <Text size={100} weight="semibold">Setting</Text>
        <Text size={100} weight="semibold">In the design</Text>
        <Text size={100} weight="semibold">In Teams</Text>
        {items.map((d) => (
          <Fragment key={d.setting}>
            <Text size={200} weight="semibold">{d.setting}</Text>
            {value(d.design)}
            {value(d.teams)}
          </Fragment>
        ))}
      </div>
      <Text size={100}>Put back runs {row.cmdlets.join(', ')}.</Text>
    </div>
  );
}

export function DeploymentSiteWorkspace() {
  const ls = useLocalStyles();
  const cs = useStyles();
  const s = useRecordStyles();
  const { siteId = '' } = useParams();
  const { activeTenantId: tid, can } = useAuth();
  const qc = useQueryClient();
  const notify = useNotify();
  const base = `/t/${tid}/deployments`;
  const canDryRun = can('deployment:dryrun');
  const canExecute = can('deployment:execute');

  const [searchParams, setSearchParams] = useSearchParams();
  const [tab, setTab] = useState<'changes' | 'drift' | 'history' | 'handsets'>(() => {
    const t = searchParams.get('tab');
    return t === 'drift' || t === 'handsets' ? t : 'changes';
  });
  const [driftMessage, setDriftMessage] = useState<string | null>(null);
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(new Set());
  // How the planned changes are grouped: by what they are, or by migration wave. Remembered per browser; the page works without it.
  const [groupBy, setGroupByState] = useState<DeploymentGroupBy>(() => {
    try {
      return localStorage.getItem(GROUP_BY_KEY) === 'wave' ? 'wave' : 'type';
    } catch {
      return 'type';
    }
  });
  const setGroupBy = (g: DeploymentGroupBy) => {
    setGroupByState(g);
    try {
      localStorage.setItem(GROUP_BY_KEY, g);
    } catch {
      /* private window or blocked storage: the choice just is not remembered */
    }
  };
  const [selectedDeployment, setSelectedDeployment] = useState<string | null>(null);
  const [generatedFile, setGeneratedFile] = useState<FileRow | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  // Only the live-execute path gets a confirm gate - a What-If run never
  // touches the tenant, so accidentally running it on the whole site instead
  // of a selection has no real consequence beyond a bigger preview.
  const [confirmWholeSiteDeploy, setConfirmWholeSiteDeploy] = useState(false);

  const rollup = useQuery({
    queryKey: ['deployment-summary', tid],
    enabled: !!tid,
    queryFn: () => api<DeploymentSiteRollup[]>(`${base}/summary`),
  });

  const tenants = useQuery({ queryKey: ['tenants'], queryFn: () => api<TenantRow[]>('/tenants') });
  const teamsReadOnly = tenants.data?.find((t) => t.id === tid)?.teams_read_only ?? false;

  const connections = useQuery({
    queryKey: ['connections', tid],
    enabled: !!tid,
    refetchInterval: 4000,
    queryFn: () => api<Connection[]>(`${base}/connections`),
  });
  const activeConn = connections.data?.find((c) => c.status === 'active');

  const preview = useQuery({
    queryKey: ['deployment-preview', tid, siteId],
    enabled: !!tid && !!siteId,
    queryFn: () =>
      api<DeploymentPreviewRow[]>(
        `${base}/preview?siteId=${siteId}&sheets=${DEPLOYMENT_SHEETS.join(',')}`,
      ),
  });

  // Arriving from Design & Build's "Deploy with what it needs": tick the voice app and the rows it needs (?select=) once the list of
  // changes has loaded, then drop the parameter so a reload doesn't tick them again.
  const wantedRowIds = useRef<string[] | null>(null);
  if (wantedRowIds.current === null) wantedRowIds.current = rowIdsFromSelectParam(searchParams.get('select'));
  useEffect(() => {
    const wanted = wantedRowIds.current;
    if (!wanted?.length || !preview.data) return;
    wantedRowIds.current = [];
    const tick = rowsToTick(wanted, preview.data.filter((r) => r.activity !== 'deploying' && r.activity !== 'checking'));
    if (tick.length) setSelectedRowIds(new Set(tick));
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('select');
        return next;
      },
      { replace: true },
    );
  }, [preview.data, setSearchParams]);

  const deployments = useQuery({
    queryKey: ['deployments', tid, siteId],
    enabled: !!tid && !!siteId,
    // Always, on every tab: this is what tells the page a run has started, moved on or finished.
    refetchInterval: 4000,
    queryFn: () => api<Deployment[]>(`${base}?siteId=${siteId}`),
  });
  const siteDeployments = deployments.data ?? [];

  // The Live window: opens by itself when a run starts on this site (unless closed for that run), or from Run history for any run.
  const [liveRunId, setLiveRunId] = useState<string | null>(null);
  const closedLive = useRef<Set<string>>(new Set());
  const runningRunId = siteDeployments.find((d) => d.status === 'running')?.id ?? null;
  useEffect(() => {
    if (runningRunId && !closedLive.current.has(runningRunId)) setLiveRunId(runningRunId);
  }, [runningRunId]);
  const liveRunGoing = siteDeployments.some((d) => d.mode === 'execute' && ['starting', 'running'].includes(runStage(d)));

  // When a run moves on a stage the planned changes and the site's counts are out of date, so read them again without being asked.
  const signature = runsSignature(siteDeployments);
  const lastSignature = useRef<string | null>(null);
  const wasActive = useRef<Set<string>>(new Set());
  const [dismissedRuns, setDismissedRuns] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!deployments.data) return;
    const changed = lastSignature.current !== null && lastSignature.current !== signature;
    lastSignature.current = signature;
    // A run that finishes while the page is open gets a message too, in case the top of the page is scrolled out of view.
    for (const d of deployments.data) {
      if (isRunActive(d)) wasActive.current.add(d.id);
      else if (wasActive.current.delete(d.id)) {
        const m = runMessage(d);
        notify(m.title, { body: m.detail, intent: m.tone === 'error' ? 'error' : m.tone === 'warning' ? 'warning' : m.tone === 'info' ? 'info' : 'success' });
      }
    }
    if (!changed) return;
    qc.invalidateQueries({ queryKey: ['deployment-preview', tid, siteId] });
    qc.invalidateQueries({ queryKey: ['deployment-summary', tid] });
    qc.invalidateQueries({ queryKey: ['deployment-drift', tid, siteId] });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the runs move on, not whenever notify is re-created
  }, [signature, deployments.data]);

  // Worked out fresh when the tab opens (and saved, so the site list's count follows).
  const drift = useQuery({
    queryKey: ['deployment-drift', tid, siteId],
    enabled: !!tid && !!siteId && tab === 'drift',
    queryFn: () => api<SiteDriftSummary>(`${base}/drift?siteId=${siteId}`),
  });

  const acceptDrift = useMutation({
    mutationFn: (r: DriftRow) =>
      api<{ remaining: string[] }>(`/t/${tid}/build/drift/accept`, {
        method: 'POST',
        body: JSON.stringify({ object_type: r.objectType, row_id: r.rowId }),
      }),
    onSuccess: (res, r) => {
      setDriftMessage(
        res.remaining.length
          ? `${r.name}: the design now has what Teams has for calling settings and voicemail. Still different: ${res.remaining.join(', ')} - change it in Design & Build, or put it back.`
          : `${r.name}: the design now matches Teams.`,
      );
      qc.invalidateQueries({ queryKey: ['deployment-drift', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['deployment-preview', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['deployment-summary', tid] });
    },
    onError: (e) => setDriftMessage(e instanceof ApiError ? e.message : 'Could not take the change into the design.'),
  });
  /** Take back a rejected number change: it asks again on Validation issues, and a deployment applies the designed number unless it is rejected again. */
  const undoKept = useMutation({
    mutationFn: (r: DriftRow) => api(`/t/${tid}/build/${r.objectType === 'cap' ? 'caps' : 'users'}/${r.rowId}/number-decision`, { method: 'POST', body: JSON.stringify({ decision: 'reset' }) }),
    onSuccess: (_, r) => {
      setDriftMessage(`${r.name}: the number change will be asked about again on Validation issues in Design & Build.`);
      qc.invalidateQueries({ queryKey: ['deployment-drift', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['deployment-preview', tid, siteId] });
    },
    onError: (e) => setDriftMessage(e instanceof ApiError ? e.message : 'Could not undo the rejection.'),
  });
  /** Put back: tick the rows on Planned changes, where they deploy through the normal What-If and Deploy. */
  const putBack = (ids: string[]) => {
    setSelectedRowIds(new Set(ids));
    setTab('changes');
  };

  const changes = useQuery({
    queryKey: ['changes', tid, selectedDeployment],
    enabled: !!tid && !!selectedDeployment,
    queryFn: () => api<Change[]>(`${base}/${selectedDeployment}/changes`),
  });
  // The finished run at the top of the page, when it held something back: its changes say what and why, listed on its banner.
  const bannerRun = runsToShow(siteDeployments, dismissedRuns).find((d) => !isRunActive(d) && (d.summary?.skipped ?? 0) > 0);
  const bannerChanges = useQuery({
    queryKey: ['changes', tid, bannerRun?.id ?? null],
    enabled: !!tid && !!bannerRun,
    queryFn: () => api<Change[]>(`${base}/${bannerRun!.id}/changes`),
  });
  const bannerHeldBack = new Map<string, HeldBackItem[]>(bannerRun && bannerChanges.data ? [[bannerRun.id, heldBackItems(bannerChanges.data)]] : []);
  // Auto attendants the next live run would send that hang up on every call in business hours: Deploy asks first, naming them.
  const [expandedScripts, setExpandedScripts] = useState<Set<string>>(new Set());
  const [confirmHangUp, setConfirmHangUp] = useState(false);

  const sheetsFor = (rowIds: Set<string> | undefined) => {
    if (!rowIds || rowIds.size === 0) return [...DEPLOYMENT_SHEETS];
    const selectedTypes = new Set(
      (preview.data ?? []).filter((r) => rowIds.has(r.rowId)).map((r) => r.objectType),
    );
    const sheets: string[] = [];
    if ((E911_DEPLOY_OBJECT_TYPES as readonly string[]).some((t) => selectedTypes.has(t as never))) sheets.push('emergency');
    if (selectedTypes.has('user')) sheets.push('users');
    if (selectedTypes.has('cap')) sheets.push('caps');
    if (selectedTypes.has('resource_account')) sheets.push('resource_accounts');
    if (selectedTypes.has('shared_calling_policy')) sheets.push('shared_calling_policies');
    if (selectedTypes.has('call_queue')) sheets.push('call_queues');
    if (selectedTypes.has('auto_attendant')) sheets.push('auto_attendants');
    return sheets;
  };

  // Only meaningful once something is selected - previews with exactly that
  // rowIds subset, so `autoIncluded` reflects "if this selection deploys
  // right now, these extra rows get pulled in" - the same expansion
  // DeploymentService.expandScopeWithDependencies applies when a real run
  // goes out. `preview` above never restricts rowIds (it always shows the
  // whole site), so on its own it can never produce this signal.
  const selectedRowIdsList = [...selectedRowIds].sort();
  const dependencyPreview = useQuery({
    queryKey: ['deployment-dependency-preview', tid, siteId, selectedRowIdsList.join(',')],
    enabled: !!tid && !!siteId && selectedRowIdsList.length > 0,
    queryFn: () =>
      api<DeploymentPreviewRow[]>(
        `${base}/preview?siteId=${siteId}&sheets=${sheetsFor(selectedRowIds).join(',')}&rowIds=${selectedRowIdsList.join(',')}`,
      ),
  });
  const autoIncludedRowIds = new Set((dependencyPreview.data ?? []).filter((r) => r.autoIncluded).map((r) => r.rowId));

  const run = useMutation({
    mutationFn: ({ mode, everyone, runAt }: { mode: 'dry_run' | 'execute'; everyone: boolean; runAt?: string }) =>
      api(base, {
        method: 'POST',
        body: JSON.stringify({
          connectionId: activeConn?.id,
          mode,
          scope: {
            siteId,
            sheets: everyone ? [...DEPLOYMENT_SHEETS] : sheetsFor(selectedRowIds),
            rowIds: everyone ? undefined : [...selectedRowIds],
          },
          ...(runAt ? { runAt } : {}),
        }),
      }),
    onSuccess: () => {
      setSelectedRowIds(new Set());
      qc.invalidateQueries({ queryKey: ['deployments', tid] });
      qc.invalidateQueries({ queryKey: ['deployment-preview', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['deployment-summary', tid] });
    },
  });

  // Scheduled cutover: pick a start time inside the change window; the run waits on this sign-in, which the worker keeps alive.
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleAt, setScheduleAt] = useState('');
  const cancelRun = useMutation({
    mutationFn: (id: string) => api(`${base}/${id}/cancel`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['deployments', tid] }),
  });

  const generateDoc = useMutation({
    mutationFn: () =>
      api<FileRow>(`${base}/sites/${siteId}/generate-document`, {
        method: 'POST',
        body: JSON.stringify({ rowIds: selectedRowIds.size ? [...selectedRowIds] : undefined }),
      }),
    onSuccess: (file) => setGeneratedFile(file),
  });

  // Sort and filters on the page's lists. Each holds every row already, so they work here in the browser, with the same headings
  // and chips as the server-paged lists elsewhere (components/listControls.tsx).
  const planList = useClientList(preview.data ?? [], {
    upn: { label: 'UPN', value: (r) => r.upn, filter: 'text' },
    type: { label: 'Type', value: (r) => OBJECT_TYPE_LABEL[r.objectType], filter: 'choice' },
    commands: { label: 'Commands', value: () => null, sortable: false },
  });
  const driftList = useClientList(drift.data?.rows ?? [], {
    name: { label: 'Name', value: (r) => r.name, filter: 'text' },
    type: { label: 'Type', value: (r) => OBJECT_TYPE_LABEL[r.objectType], filter: 'choice' },
    differs: { label: 'What differs', value: () => null, sortable: false },
    lastDeployed: { label: 'Last deployed', value: (r) => r.lastDeployedAt ?? null },
    actions: { label: 'Actions', value: () => null, sortable: false },
  });
  const runList = useClientList(deployments.data ?? [], {
    created: { label: 'Created', value: (d) => d.created_at },
    mode: { label: 'Mode', value: (d) => d.mode, filter: 'choice' },
    status: { label: 'Status', value: (d) => runStatusBadge(d).label, filter: 'choice' },
    summary: { label: 'Summary', value: () => null, sortable: false },
    verification: { label: 'Verification', value: () => null, sortable: false },
  });
  const changeList = useClientList(changes.data ?? [], {
    seq: { label: '#', value: (c) => c.seq },
    object: { label: 'Object', value: (c) => c.object_type, filter: 'choice' },
    cmdlet: { label: 'Cmdlet', value: (c) => c.cmdlet, filter: 'choice' },
    result: { label: 'Result', value: (c) => c.result, filter: 'choice' },
    detail: { label: 'Detail', value: (c) => c.message, filter: 'text', sortable: false },
  });

  if (!tid) return <NoTenant />;
  if (rollup.isLoading) return <Spinner label="Loading site…" />;
  if (rollup.isError) return <LoadError message={(rollup.error as Error).message} />;

  const site = rollup.data?.find((r) => r.id === siteId);
  if (!site) return <LoadError message="Site not found." />;

  const rows = preview.data ?? [];
  // A project site whose Site Data isn't accepted yet: deploying now builds from data that may still change.
  const siteDataNotAccepted = site.siteMode === 'project' && site.siteDataReview.status !== 'accepted';
  // Rows just sent to Teams can't be selected until they have been read back: sending them again would repeat every change.
  const isSettling = (r: DeploymentPreviewRow) => r.activity === 'deploying' || r.activity === 'checking';
  const selectable = rows.filter((r) => !isSettling(r));
  const anySettling = selectable.length < rows.length;
  const toggleRow = (rowId: string) =>
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  // The heading's tick box ticks the rows shown (all of them, unless a filter is on); rows hidden by a filter keep their ticks.
  const shownSelectable = planList.shown.filter((r) => !isSettling(r));
  const allShownTicked = shownSelectable.length > 0 && shownSelectable.every((r) => selectedRowIds.has(r.rowId));
  const toggleAll = () =>
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      for (const r of shownSelectable) {
        if (allShownTicked) next.delete(r.rowId);
        else next.add(r.rowId);
      }
      return next;
    });
  /** Ticks a whole group (a wave, or an object type); unticks it when every row in it is already ticked. */
  const toggleGroup = (ids: string[]) =>
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      const all = ids.every((id) => next.has(id));
      for (const id of ids) {
        if (all) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  // The groups the table shows, in order: object types in deployment order, or waves in name order (rows keep their type order inside a wave).
  const groups = groupDeploymentRows(planList.shown, groupBy, GROUP_ORDER, OBJECT_TYPE_LABEL);
  // What the next live run would send, when it would hang up on every call (a row held back sends nothing, so isn't asked about).
  const hangUpNames = rows
    .filter((r) => r.hangsUpOnEveryCall && !r.skipReasons?.length && (selectedRowIds.size === 0 || selectedRowIds.has(r.rowId)))
    .map((r) => r.upn);
  const hangUpList = hangUpNames.length > 1 ? `${hangUpNames.slice(0, -1).join(', ')} and ${hangUpNames[hangUpNames.length - 1]}` : (hangUpNames[0] ?? '');
  const hangUpWarning = hangUpNames.length > 0 && (
    <div className={cs.wholeSiteBanner}>
      <WarningRegular />
      <Text size={200}>
        <b>{hangUpList}</b> {hangUpNames.length === 1 ? 'hangs' : 'hang'} up on every call in business hours: callers hear the greeting, if there is one, and are
        cut off. Check the call flow in Design &amp; Build unless that is what the customer wants.
      </Text>
    </div>
  );
  const toggleScript = (rowId: string) =>
    setExpandedScripts((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });

  return (
    <Page
      title={site.name || site.sitecode}
      subtitle={`Deployment · ${site.sitecode}`}
      actions={
        <RouterLink to="/deployment">
          <Button appearance="subtle" icon={<ArrowLeftRegular />}>
            All sites
          </Button>
        </RouterLink>
      }
    >
      <div className={s.summary}>
        <Text size={200}>
          Users: <b>{site.counts.users}</b>
        </Text>
        <Text size={200}>
          CAPs: <b>{site.counts.caps}</b>
        </Text>
        <Text size={200}>
          Resource accounts: <b>{site.counts.resourceAccounts}</b>
        </Text>
        {teamsReadOnly && (
          <Badge appearance="tint" color="warning" title="Live changes are disabled for this customer - every run is forced to dry-run.">
            Read-only tenant
          </Badge>
        )}
        {!activeConn && (
          <Text size={200} className={s.muted}>
            No active tenant connection — planned changes still preview below; What-If/Execute need a connection
            from the Deployment landing page.
          </Text>
        )}
      </div>

      {siteDataNotAccepted && <SiteDataNotAcceptedBar siteId={site.id} status={site.siteDataReview.status} />}

      <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as typeof tab)}>
        <Tab value="changes">Planned changes</Tab>
        <Tab value="drift">Drift{site.drift?.drifted ? ` (${site.drift.drifted})` : ''}</Tab>
        <Tab value="history">Run history</Tab>
        <Tab value="handsets">Handsets</Tab>
      </TabList>

      <DeploymentRunBanners
        runs={siteDeployments}
        heldBack={bannerHeldBack}
        typeLabel={(t) => OBJECT_TYPE_LABEL[t as DeploymentPreviewRow['objectType']] ?? t}
        dismissed={dismissedRuns}
        onDismiss={(id) => setDismissedRuns((prev) => new Set(prev).add(id))}
        onOpen={(id) => {
          setTab('history');
          setSelectedDeployment(id);
        }}
      />

      {liveRunId && (
        <DeploymentLivePanel
          key={liveRunId}
          base={base}
          deploymentId={liveRunId}
          onClose={() => {
            closedLive.current.add(liveRunId);
            setLiveRunId(null);
          }}
        />
      )}

      {tab === 'changes' && (
        <Card className={s.card}>
          <div className={mergeClasses(cs.row, ls.justifySpacebetween)}>
            <div className={cs.row}>
              <Text weight="semibold" size={400}>
                Planned changes <span className={s.muted}>({rows.length})</span>
              </Text>
              <Text size={200} className={s.muted}>
                Group by
              </Text>
              <Button size="small" appearance={groupBy === 'type' ? 'primary' : 'secondary'} aria-pressed={groupBy === 'type'} onClick={() => setGroupBy('type')}>
                Object type
              </Button>
              <Button size="small" appearance={groupBy === 'wave' ? 'primary' : 'secondary'} aria-pressed={groupBy === 'wave'} onClick={() => setGroupBy('wave')}>
                Wave
              </Button>
            </div>
            <div className={cs.row}>
              <Button
                disabled={!activeConn || !canDryRun || run.isPending}
                onClick={() => run.mutate({ mode: 'dry_run', everyone: selectedRowIds.size === 0 })}
              >
                {selectedRowIds.size > 0 ? `What-If selected (${selectedRowIds.size})` : 'What-If everything'}
              </Button>
              <Button
                appearance="primary"
                disabled={!activeConn || !canExecute || teamsReadOnly || run.isPending || liveRunGoing || (selectedRowIds.size === 0 && anySettling)}
                title={
                  teamsReadOnly
                    ? 'This customer tenant is read-only - live changes are disabled.'
                    : liveRunGoing
                      ? 'A live deployment is running on this site. Wait for it to finish.'
                      : selectedRowIds.size === 0 && anySettling
                        ? 'Some rows are still being checked in Teams. Wait for the check, or select the rows you want to deploy.'
                        : undefined
                }
                onClick={() => {
                  if (selectedRowIds.size === 0) setConfirmWholeSiteDeploy(true);
                  else if (hangUpNames.length > 0) setConfirmHangUp(true);
                  else run.mutate({ mode: 'execute', everyone: false });
                }}
              >
                {run.isPending ? 'Starting…' : selectedRowIds.size > 0 ? `Deploy selected (${selectedRowIds.size})` : 'Deploy everything'}
              </Button>
              <Button
                disabled={!activeConn || !canExecute || teamsReadOnly || run.isPending || liveRunGoing}
                title="Start the live run at a set time, inside the change window"
                onClick={() => setScheduleOpen(true)}
              >
                Schedule…
              </Button>
              <Button disabled={!canDryRun || generateDoc.isPending} onClick={() => generateDoc.mutate()}>
                {generateDoc.isPending ? 'Generating…' : 'Generate change document'}
              </Button>
            </div>
          </div>
          <Text size={200} className={s.muted}>
            Only rows with something to change are shown — a row disappears once it matches the tenant. Voicemail
            settings are only checked against live Teams data for a UPN after a targeted "Validate against tenant"
            check has run for it — until then that command always re-runs when a target is set. What-If mode runs
            every check but sends nothing to Microsoft Teams — cmdlets are rendered to a script instead. Select rows
            below to act on just those.
          </Text>
          {run.isError && !scheduleOpen && <DangerText>{run.error instanceof ApiError ? run.error.message : 'Could not start the run.'}</DangerText>}
          {selectedRowIds.size === 0 && rows.length > 0 && (
            <div className={cs.wholeSiteBanner}>
              <WarningRegular />
              <Text size={200}>
                Nothing selected — What-If/Deploy will act on <b>all {rows.length} rows</b> (the whole site).
              </Text>
            </div>
          )}
          <Dialog open={confirmWholeSiteDeploy} onOpenChange={(_, d) => setConfirmWholeSiteDeploy(d.open)}>
            <DialogSurface>
              <DialogBody>
                <DialogTitle>Deploy the whole site?</DialogTitle>
                <DialogContent>
                  <Text block>
                    Nothing is selected, so this will run every planned change below live — <b>all {rows.length} rows</b>{' '}
                    across users, common area phones, resource accounts, call queues and auto attendants for{' '}
                    {site.name || site.sitecode}.
                  </Text>
                  <Text block className={ls.mt8}>
                    Select specific rows first if you meant to deploy only some of them.
                  </Text>
                  {siteDataNotAccepted && (
                    <Text block className={ls.mt8}>
                      <b>This site's Site Data hasn't been accepted yet.</b> Anything still changed there will need deploying again.
                    </Text>
                  )}
                  {hangUpWarning && <div className={ls.mt8}>{hangUpWarning}</div>}
                </DialogContent>
                <DialogActions>
                  <DialogTrigger disableButtonEnhancement>
                    <Button appearance="secondary">Cancel</Button>
                  </DialogTrigger>
                  <Button
                    appearance="primary"
                    disabled={run.isPending}
                    onClick={() => {
                      run.mutate({ mode: 'execute', everyone: true });
                      setConfirmWholeSiteDeploy(false);
                    }}
                  >
                    Deploy all {rows.length} rows
                  </Button>
                </DialogActions>
              </DialogBody>
            </DialogSurface>
          </Dialog>
          <Dialog open={confirmHangUp} onOpenChange={(_, d) => setConfirmHangUp(d.open)}>
            <DialogSurface>
              <DialogBody>
                <DialogTitle>Hang up on every call?</DialogTitle>
                <DialogContent>
                  {hangUpWarning}
                  <Text block className={ls.mt8}>
                    The plain-language lines on Planned changes show where each call goes. Deploy anyway only if this is the design the customer agreed.
                  </Text>
                </DialogContent>
                <DialogActions>
                  <DialogTrigger disableButtonEnhancement>
                    <Button appearance="secondary">Cancel</Button>
                  </DialogTrigger>
                  <Button
                    appearance="primary"
                    disabled={run.isPending}
                    onClick={() => {
                      run.mutate({ mode: 'execute', everyone: false });
                      setConfirmHangUp(false);
                    }}
                  >
                    Deploy anyway
                  </Button>
                </DialogActions>
              </DialogBody>
            </DialogSurface>
          </Dialog>
          <Dialog open={scheduleOpen} onOpenChange={(_, d) => setScheduleOpen(d.open)}>
            <DialogSurface>
              <DialogBody>
                <DialogTitle>Schedule the live run</DialogTitle>
                <DialogContent>
                  <Text block>
                    {selectedRowIds.size > 0 ? `The ${selectedRowIds.size} selected rows` : `All ${rows.length} rows`} deploy live at the time you choose, up to 24 hours
                    ahead, on your current sign-in to the customer tenant. Voxshift keeps that sign-in open until then; if it is lost (the
                    worker restarts), the run fails and you are emailed. You can cancel it on Run history until it starts.
                  </Text>
                  <Field label="Start at (your local time)" className={ls.mt8}>
                    <input type="datetime-local" value={scheduleAt} onChange={(e) => setScheduleAt(e.target.value)} />
                  </Field>
                  {hangUpWarning && <div className={ls.mt8}>{hangUpWarning}</div>}
                  {run.isError && <Text size={200} className={ls.colored} block>{run.error instanceof ApiError ? run.error.message : 'Could not schedule the run.'}</Text>}
                </DialogContent>
                <DialogActions>
                  <DialogTrigger disableButtonEnhancement>
                    <Button appearance="secondary">Cancel</Button>
                  </DialogTrigger>
                  <Button
                    appearance="primary"
                    disabled={!scheduleAt || run.isPending}
                    onClick={() =>
                      run.mutate(
                        { mode: 'execute', everyone: selectedRowIds.size === 0, runAt: new Date(scheduleAt).toISOString() },
                        { onSuccess: () => { setScheduleOpen(false); setScheduleAt(''); setTab('history'); } },
                      )
                    }
                  >
                    Schedule
                  </Button>
                </DialogActions>
              </DialogBody>
            </DialogSurface>
          </Dialog>
          {generateDoc.isError && (
            <Text size={200} className={ls.colored}>
              {generateDoc.error instanceof ApiError ? generateDoc.error.message : 'Could not generate the document'}
            </Text>
          )}
          {generatedFile && (
            <Text size={200}>
              Generated{' '}
              <Link
                onClick={() => apiDownload(`/t/${tid}/files/${generatedFile.id}/download`, generatedFile.filename)}
              >
                {generatedFile.filename}
              </Link>{' '}
              — also available from the Files browser.
            </Text>
          )}

          {preview.isLoading ? (
            <Spinner size="tiny" />
          ) : preview.isError ? (
            <LoadError message={(preview.error as Error).message} />
          ) : rows.length === 0 ? (
            <Text size={200} className={s.muted}>
              No changes are planned for this site right now.
            </Text>
          ) : (
            <>
            {planList.chips}
            {planList.shown.length === 0 && (
              <Text size={200} className={s.muted}>
                No planned changes match the filters.
              </Text>
            )}
            <DataTable size="small" minWidth={900} stickyHeader>
              <TableHeader>
                <TableRow>
                  <TableHeaderCell>
                    <Checkbox
                      checked={allShownTicked ? true : shownSelectable.some((r) => selectedRowIds.has(r.rowId)) ? 'mixed' : false}
                      disabled={shownSelectable.length === 0}
                      onChange={toggleAll}
                      aria-label={planList.filtering ? 'Select the rows shown' : 'Select all rows'}
                    />
                  </TableHeaderCell>
                  <ListHeaderCell {...planList.header('upn')}>UPN</ListHeaderCell>
                  <ListHeaderCell {...planList.header('type')}>Type</ListHeaderCell>
                  <ListHeaderCell {...planList.header('commands')}>Commands</ListHeaderCell>
                </TableRow>
              </TableHeader>
              <TableBody>
                {groups.flatMap((g) => {
                  const group = g.rows;
                  const ids = group.filter((r) => !isSettling(r)).map((r) => r.rowId);
                  const ticked = ids.filter((id) => selectedRowIds.has(id)).length;
                  return [
                    <TableRow key={`group-${g.key}`}>
                      <TableCell className={cs.groupHeaderCell}>
                        <Checkbox
                          checked={ids.length > 0 && ticked === ids.length ? true : ticked > 0 ? 'mixed' : false}
                          disabled={ids.length === 0}
                          onChange={() => toggleGroup(ids)}
                          aria-label={`Select all ${g.label}`}
                        />
                      </TableCell>
                      <TableCell colSpan={3} className={cs.groupHeaderCell}>
                        {g.label} · {group.length}
                      </TableCell>
                    </TableRow>,
                    ...group.map((r) => (
                      <TableRow key={r.rowId}>
                        <TableCell>
                          <Checkbox checked={selectedRowIds.has(r.rowId)} disabled={isSettling(r)} onChange={() => toggleRow(r.rowId)} />
                        </TableCell>
                        <TableCell>
                          {r.upn}
                          {isSettling(r) && (
                            <Badge
                              className={cs.autoIncludedTag}
                              appearance="tint"
                              color="brand"
                              title={
                                r.activity === 'deploying'
                                  ? 'A live deployment is sending this row to Teams now.'
                                  : 'Already sent to Teams. Voxshift is about to read it back, and until then the commands here are what it planned, not what is left to do.'
                              }
                            >
                              {r.activity === 'deploying' ? 'deploying now…' : 'checking Teams…'}
                            </Badge>
                          )}
                          {r.activity === 'unconfirmed' && (
                            <Badge
                              className={cs.autoIncludedTag}
                              appearance="tint"
                              color="warning"
                              title="Sent to Teams by a recent deployment, but not read back, so these commands may already be done. Run Validate against tenant on this site, or Discovery, before deploying it again."
                            >
                              sent, not confirmed
                            </Badge>
                          )}
                          {r.drift === 'drift' && (
                            <Badge
                              className={cs.autoIncludedTag}
                              appearance="tint"
                              color="warning"
                              title="Deployed, then changed in Teams: deploying it again puts the design back. To keep the change instead, use the Drift tab."
                            >
                              changed in Teams
                            </Badge>
                          )}
                          {autoIncludedRowIds.has(r.rowId) && (
                            <Badge
                              className={cs.autoIncludedTag}
                              appearance="filled"
                              color="brand"
                              title="Not selected directly - included automatically because a selected Call Queue/Auto Attendant references it."
                            >
                              included automatically
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell>{OBJECT_TYPE_LABEL[r.objectType]}</TableCell>
                        <TableCell>
                          {(r.skipReasons?.length ?? 0) > 0 ? (
                            <>
                              <Badge appearance="tint" color="informative" title="This row is left out of the deployment until the problem is fixed in Design & Build. The rest of the deployment goes ahead.">
                                not deployed
                              </Badge>
                              {r.skipReasons!.map((reason) => (
                                <div key={reason} className={cs.warningRow}>
                                  <WarningRegular className={cs.warningIcon} />
                                  <span>{reason}</span>
                                </div>
                              ))}
                              <RouterLink to={`/build/sites/${siteId}?tab=issues`}>Fix in Design &amp; Build</RouterLink>
                            </>
                          ) : (r.plain?.length ?? 0) > 0 ? (
                            <>
                              <ul className={cs.plainList}>
                                {r.plain!.map((line) => (
                                  <li key={line} className={r.hangsUpOnEveryCall && /^(Every call|All other times|Business hours):/.test(line) ? cs.hangUpLine : undefined}>
                                    {line}
                                  </li>
                                ))}
                              </ul>
                              {r.renderedCommands.length > 0 && (
                                <>
                                  <Link onClick={() => toggleScript(r.rowId)}>
                                    {expandedScripts.has(r.rowId) ? 'Hide PowerShell' : `Show PowerShell (${r.renderedCommands.length} command${r.renderedCommands.length === 1 ? '' : 's'})`}
                                  </Link>
                                  {expandedScripts.has(r.rowId) && <pre className={cs.commands}>{r.renderedCommands.join('\n')}</pre>}
                                </>
                              )}
                            </>
                          ) : (
                            r.renderedCommands.length > 0 && <pre className={cs.commands}>{r.renderedCommands.join('\n')}</pre>
                          )}
                          {r.warnings.map((w) => (
                            <div key={w} className={cs.warningRow}>
                              <WarningRegular className={cs.warningIcon} />
                              <span>{w}</span>
                            </div>
                          ))}
                        </TableCell>
                      </TableRow>
                    )),
                  ];
                })}
              </TableBody>
            </DataTable>
            </>
          )}
        </Card>
      )}

      {tab === 'drift' && (
        <Card className={s.card}>
          <Text weight="semibold" size={400}>
            Drift
          </Text>
          <Text size={200} className={s.muted}>
            Rows that were deployed and have not been edited since, but don't match what Discovery last read from Teams. This is usually
            someone changing them in Teams Admin Center or PowerShell, so check the values first, and run a Discovery sync for an up-to-date answer.
            Accept into design makes the design take the value shown for Teams. Put back selects the row on Planned changes,
            where What-If and Deploy apply the design again. A number change that was rejected on Validation issues is listed here as
            kept as in Teams: the design has one number and Teams another on purpose, and a deployment leaves it.
          </Text>
          {driftMessage && <Text size={200}>{driftMessage}</Text>}
          {drift.isLoading ? (
            <Spinner size="tiny" />
          ) : drift.isError ? (
            <LoadError message={(drift.error as Error).message} />
          ) : !drift.data || drift.data.rows.length === 0 ? (
            <Text size={200} className={s.muted}>
              Nothing has drifted: every deployed row still matches Teams as of the last sync.
            </Text>
          ) : (
            <>
              {drift.data.drifted > 0 && (
                <div className={cs.row}>
                  <Button
                    disabled={!canDryRun}
                    onClick={() => putBack(drift.data!.rows.filter((r) => r.state === 'drift').map((r) => r.rowId))}
                  >
                    Put back all ({drift.data.drifted})
                  </Button>
                </div>
              )}
              {driftList.chips}
              <DataTable size="small" minWidth={1040} stickyHeader>
                <TableHeader>
                  <TableRow>
                    <ListHeaderCell {...driftList.header('name')}>Name</ListHeaderCell>
                    <ListHeaderCell {...driftList.header('type')}>Type</ListHeaderCell>
                    <ListHeaderCell {...driftList.header('differs')}>What differs</ListHeaderCell>
                    <ListHeaderCell {...driftList.header('lastDeployed')}>Last deployed</ListHeaderCell>
                    <ListHeaderCell {...driftList.header('actions')}>Actions</ListHeaderCell>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {driftList.shown.map((r) => (
                    <TableRow key={r.rowId}>
                      <TableCell>
                        {r.name}
                        {r.state === 'kept' && (
                          <Badge className={cs.autoIncludedTag} appearance="tint" color="informative" title="The number change was rejected on Validation issues: a deployment leaves this number as it is in Teams.">
                            kept as in Teams
                          </Badge>
                        )}
                        {r.state === 'awaiting_sync' && (
                          <Badge className={cs.autoIncludedTag} appearance="tint" color="informative" title="Deployed since the last Discovery sync - run a sync to see whether it still differs.">
                            awaiting sync
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell>{OBJECT_TYPE_LABEL[r.objectType]}</TableCell>
                      <TableCell style={{ whiteSpace: 'normal', overflow: 'visible', textOverflow: 'clip', maxWidth: 'none', minWidth: 480 }}>
                        {r.state === 'kept' ? r.note : <DriftDifferences row={r} />}
                      </TableCell>
                      <TableCell>{r.lastDeployedAt ? new Date(r.lastDeployedAt).toLocaleString() : '—'}</TableCell>
                      <TableCell>
                        {r.state === 'kept' && can('build:write') && (
                          <Button size="small" disabled={undoKept.isPending} onClick={() => undoKept.mutate(r)} title="Ask about this number change again">
                            Undo rejection
                          </Button>
                        )}
                        {r.state === 'drift' && (
                          <div className={cs.row}>
                            {DRIFT_ACCEPTABLE[r.objectType] && can('build:write') && (
                              <Button size="small" disabled={acceptDrift.isPending} onClick={() => acceptDrift.mutate(r)}>
                                Accept into design
                              </Button>
                            )}
                            <Button size="small" disabled={!canDryRun} onClick={() => putBack([r.rowId])}>
                              Put back
                            </Button>
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </DataTable>
              <Text size={200} className={s.muted}>
                Compared with what Discovery last read from Teams{drift.data.lastSyncAt ? ` (full sync ${new Date(drift.data.lastSyncAt).toLocaleString()})` : ''}. Checked {new Date(drift.data.computedAt).toLocaleString()}.
              </Text>
            </>
          )}
        </Card>
      )}

      {tab === 'handsets' && <HandsetInstallCard base={`/t/${tid}/discovery`} siteId={siteId!} canEdit={can('discovery:sites:manage')} />}

      {tab === 'history' && (
        <>
          <Card className={s.card}>
            <Text weight="semibold" size={400}>
              Run history
            </Text>
            {rollbackError && <DangerText>{rollbackError}</DangerText>}
            {runList.chips}
            <DataTable size="small" minWidth={1000} stickyHeader>
              <TableHeader>
                <TableRow>
                  <ListHeaderCell {...runList.header('created')}>Created</ListHeaderCell>
                  <ListHeaderCell {...runList.header('mode')}>Mode</ListHeaderCell>
                  <ListHeaderCell {...runList.header('status')}>Status</ListHeaderCell>
                  <ListHeaderCell {...runList.header('summary')}>Summary</ListHeaderCell>
                  <ListHeaderCell {...runList.header('verification')}>Verification</ListHeaderCell>
                  <TableHeaderCell></TableHeaderCell>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runList.shown.map((d) => {
                  const badge = runStatusBadge(d);
                  return (
                  <TableRow key={d.id}>
                    <TableCell>{new Date(d.created_at).toLocaleString()}</TableCell>
                    <TableCell>{d.mode}</TableCell>
                    <TableCell>
                      <Badge appearance="tint" color={badge.color} icon={badge.icon ? <WarningRegular /> : undefined}>
                        {badge.label}
                      </Badge>
                      {d.status === 'queued' && d.run_at && (
                        <>
                          <Text size={200} block>
                            Starts {new Date(d.run_at).toLocaleString()}
                          </Text>
                          <Button size="small" appearance="subtle" disabled={cancelRun.isPending} onClick={() => cancelRun.mutate(d.id)}>
                            Cancel scheduled run
                          </Button>
                        </>
                      )}
                    </TableCell>
                    <TableCell>
                      {Object.keys(d.summary ?? {}).length ? (
                        <div className={ls.flexWrapGap6}>
                          {Object.entries(d.summary ?? {}).map(([k, v]) => (
                            <Badge
                              key={k}
                              appearance={k === 'failed' && v > 0 ? 'tint' : 'outline'}
                              color={k === 'failed' && v > 0 ? 'danger' : 'informative'}
                            >
                              {k}:{v}
                            </Badge>
                          ))}
                        </div>
                      ) : (
                        '—'
                      )}
                      {(d.scope?.autoIncludedRowIds?.length ?? 0) > 0 && (
                        <Badge
                          className={cs.autoIncludedNote}
                          appearance="filled"
                          color="brand"
                          title="Call Queue/Auto Attendant rows in this run referenced Users that weren't selected directly - their own config was pulled in and deployed first."
                        >
                          +{d.scope!.autoIncludedRowIds!.length} row{d.scope!.autoIncludedRowIds!.length === 1 ? '' : 's'} included automatically
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      {d.verification ? (
                        <VerificationCell v={d.verification} />
                      ) : d.mode === 'execute' && (d.status === 'queued' || d.status === 'running') ? (
                        <Text size={200}>After the run</Text>
                      ) : (
                        '—'
                      )}
                    </TableCell>
                    <TableCell>
                      <div className={ls.flexColGap4}>
                        <Link onClick={() => setSelectedDeployment(d.id)}>View changes</Link>
                        {d.status !== 'queued' && (
                          <Link title="Every command of the run as PowerShell, with what happened. Stop is there while it runs." onClick={() => setLiveRunId(d.id)}>
                            {d.status === 'running' ? 'Watch live' : 'PowerShell transcript'}
                          </Link>
                        )}
                        {d.mode === 'execute' && (d.status === 'completed' || d.status === 'failed' || (d.status === 'cancelled' && !!d.stop_requested_at)) && (d.summary?.applied ?? 0) > 0 && (
                          <Link
                            title="A PowerShell script that puts back the previous numbers, policies and voicemail settings. Voxshift never runs it - review it and run it yourself."
                            onClick={() => {
                              setRollbackError(null);
                              apiDownload(`${base}/${d.id}/rollback-script`, `rollback-${d.id}.ps1`).catch((e) =>
                                setRollbackError(e instanceof ApiError ? e.message : 'Could not download the rollback script'),
                              );
                            }}
                          >
                            Download rollback script
                          </Link>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                  );
                })}
              </TableBody>
            </DataTable>
          </Card>

          {selectedDeployment && (
            <Card className={s.card}>
              <Text weight="semibold">Change audit · deployment {selectedDeployment.slice(0, 8)}</Text>
              {(() => {
                const held = heldBackItems(changes.data ?? []);
                if (!held.length) return null;
                const dry = siteDeployments.find((d) => d.id === selectedDeployment)?.mode === 'dry_run';
                return (
                  <div className={cs.heldBack}>
                    <Text weight="semibold">
                      {held.length} {dry ? 'would not be deployed' : 'not deployed'}: held back, and why
                    </Text>
                    <HeldBackList items={held} all typeLabel={(t) => OBJECT_TYPE_LABEL[t as DeploymentPreviewRow['objectType']] ?? t} />
                    <RouterLink to={`/build/sites/${siteId}?tab=issues`}>Fix in Design &amp; Build</RouterLink>
                  </div>
                );
              })()}
              {changes.isLoading ? (
                <Spinner size="tiny" />
              ) : (
                <>
                {changeList.chips}
                <DataTable size="small" minWidth={880} stickyHeader>
                  <TableHeader>
                    <TableRow>
                      <ListHeaderCell {...changeList.header('seq')}>#</ListHeaderCell>
                      <ListHeaderCell {...changeList.header('object')}>Object</ListHeaderCell>
                      <ListHeaderCell {...changeList.header('cmdlet')}>Cmdlet</ListHeaderCell>
                      <ListHeaderCell {...changeList.header('result')}>Result</ListHeaderCell>
                      <ListHeaderCell {...changeList.header('detail')}>Detail</ListHeaderCell>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {changeList.shown.map((c) => (
                      <TableRow
                        key={c.id}
                        style={c.result === 'failed' ? { backgroundColor: 'var(--colorPaletteRedBackground1)' } : undefined}
                      >
                        <TableCell>{c.seq}</TableCell>
                        <TableCell>{c.object_type}</TableCell>
                        <TableCell className={cs.mono}>{c.cmdlet}</TableCell>
                        <TableCell>
                          <Badge
                            appearance="tint"
                            color={RESULT_BADGE_COLOR[c.result] ?? 'informative'}
                            icon={c.result === 'failed' ? <WarningRegular /> : undefined}
                          >
                            {c.result}
                          </Badge>
                        </TableCell>
                        <TableCell className={cs.mono}>
                          <div className={ls.maxW420PreWrap}>{c.message ?? ''}</div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </DataTable>
                </>
              )}
            </Card>
          )}
        </>
      )}
    </Page>
  );
}

/**
 * On a project site whose Site Data review isn't finished: deploying now builds from data that may still change, so the engineer is
 * told before they run anything, with the way back to the site page. It warns only; it doesn't stop a deployment.
 */
function SiteDataNotAcceptedBar({ siteId, status }: { siteId: string; status: 'draft' | 'submitted' | 'accepted' }) {
  return (
    <MessageBar intent="warning">
      <MessageBarBody>
        <MessageBarTitle>Site Data not accepted yet</MessageBarTitle>
        {status === 'draft' ? "This site's Site Data hasn't been submitted for review." : "This site's Site Data was submitted but hasn't been accepted."} Deploying now
        builds from data that may still change, and anything changed later will need Populate and deploying again.{' '}
        <RouterLink to={`/data-collection/sites/${siteId}`}>Open the site's Site Data</RouterLink> to finish the review first.
      </MessageBarBody>
    </MessageBar>
  );
}
