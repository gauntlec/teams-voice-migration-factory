import { useEffect, useMemo, useState } from 'react';
import { HandsetCell, HandsetListFilterDropdown, type HandsetListFilter } from './site/siteHandsets';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router';
import { Badge, Button, Card, Checkbox, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, DialogTrigger, Spinner, Tab, TabList, Text, Tooltip, tokens, makeStyles } from '@fluentui/react-components';
import { Dialog } from '../components/AppDialog';
import { useNotify } from '../hooks/useNotify';
import { ArrowLeftRegular, BranchCompareRegular } from '@fluentui/react-icons';
import { BUILD_VALIDATION_FILTERS, CALL_QUEUE_ROUTING_METHODS, numberTypeLabel, NUMBER_TYPES, POLICY_KIND_GROUPS, POLICY_KIND_TO_TENANT_TYPE, POLICY_KINDS, RESOURCE_ACCOUNT_KINDS, type AutoAttendantCallFlow, type BuildIssueRow, type BuildRowValidation, type E911BuildView, type BuildSiteRollup, type BuildAssignSpareNumbersResult, type CallQueueActionSettings, type FileRow, type Paginated, type TenantPolicySummary } from '@tvmf/shared';
import { api, apiDownload, ApiError } from '../api';
import { fetchAvailableNumbers } from '../lib/fetchAllPages';
import { ownNumberChoices } from '../lib/designBuildRow';
import { useAuth } from '../auth';
import { Page } from '../components/Page';
import { BulkEditDialog, filterChoices, LoadError, NoTenant, PagedSection, useRecordStyles, type Choice, type ColumnDef, type FieldDef, type PagedListState, type Row } from '../components/records';
import { numKey, AA_TIME_ZONE_CHOICES, AA_LANGUAGE_CHOICES, withSrTags, BUILD_TABS, callingSettingsSummary, ValidationBadge, type BuildEmbedding, type BuildTab } from './build/buildShared';
import { EmbeddedShell, LinkDiscoveredResourceAccountDialog } from './build/buildDialogs';
import { bulkIdentityFields, identityFields, policyColumns } from './build/buildFields';
import { shortfallConfirmLabel, shortfallMessage, spareNumbersDone, spareNumbersLabel } from './build/spareNumbers';
import { ValidationIssuesTab } from './build/issuesTab';
import { QuickAddDialog } from './build/quickAddDialog';
import { AutoAttendantFlowDialog, CallQueueFlowDialog } from './build/flowDialogs';
import { CallingPolicyMapDialog, CallingSettingsDialog } from './build/callingDialogs';
import { TemplatesDialog } from './build/templatesDialog';
import { CallQueueSettingsDialog } from './build/callQueueSettingsDialog';
import { AutoAttendantSettingsDialog } from './build/autoAttendantDialogs';
import { DangerText } from '../components/ui';
import { CopyToSiteDataButton } from './build/copyToSiteData';
import { RefreshAllVoiceAppsButton, RefreshFromTeamsButton } from './build/refreshFromTeams';
import { useVoiceAppNeeds, VoiceAppNeedsCell } from './build/voiceAppNeeds';
import { AccessDialog } from './build/accessDialog';
import { SharedCallingPopulateButton } from './build/sharedCallingPopulate';
import { E911BuildTab } from './build/e911Tab';
import { E911PoliciesTab } from './build/e911PoliciesTab';
import { BuildExportButton } from './build/buildExport';
import { DesignCompareDialog } from './build/compareWithTeams';


/** The Kind column of the resource account list. */
const VOICE_APP_KIND_LABELS = { auto_attendant: 'Auto attendant', call_queue: 'Call queue' } as const;

/**
 * The Validation column of the Users and Common area phones lists. Validation is worked out for each row when the list is read, not
 * stored, so the list can't be put in order by it; the list endpoint can still filter by it (it validates the site's matching rows).
 */
const validationColumn: ColumnDef = {
  key: 'validation',
  label: 'Validation',
  render: (r) => <ValidationBadge v={r.validation as BuildRowValidation | null} />,
  list: {
    sort: false,
    sortHint: "Validation is worked out for each row, so the list can't be sorted by it. Use the filter button, or open Validation issues for every problem on the site.",
    filter: 'choice',
    options: BUILD_VALIDATION_FILTERS.map((f) => ({ value: f.value, label: f.label })),
  },
};
const useLocalStyles = makeStyles({
  statusWithAction: { display: 'inline-flex', alignItems: 'center', gap: '6px' },
  mt8: { marginTop: '8px' },
  ml6: { marginLeft: '6px' },
  mt8Danger: { marginTop: '8px', color: tokens.colorPaletteRedForeground1 },
});


export function BuildSiteWorkspace({ embedded }: { embedded?: BuildEmbedding } = {}) {
  const ls = useLocalStyles();
  const s = useRecordStyles();
  const params = useParams();
  const siteId = embedded?.siteId ?? params.siteId ?? '';
  const { activeTenantId, can } = useAuth();
  const qc = useQueryClient();
  // ?tab=call-queues etc. opens straight on that tab (e.g. from a service
  // request's "Created draft rows in Design & Build" link).
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState<BuildTab>(() => {
    if (embedded?.tab) return embedded.tab;
    const requested = searchParams.get('tab');
    return BUILD_TABS.includes(requested as BuildTab) ? (requested as BuildTab) : 'users';
  });

  const tid = activeTenantId;
  const base = `/t/${tid}/build`;
  const canWrite = can('build:write') && (!embedded || embedded.editable);
  const notify = useNotify();
  // Site-wide tools (populate, reset, bulk edit, templates, account requests)
  // act on every row of the site, so they're left to the site's own page.
  const siteTools = canWrite && !embedded;
  // Lists: the whole site, or only a service request's rows.
  const listParams = { siteId, serviceRequestId: embedded?.requestId };
  // What each auto attendant and call queue needs, and whether it is in Teams (the Needs column on those two tabs).
  const voiceAppNeeds = useVoiceAppNeeds(base, tid, siteId, tab === 'auto-attendants' || tab === 'call-queues');
  const canDeployFromHere = !embedded && can('deployment:dryrun');
  const refreshedVoiceApps = () => {
    qc.invalidateQueries({ queryKey: ['auto-attendants', tid, siteId] });
    qc.invalidateQueries({ queryKey: ['call-queues', tid, siteId] });
    qc.invalidateQueries({ queryKey: ['build-issues', tid, siteId] });
  };

  // E911 (docs/E911-LOCATIONS.md, C1b): the Emergency locations tab shows only while E911 is on for the site.
  const e911Q = useQuery({
    queryKey: ['build-e911', base, siteId],
    enabled: !!tid && !embedded && !!siteId,
    queryFn: () => api<E911BuildView>(`${base}/sites/${siteId}/e911`),
  });

  const rollup = useQuery({
    queryKey: ['build-summary', tid],
    enabled: !!tid,
    queryFn: () => api<BuildSiteRollup[]>(`${base}/summary`),
  });

  // Available numbers for this site's phone-number pickers - same inventory Data
  // Collection uses (phone_numbers is tenant-wide, shared across both modules).
  // Every page of them: one page of 200 left a bigger range's higher numbers out.
  const avail = useQuery({
    queryKey: ['build-avail-numbers', tid, siteId],
    enabled: !!tid,
    queryFn: () => fetchAvailableNumbers(`/t/${tid}/discovery`, siteId),
  });
  const availableChoices: Choice[] = useMemo(
    () => (avail.data?.items ?? []).map((n) => ({ value: n.id, label: n.e164 })),
    [avail.data],
  );

  const numberChoicesFor = (row: Row | null): Choice[] => {
    const cur =
      row && row.phone_number_id
        ? [{ value: String(row.phone_number_id), label: `${row.e164 ?? row.phone_number} (current)` }]
        : [];
    // Users only: flag the choice that matches what the customer asked for
    // in Site Data (discovery_users.requested_number), so it's easy to
    // spot and pick - never auto-selected.
    const requested = row?.requested_number ? String(row.requested_number) : null;
    const rest = availableChoices.map((c) =>
      requested && numKey(c.label) === numKey(requested) ? { ...c, label: `${c.label} (requested)` } : c,
    );
    // This person's own numbers, which aren't free so the list above leaves them out: the one Site Data gives them, and the one
    // Teams has on them now. Picking either back is how a rejected number change is put right.
    const own = row ? ownNumberChoices(row) : [];
    const shown = new Set([...cur, ...rest].map((c) => c.value));
    return [...cur, ...own.filter((c) => !shown.has(c.value)), ...rest];
  };

  // This site's resource accounts, for the Shared calling tab's -ResourceAccount picker.
  const sharedCallingRaQ = useQuery({
    queryKey: ['resource-accounts', tid, siteId, 'shared-calling'],
    enabled: !!tid,
    queryFn: () => api<Paginated<Row>>(`${base}/resource-accounts?siteId=${siteId}&limit=500`),
  });
  const resourceAccountChoices: Choice[] = useMemo(
    () => (sharedCallingRaQ.data?.items ?? []).map((r) => ({ value: r.id, label: String(r.display_name ?? r.upn) })),
    [sharedCallingRaQ.data],
  );

  // Every target policy is a live-tenant-name picker, not free text - sourced
  // from what Discovery actually found. Fetched in pages (the endpoint caps
  // `limit` at 200) and bucketed by type client-side - cheaper than 12
  // separate per-type requests, and correct for tenants with 200+ policies.
  const plannedQ = useQuery({
    queryKey: ['build-planned-policies', tid, siteId],
    enabled: !!tid && !!siteId,
    queryFn: () => api<{ key: string; value: string; label: string }[]>(`${base}/planned-policies?siteId=${siteId}`),
  });
  const allPoliciesQ = useQuery({
    queryKey: ['build-all-policies', tid],
    enabled: !!tid,
    queryFn: async () => {
      const items: TenantPolicySummary[] = [];
      for (let page = 1; page <= 50; page++) {
        const res = await api<Paginated<TenantPolicySummary>>(
          `/t/${tid}/tenant-discovery/policies?limit=200&page=${page}`,
        );
        items.push(...res.items);
        if (items.length >= res.total || res.items.length === 0) break;
      }
      return items;
    },
  });
  const policyChoicesByKey = useMemo(() => {
    const byType = new Map<string, Choice[]>();
    for (const p of allPoliciesQ.data ?? []) {
      if (!byType.has(p.policy_type)) byType.set(p.policy_type, []);
      byType.get(p.policy_type)!.push({ value: p.id, label: p.is_global ? `${p.name} (global)` : p.name });
    }
    const out: Record<string, Choice[]> = {};
    for (const k of POLICY_KINDS) {
      const tenantType = POLICY_KIND_TO_TENANT_TYPE[k.key];
      out[k.key] = tenantType ? (byType.get(tenantType) ?? []) : [];
    }
    // Policies Design & Build will create (E911 C2): chosen now, created by the deployment before it grants them.
    for (const p of plannedQ.data ?? []) out[p.key] = [...(out[p.key] ?? []), { value: p.value, label: p.label }];
    return out;
  }, [allPoliciesQ.data, plannedQ.data]);

  // Every validation issue on the site, for the Validation issues tab and the count on its label.
  const issuesQ = useQuery({
    queryKey: ['build-issues', tid, siteId],
    enabled: !!tid && !embedded,
    queryFn: () => api<BuildIssueRow[]>(`${base}/issues?siteId=${siteId}`),
  });
  // The list must follow the data: any change made on this page (a row added, edited or deleted, a template applied, a populate)
  // recalculates the issues straight away, and opening the tab always shows a fresh result.
  useEffect(() => {
    if (embedded || !tid) return;
    return qc.getMutationCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'success') {
        qc.invalidateQueries({ queryKey: ['build-issues', tid, siteId] });
        qc.invalidateQueries({ queryKey: ['build-summary', tid] });
      }
    });
  }, [qc, tid, siteId, embedded]);
  // Changing tab also recalculates (not only opening the issues tab), so the count on its label is right wherever you are and an
  // edit made in a dialog that does not go through the list's own save still shows up. No page refresh is ever needed.
  useEffect(() => {
    if (!embedded && tid) void qc.invalidateQueries({ queryKey: ['build-issues', tid, siteId] });
  }, [tab, qc, tid, siteId, embedded]);
  const decideNumber = useMutation({
    mutationFn: (v: { row: BuildIssueRow; decision: 'accepted' | 'rejected' | 'reset' }) =>
      api(`${base}/${v.row.sheet}/${v.row.rowId}/number-decision`, { method: 'POST', body: JSON.stringify({ decision: v.decision }) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['build-issues', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['users', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['caps', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['build-summary', tid] });
    },
  });
  const blockingCount = (issuesQ.data ?? []).filter((i) => i.issue.severity === 'blocking').length;
  // The tab's count is what needs the engineer: not the settings that will simply change, nor decided number changes.
  const attentionCount = (issuesQ.data ?? []).filter((i) => i.issue.severity !== 'info').length;

  const [quickAdd, setQuickAdd] = useState<'users' | 'caps' | null>(null);
  const [populateError, setPopulateError] = useState<string | null>(null);
  const [voiceMessage, setVoiceMessage] = useState<string | null>(null);
  // Starts empty rows from what the sync read from Teams: call forwarding, delegates, call group and voicemail.
  const importVoice = useMutation({
    mutationFn: (kind: 'users' | 'caps') => api<{ updated: number; rows: number; notRead: number }>(`${base}/${kind}/import-voice-settings`, { method: 'POST', body: JSON.stringify({ site_id: siteId }) }),
    onSuccess: (r, kind) => {
      setPopulateError(null);
      setVoiceMessage(
        `${r.updated} of ${r.rows} row${r.rows === 1 ? '' : 's'} started from Teams voice settings.` +
          (r.notRead ? ` ${r.notRead} not read from Teams yet (not voice-enabled, or no sync since they were added) - run a Discovery sync.` : ''),
      );
      qc.invalidateQueries({ queryKey: [kind, tid, siteId] });
    },
    onError: (e) => {
      setVoiceMessage(null);
      setPopulateError(e instanceof ApiError ? e.message : 'Import failed');
    },
  });
  type PopulateResult = {
    created: number;
    skipped?: number;
    /** users and common area phones: the migration wave everything added went into */
    migrationWave?: string | null;
    /** users and common area phones: rows that took a blank policy from Teams */
    policiesFromTeams?: number;
    /** users and common area phones: rows where Site Data's policy differs from Teams (Site Data's is used) */
    policyDiffers?: number;
    voiceApps?: { created: number; filled?: number; warnings?: string[] };
    resourceAccounts?: { created: number };
  };
  const populate = useMutation({
    mutationFn: (kind: 'users' | 'caps' | 'resource-accounts') =>
      api<PopulateResult>(`${base}/${kind}/populate`, { method: 'POST', body: JSON.stringify({ site_id: siteId }) }),
    onSuccess: (r, kind) => {
      setPopulateError(null);
      // Resource accounts, auto attendants and call queues are populated together; say what came across and what needs a look.
      if (kind === 'resource-accounts' && r?.voiceApps && r.resourceAccounts) {
        const apps = r.voiceApps.created;
        const ras = r.resourceAccounts.created;
        const filled = r.voiceApps.filled ?? 0;
        const parts = [
          apps ? `${apps} auto attendant${apps === 1 ? '' : 's'} or call queue${apps === 1 ? '' : 's'}` : '',
          ras ? `${ras} resource account${ras === 1 ? '' : 's'}` : '',
        ].filter(Boolean);
        const added = [
          parts.length ? `Added ${parts.join(' and ')} from Site Data.` : '',
          filled ? `Filled in ${filled} auto attendant${filled === 1 ? '' : 's'} or call queue${filled === 1 ? '' : 's'} that had come across empty, from the wizard's answers.` : '',
        ].filter(Boolean).join(' ') || 'Nothing new to add from Site Data.';
        const w = r.voiceApps.warnings ?? [];
        setVoiceMessage(w.length ? `${added} To check: ${w.slice(0, 8).join(' ')}${w.length > 8 ? ` (and ${w.length - 8} more)` : ''}` : added);
      } else if (kind === 'users' || kind === 'caps') {
        // How many came across and which migration wave they went into; policies taken from Teams and any that differ from Site Data.
        const noun = (n: number) => (kind === 'users' ? `user${n === 1 ? '' : 's'}` : `common area phone${n === 1 ? '' : 's'}`);
        const parts = [
          r.created ? `Added ${r.created} ${noun(r.created)}${r.migrationWave ? ` in ${r.migrationWave}` : ''}.` : `Nothing new to add from Site Data.`,
          r.policiesFromTeams ? `Policies Site Data leaves blank were filled from Teams for ${r.policiesFromTeams} of them.` : '',
          r.policyDiffers
            ? `${r.policyDiffers} ${r.policyDiffers === 1 ? 'has a policy' : 'have a policy'} in Site Data that differs from Teams; Site Data's is used (see Validation issues).`
            : '',
        ];
        setVoiceMessage(parts.filter(Boolean).join(' '));
      }
      qc.invalidateQueries({ queryKey: ['users', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['caps', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['resource-accounts', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['call-queues', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['auto-attendants', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['build-summary', tid] });
    },
    // Most commonly assertCallingPoliciesMapped - some calling policies used
    // on this site aren't mapped to a real tenant policy yet (see the
    // Calling policy map panel below).
    onError: (e) => setPopulateError(e instanceof ApiError ? e.message : 'Populate failed'),
  });
  // The "Resource Account Request" document: generates a customer-facing
  // request for every not-yet-created resource account on this site and
  // stamps requested_at on them - see BuildService.generateResourceAccountRequestDocument.
  const [requestedFile, setRequestedFile] = useState<FileRow | null>(null);
  const requestAccounts = useMutation({
    mutationFn: () => api<FileRow>(`${base}/resource-accounts/request-document`, { method: 'POST', body: JSON.stringify({ site_id: siteId }) }),
    onSuccess: (file) => {
      setRequestedFile(file);
      qc.invalidateQueries({ queryKey: ['resource-accounts', tid, siteId] });
    },
  });
  // Resource accounts brought in from Site Data show "imported" until an engineer edits them or confirms nothing needs changing (bug
  // report "Design and Build - Resource Account").
  const confirmAccounts = useMutation({
    mutationFn: (ids?: string[]) => api<{ confirmed: number }>(`${base}/resource-accounts/confirm`, { method: 'POST', body: JSON.stringify({ site_id: siteId, ...(ids ? { ids } : {}) }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['resource-accounts', tid, siteId] }),
  });
  // "Link discovered resource account" - pulls one specific live resource
  // account straight into this site without visiting Site Data first
  // (BuildService.importAndLinkResourceAccount).
  const [linkOpen, setLinkOpen] = useState(false);
  const [validateMsg, setValidateMsg] = useState<string | null>(null);
  // Set when validate() found rows with no stored tenant match and a live
  // connection could check them - polled until the targeted check
  // (tenant_discovery_runs, scope_types: ['user']) finishes, then we
  // re-validate once (live: false) to pick up whatever it found.
  const [liveRunId, setLiveRunId] = useState<string | null>(null);
  const validate = useMutation({
    mutationFn: (opts?: { live?: boolean }) =>
      api<{ rows: number; issues: number; liveCheck: { runId: string } | null }>(`${base}/validate`, {
        method: 'POST',
        body: JSON.stringify({ site_id: siteId, live: opts?.live }),
      }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['users', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['caps', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['build-issues', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['build-summary', tid] });
      if (r.liveCheck) {
        setLiveRunId(r.liveCheck.runId);
        setValidateMsg(`Checked ${r.rows} row(s) — ${r.issues} issue(s). Checking unmatched users live against the tenant…`);
      } else {
        setValidateMsg(`Checked ${r.rows} row(s) — ${r.issues} issue(s).`);
      }
    },
    onError: (e) => setValidateMsg(e instanceof ApiError ? e.message : 'Validation failed'),
  });
  const liveRun = useQuery({
    queryKey: ['discovery-run', tid, liveRunId],
    enabled: !!liveRunId,
    refetchInterval: 3000,
    queryFn: () => api<{ status: string }>(`/t/${tid}/tenant-discovery/runs/${liveRunId}`),
  });
  useEffect(() => {
    if (liveRunId && liveRun.data && ['completed', 'failed'].includes(liveRun.data.status)) {
      setLiveRunId(null);
      validate.mutate({ live: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveRunId, liveRun.data]);

  const [resetOpen, setResetOpen] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const reset = useMutation({
    mutationFn: () =>
      api<{ users: number; caps: number; resourceAccounts: number }>(`${base}/reset`, {
        method: 'POST',
        body: JSON.stringify({ site_id: siteId }),
      }),
    onSuccess: () => {
      setResetOpen(false);
      qc.invalidateQueries({ queryKey: ['users', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['caps', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['resource-accounts', tid, siteId] });
      // Reset deletes these too - without this the tabs keep showing them.
      qc.invalidateQueries({ queryKey: ['call-queues', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['auto-attendants', tid, siteId] });
      qc.invalidateQueries({ queryKey: ['build-summary', tid] });
    },
    onError: (e) => setResetError(e instanceof ApiError ? e.message : 'Reset failed'),
  });

  // Bulk edit: select many rows (checkboxes, records.tsx), set a handful of
  // fields once in one dialog, apply to every selected row in a single
  // PATCH .../bulk request - see BuildService.bulkUpdateIdentity.
  const [usersSelected, setUsersSelected] = useState<Set<string>>(new Set());
  const [usersHandset, setUsersHandset] = useState<HandsetListFilter>('');
  const [capsSelected, setCapsSelected] = useState<Set<string>>(new Set());
  // The lists' search text, so Export to Excel exports what the list shows.
  const [usersList, setUsersList] = useState<PagedListState | null>(null);
  const [capsList, setCapsList] = useState<PagedListState | null>(null);
  const [bulkOpen, setBulkOpen] = useState<'users' | 'caps' | null>(null);
  const [bulkError, setBulkError] = useState<string | null>(null);
  // "Give each ticked user a spare number from the site's ranges" (BuildService.assignSpareNumbers), and the question asked when the
  // site has too few spare numbers - the fields to set wait with it, so going on applies both.
  const [giveSpare, setGiveSpare] = useState(false);
  const [shortfall, setShortfall] = useState<{ total: number; canGive: number; without: number; patch: Record<string, unknown> } | null>(null);
  useEffect(() => {
    setGiveSpare(false);
    setShortfall(null);
    setBulkError(null);
  }, [bulkOpen]);
  const bulkSave = useMutation({
    mutationFn: async ({ kind, ids, patch, spare, confirmShortfall }: { kind: 'users' | 'caps'; ids: string[]; patch: Record<string, unknown>; spare: boolean; confirmShortfall?: boolean }) => {
      // Numbers first: refused (someone already has one) or stopped to ask, nothing else has changed yet.
      let numbers: BuildAssignSpareNumbersResult | null = null;
      if (spare) {
        numbers = await api<BuildAssignSpareNumbersResult>(`${base}/${kind}/assign-spare-numbers`, {
          method: 'POST',
          body: JSON.stringify({ ids, confirmShortfall }),
        });
        if (numbers.status === 'shortfall') return { kind, numbers, patch };
      }
      if (Object.keys(patch).length > 0) await api<{ updated: number }>(`${base}/${kind}/bulk`, { method: 'PATCH', body: JSON.stringify({ ids, patch }) });
      return { kind, numbers, patch };
    },
    onSuccess: ({ kind, numbers, patch }) => {
      if (numbers?.status === 'shortfall') {
        setBulkError(null);
        setShortfall({ total: numbers.total, canGive: numbers.canGive, without: numbers.without, patch });
        return;
      }
      setBulkOpen(null);
      if (kind === 'users') setUsersSelected(new Set());
      else setCapsSelected(new Set());
      qc.invalidateQueries({ queryKey: [kind, tid, siteId] });
      qc.invalidateQueries({ queryKey: ['build-summary', tid] });
      qc.invalidateQueries({ queryKey: ['build-avail-numbers'] });
      if (numbers?.status === 'done') {
        const said = spareNumbersDone(numbers, kind);
        notify(said.title, { body: said.body, intent: said.body ? 'warning' : 'success' });
      }
    },
    onError: (e) => {
      setShortfall(null);
      setBulkError(e instanceof ApiError ? e.message : 'Bulk update failed');
    },
  });

  // Calling policy map + templates - see CallingPolicyMapDialog/TemplatesDialog below.
  const [mapOpen, setMapOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState<'user' | 'cap' | null>(null);

  // Forwarding/delegates/pickup group - see CallingSettingsDialog below. Compound
  // JSON doesn't fit the generic FieldDef grid, so this is its own dialog.
  const [callingSettingsFor, setCallingSettingsFor] = useState<{
    endpoint: string;
    queryKey: unknown[];
    row: Row;
  } | null>(null);

  // "Compare with Teams" (build/compareWithTeams.tsx): needs Discovery read as well as Design & Build read, as its API does. Comparing
  // only reads, so it shows on read-only lists too (no build:write, or a locked service request's Design tab).
  const [compareFor, setCompareFor] = useState<{ sheet: 'users' | 'caps'; row: { id: string; upn: string } } | null>(null);
  const compareAction = (sheet: 'users' | 'caps') =>
    can('tenantdiscovery:read') && can('build:read')
      ? (r: Row) => (
          <Button
            size="small"
            appearance="subtle"
            icon={<BranchCompareRegular />}
            aria-label="Compare with Teams"
            title="Compare with Teams"
            onClick={() => setCompareFor({ sheet, row: { id: String(r.id), upn: String(r.upn ?? '') } })}
          />
        )
      : undefined;

  // Agents/overflow/timeout/linked resource accounts - see CallQueueSettingsDialog
  // below, same "compound JSON needs its own dialog" reasoning as above.
  const [callQueueSettingsFor, setCallQueueSettingsFor] = useState<Row | null>(null);

  // Operator/call-flow/schedule/holidays - see AutoAttendantSettingsDialog
  // below, same "compound JSON needs its own dialog" reasoning as above.
  const [aaSettingsFor, setAaSettingsFor] = useState<Row | null>(null);
  // Authorised users and the PowerShell-only settings - see AccessDialog.
  const [accessFor, setAccessFor] = useState<{ kind: 'auto_attendant' | 'call_queue'; row: Row } | null>(null);

  // Read-only call-flow diagrams - one Auto Attendant or Call Queue at a
  // time (see AutoAttendantFlowDialog/CallQueueFlowDialog below), not a
  // standing tab - a whole-site graph is too dense to read in one diagram.
  const [aaFlowFor, setAaFlowFor] = useState<Row | null>(null);
  const [cqFlowFor, setCqFlowFor] = useState<Row | null>(null);

  // E911 (C2): the places a row can be given, while E911 is on. A hook, so it stays above the early returns below.
  const e911On = !!e911Q.data?.on;
  const placesQ = useQuery({
    queryKey: ['e911-place-choices', tid, siteId],
    enabled: !!tid && e911On,
    queryFn: () => api<Choice[]>(`/t/${tid}/discovery/sites/${siteId}/e911/places`),
  });

  if (!tid) return <NoTenant />;
  if (rollup.isLoading) return <Spinner label="Loading site…" />;
  if (rollup.isError) return <LoadError message={(rollup.error as Error).message} />;

  const site = rollup.data?.find((r) => r.id === siteId);
  if (!site) return <LoadError message="Site not found." />;

  // Where each user, common area phone and resource account is for emergency calls (E911 C2), while E911 is on for the site.
  const emergencyPlaceChoices = (row: Row | null): Choice[] => {
    const cur = row?.emergency_place ? String(row.emergency_place) : '';
    const live = cur.startsWith('live:') ? [{ value: cur, label: `A location only in Teams (${cur.slice(5)})` }] : [];
    return [{ value: 'none', label: 'No emergency location' }, ...(placesQ.data ?? []), ...live];
  };
  const emergencyPlaceLabel = (r: Row) => {
    const v = r.emergency_place ? String(r.emergency_place) : '';
    if (!v) return 'Site default';
    if (v === 'none') return 'None';
    if (v.startsWith('live:')) return 'In Teams only';
    return placesQ.data?.find((c) => c.value === v)?.label ?? 'Not found';
  };
  const exportEmergencyPlace = e911On ? (r: Record<string, unknown>) => emergencyPlaceLabel(r as Row) : undefined;
  const e911Columns: ColumnDef[] = e911On
    ? [
        {
          key: 'emergency_place',
          label: 'Emergency location',
          render: emergencyPlaceLabel,
          // stored as a place id, so it can be filtered by place but not put in name order
          list: { sort: false, sortHint: 'Filter by place with the filter button', filter: 'choice', optionLabel: (v) => emergencyPlaceLabel({ id: '', emergency_place: v }) },
        },
      ]
    : [];
  const e911Fields: FieldDef[] = e911On
    ? [{ key: 'emergency_place', label: "Emergency location (empty = the site's default: main address, whole building)", type: 'ref', choices: emergencyPlaceChoices, full: true }]
    : [];

  // Grouped (Calling, Routing and dialling, ...) so the 17 policies read as sections rather than one long list.
  const policyFields: FieldDef[] = POLICY_KIND_GROUPS.flatMap((g) =>
    POLICY_KINDS.filter((k) => k.group === g).map<FieldDef>((k) => ({
      key: `policy_ids.${k.key}`,
      label: k.label,
      type: 'ref',
      choices: policyChoicesByKey[k.key] ?? [],
      section: g,
    })),
  );

  // Embedded in a service request, the request page supplies the title.
  const Shell = embedded ? EmbeddedShell : Page;

  return (
    <Shell
      title={site.name || site.sitecode}
      subtitle={`Design & Build · ${site.sitecode}`}
      actions={
        <Link to="/build">
          <Button appearance="subtle" icon={<ArrowLeftRegular />}>
            All sites
          </Button>
        </Link>
      }
    >
      <div className={s.summary}>
        {!embedded && (
          <>
            <Text size={200}>
              Users: <b>{site.counts.users}</b>
            </Text>
            <Text size={200}>
              CAPs: <b>{site.counts.caps}</b>
            </Text>
            <Text size={200}>
              Resource accounts: <b>{site.counts.resourceAccounts}</b>
            </Text>
          </>
        )}
        {canWrite && (
          <Button size="small" disabled={validate.isPending} onClick={() => validate.mutate({})}>
            {validate.isPending ? 'Validating…' : 'Validate against tenant'}
          </Button>
        )}
        {canWrite && (
          <Button size="small" onClick={() => setMapOpen(true)}>
            Calling policy map
          </Button>
        )}
        {validateMsg && (
          <Text size={200} className={s.muted}>
            {validateMsg}
          </Text>
        )}
        {siteTools && (site.counts.users + site.counts.caps + site.counts.resourceAccounts) > 0 && (
          <Button
            size="small"
            appearance="subtle"
            onClick={() => {
              setResetError(null);
              setResetOpen(true);
            }}
          >
            Reset site…
          </Button>
        )}
      </div>
      {populateError && (
        <DangerText block>
          {populateError}
        </DangerText>
      )}
      {voiceMessage && (
        <Text size={200} block>
          {voiceMessage}
        </Text>
      )}

      <Dialog open={resetOpen} onOpenChange={(_, d) => setResetOpen(d.open)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Reset {site.name || site.sitecode}?</DialogTitle>
            <DialogContent>
              <Text block>
                This deletes all {site.counts.users} user{site.counts.users === 1 ? '' : 's'},{' '}
                {site.counts.caps} common area phone{site.counts.caps === 1 ? '' : 's'} and{' '}
                {site.counts.resourceAccounts} resource account{site.counts.resourceAccounts === 1 ? '' : 's'}{' '}
                designed for this site, <b>and every call queue and auto attendant</b> (with their agents, menus and
                schedules), and releases any numbers they hold back to the inventory. Site Data is not
                affected - Populate from Site Data brings back what came from there, but anything designed by hand
                here is lost.
              </Text>
              <Text block weight="semibold" className={ls.mt8}>
                This cannot be undone.
              </Text>
              {resetError && (
                <Text block className={ls.mt8Danger}>
                  {resetError}
                </Text>
              )}
            </DialogContent>
            <DialogActions>
              <DialogTrigger disableButtonEnhancement>
                <Button appearance="secondary">Cancel</Button>
              </DialogTrigger>
              <Button appearance="primary" disabled={reset.isPending} onClick={() => reset.mutate()}>
                {reset.isPending ? 'Resetting…' : 'Reset site'}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      <BulkEditDialog
        open={bulkOpen !== null}
        onOpenChange={(o) => !o && setBulkOpen(null)}
        kindLabel={bulkOpen === 'caps' ? 'common area phones' : 'users'}
        fields={bulkIdentityFields(policyFields)}
        count={bulkOpen === 'caps' ? capsSelected.size : usersSelected.size}
        saving={bulkSave.isPending}
        error={bulkError}
        onSave={(patch) => {
          if (!bulkOpen) return;
          const ids = [...(bulkOpen === 'caps' ? capsSelected : usersSelected)];
          bulkSave.mutate({ kind: bulkOpen, ids, patch, spare: giveSpare });
        }}
        extra={
          bulkOpen && canWrite ? (
            <Checkbox
              style={{ marginTop: 12 }}
              checked={giveSpare}
              disabled={bulkSave.isPending || !!shortfall}
              onChange={(_, d) => {
                setGiveSpare(!!d.checked);
                setBulkError(null);
              }}
              label={spareNumbersLabel(bulkOpen)}
            />
          ) : null
        }
        extraSet={giveSpare}
        confirm={
          shortfall && bulkOpen
            ? {
                message: shortfallMessage(shortfall, bulkOpen),
                label: shortfallConfirmLabel(shortfall),
                onCancel: () => setShortfall(null),
                onConfirm: () => {
                  const ids = [...(bulkOpen === 'caps' ? capsSelected : usersSelected)];
                  bulkSave.mutate({ kind: bulkOpen, ids, patch: shortfall.patch, spare: true, confirmShortfall: true });
                },
              }
            : null
        }
      />

      <CallingPolicyMapDialog
        open={mapOpen}
        onOpenChange={setMapOpen}
        base={base}
        siteId={siteId}
        callingPolicyChoices={policyChoicesByKey.voice_routing_policy ?? []}
      />
      {templatesOpen && (
        <TemplatesDialog
          open
          onOpenChange={(o) => !o && setTemplatesOpen(null)}
          base={base}
          siteId={siteId}
          kind={templatesOpen}
          kindLabel={templatesOpen === 'cap' ? 'common area phone' : 'user'}
          policyChoicesByKey={policyChoicesByKey}
          selectedIds={templatesOpen === 'cap' ? capsSelected : usersSelected}
          onApplied={() => {
            qc.invalidateQueries({ queryKey: [templatesOpen === 'cap' ? 'caps' : 'users', tid, siteId] });
            qc.invalidateQueries({ queryKey: ['build-summary', tid] });
          }}
        />
      )}
      {compareFor && tid && <DesignCompareDialog tid={tid} sheet={compareFor.sheet} row={compareFor.row} onClose={() => setCompareFor(null)} />}
      {callingSettingsFor && tid && (
        <CallingSettingsDialog
          tenantId={tid}
          endpoint={callingSettingsFor.endpoint}
          row={callingSettingsFor.row}
          onClose={() => setCallingSettingsFor(null)}
          onSaved={() => {
            qc.invalidateQueries({ queryKey: callingSettingsFor.queryKey });
            embedded?.onChanged?.();
            setCallingSettingsFor(null);
          }}
        />
      )}
      {callQueueSettingsFor && tid && (
        <CallQueueSettingsDialog
          tenantId={tid}
          base={base}
          siteId={siteId}
          row={callQueueSettingsFor}
          onClose={() => setCallQueueSettingsFor(null)}
          onSaved={() => {
            qc.invalidateQueries({ queryKey: ['call-queues', tid, siteId] });
            setCallQueueSettingsFor(null);
            embedded?.onChanged?.();
          }}
        />
      )}
      {aaSettingsFor && tid && (
        <AutoAttendantSettingsDialog
          tenantId={tid}
          base={base}
          siteId={siteId}
          row={aaSettingsFor}
          onClose={() => setAaSettingsFor(null)}
          onSaved={() => {
            qc.invalidateQueries({ queryKey: ['auto-attendants', tid, siteId] });
            setAaSettingsFor(null);
            embedded?.onChanged?.();
          }}
        />
      )}
      {accessFor && tid && (
        <AccessDialog
          tenantId={tid}
          endpoint={`${base}/${accessFor.kind === 'auto_attendant' ? 'auto-attendants' : 'call-queues'}`}
          kind={accessFor.kind}
          row={accessFor.row}
          onClose={() => setAccessFor(null)}
          onSaved={() => {
            qc.invalidateQueries({ queryKey: [accessFor.kind === 'auto_attendant' ? 'auto-attendants' : 'call-queues', tid, siteId] });
            setAccessFor(null);
            embedded?.onChanged?.();
          }}
        />
      )}
      {aaFlowFor && tid && (
        <AutoAttendantFlowDialog tid={tid} base={base} siteId={siteId} row={aaFlowFor} onClose={() => setAaFlowFor(null)} />
      )}
      {cqFlowFor && <CallQueueFlowDialog tid={tid} row={cqFlowFor} onClose={() => setCqFlowFor(null)} />}

      {quickAdd && (
        <QuickAddDialog
          base={base}
          kind={quickAdd}
          siteId={siteId}
          onClose={() => setQuickAdd(null)}
          onDone={() => {
            qc.invalidateQueries({ queryKey: [quickAdd, tid, siteId] });
            qc.invalidateQueries({ queryKey: ['build-issues', tid, siteId] });
            qc.invalidateQueries({ queryKey: ['build-summary', tid] });
          }}
        />
      )}

      <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as typeof tab)}>
        <Tab value="users">Users</Tab>
        <Tab value="caps">Common area phones</Tab>
        <Tab value="resource-accounts">Resource accounts</Tab>
        <Tab value="shared-calling-policies">Shared calling</Tab>
        <Tab value="call-queues">Call queues</Tab>
        <Tab value="auto-attendants">Auto attendants</Tab>
        {!embedded && e911Q.data?.on && <Tab value="e911">Emergency locations</Tab>}
        {!embedded && e911Q.data?.on && <Tab value="emergency-calling">Emergency calling</Tab>}
        {!embedded && (
          <Tab value="issues">
            Validation issues
            {attentionCount > 0 && (
              <Badge className={ls.ml6} size="small" appearance="tint" color={blockingCount > 0 ? 'danger' : 'warning'}>
                {attentionCount}
              </Badge>
            )}
          </Tab>
        )}
      </TabList>

      {tab === 'issues' && !embedded && (
        <ValidationIssuesTab
          fileBase={site.sitecode}
          base={base}
          siteId={siteId}
          canEmail={canWrite}
          issues={issuesQ.data}
          loading={issuesQ.isFetching}
          error={issuesQ.error}
          onRefresh={() => void issuesQ.refetch()}
          onOpen={setTab}
          canDecide={canWrite}
          onDecide={(row, decision) => decideNumber.mutate({ row, decision })}
          deciding={decideNumber.isPending}
        />
      )}

      {tab === 'e911' && !embedded && (
        <E911BuildTab
          base={base}
          siteId={siteId}
          query={e911Q}
          canWrite={canWrite}
          onOpenIssues={() => setTab('issues')}
          onChanged={() => void qc.invalidateQueries({ queryKey: ['build-issues', tid, siteId] })}
        />
      )}

      {tab === 'emergency-calling' && !embedded && tid && (
        <E911PoliciesTab base={base} tid={tid} siteId={siteId} canWrite={canWrite} onChanged={() => void qc.invalidateQueries({ queryKey: ['build-issues', tid, siteId] })} />
      )}

      {tab === 'users' && (
        <PagedSection
          fitScreen
          title="Users"
          hint="Teams users with Enterprise Voice - target numbers and policies for this site. Replaces the USERS build sheet."
          endpoint={`${base}/users`}
          queryKey={['users', tid, siteId]}
          params={{ ...listParams, handset: usersHandset || undefined }}
          fixed={{ site_id: siteId }}
          readOnly={!canWrite}
          bulkDelete={siteTools ? { noun: "user", plural: "users", note: "Their numbers go back to this site's free pool. Nothing is changed in Teams or in Site Data." } : undefined}
          onChanged={embedded?.onChanged}
          pageSize={500}
          selectable={siteTools}
          selected={usersSelected}
          onSelectedChange={setUsersSelected}
          onListStateChange={setUsersList}
          readRowAction={compareAction('users')}
          headerActions={
            <>
              <HandsetListFilterDropdown value={usersHandset} onChange={setUsersHandset} />
              <BuildExportButton
                kind="users"
                endpoint={`${base}/users`}
                params={{ ...listParams, handset: usersHandset || undefined }}
                list={usersList}
                selected={usersSelected}
                sitecode={site.sitecode}
                emergencyPlace={exportEmergencyPlace}
              />
              {siteTools && (
              <>
                <Button size="small" onClick={() => setQuickAdd('users')}>
                  Quick add
                </Button>
                <Button size="small" disabled={populate.isPending} onClick={() => populate.mutate('users')}>
                  Populate from Site Data
                </Button>
                <Button size="small" disabled={importVoice.isPending} onClick={() => importVoice.mutate('users')}>
                  Import voice settings
                </Button>
                <Button size="small" disabled={usersSelected.size === 0} onClick={() => setBulkOpen('users')}>
                  Bulk edit ({usersSelected.size} selected)
                </Button>
                <Button size="small" onClick={() => setTemplatesOpen('user')}>
                  Templates
                </Button>
              </>
              )}
            </>
          }
          columns={[
            withSrTags({ key: 'upn', label: 'UPN', list: { filter: 'text' } }),
            { key: 'display_name', label: 'Name', list: { filter: 'text' } },
            { key: 'e164', label: 'Number', list: { filter: 'text' } },
            { key: 'number_type', label: 'Number type', list: { filter: 'choice', optionLabel: numberTypeLabel } },
            ...e911Columns,
            ...policyColumns(),
            {
              key: 'voicemail_target',
              label: 'Voicemail',
              list: { filter: 'choice', options: [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }] },
              render: (r) => {
                const vm = r.voicemail as { enabled?: boolean | null; language?: string | null } | null;
                if (vm?.enabled == null) return '—';
                return vm.enabled ? `On${vm.language ? ` (${vm.language})` : ''}` : 'Off';
              },
            },
            {
              key: 'requested_handset_model',
              label: 'Handset',
              // the model Site Data names; "needs a handset" is the Handset filter above the list
              list: { filter: 'text' },
              render: (r) => <HandsetCell needed={!!r.requested_handset} model={r.requested_handset_model as string | null} installedAt={r.handset_installed_at as string | null} />,
            },
            { key: 'migration_wave', label: 'Wave', list: { filter: 'choice' } },
            {
              key: 'calling_settings',
              label: 'Calling',
              // Read-only (no build:write, or a locked service request): the summary, not an editor.
              render: (r) =>
                canWrite ? (
                  <Button
                    size="small"
                    appearance="subtle"
                    onClick={() =>
                      setCallingSettingsFor({ endpoint: `${base}/users`, queryKey: ['users', tid, siteId], row: r })
                    }
                  >
                    {callingSettingsSummary(r)}
                  </Button>
                ) : (
                  callingSettingsSummary(r)
                ),
            },
            validationColumn,
          ]}
          fields={[...identityFields(policyFields, numberChoicesFor, { unanswered: true, siteDataLink: 'discovery_user_id' }), ...e911Fields]}
        />
      )}

      {tab === 'caps' && (
        <PagedSection
          fitScreen
          title="Common area phones"
          hint="Phones logged in permanently (lobbies, meeting rooms) - target numbers and policies. Replaces the CAPS build sheet."
          endpoint={`${base}/caps`}
          queryKey={['caps', tid, siteId]}
          params={listParams}
          fixed={{ site_id: siteId }}
          readOnly={!canWrite}
          bulkDelete={siteTools ? { noun: "common area phone", plural: "common area phones", note: "Their numbers go back to this site's free pool. Nothing is changed in Teams or in Site Data." } : undefined}
          onChanged={embedded?.onChanged}
          pageSize={500}
          selectable={siteTools}
          selected={capsSelected}
          onSelectedChange={setCapsSelected}
          onListStateChange={setCapsList}
          readRowAction={compareAction('caps')}
          headerActions={
            <>
              <BuildExportButton
                kind="caps"
                endpoint={`${base}/caps`}
                params={listParams}
                list={capsList}
                selected={capsSelected}
                sitecode={site.sitecode}
                emergencyPlace={exportEmergencyPlace}
              />
              {siteTools && (
              <>
                <Button size="small" onClick={() => setQuickAdd('caps')}>
                  Quick add
                </Button>
                <Button size="small" disabled={populate.isPending} onClick={() => populate.mutate('caps')}>
                  Populate from Site Data
                </Button>
                <Button size="small" disabled={importVoice.isPending} onClick={() => importVoice.mutate('caps')}>
                  Import voice settings
                </Button>
                <Button size="small" disabled={capsSelected.size === 0} onClick={() => setBulkOpen('caps')}>
                  Bulk edit ({capsSelected.size} selected)
                </Button>
                <Button size="small" onClick={() => setTemplatesOpen('cap')}>
                  Templates
                </Button>
              </>
              )}
            </>
          }
          columns={[
            withSrTags({ key: 'upn', label: 'UPN', list: { filter: 'text' } }),
            { key: 'display_name', label: 'Name', list: { filter: 'text' } },
            { key: 'e164', label: 'Number', list: { filter: 'text' } },
            { key: 'number_type', label: 'Number type', list: { filter: 'choice', optionLabel: numberTypeLabel } },
            { key: 'phone_model', label: 'Model', list: { filter: 'choice' } },
            ...e911Columns,
            ...policyColumns(),
            {
              key: 'calling_settings',
              label: 'Calling',
              // Read-only (no build:write, or a locked service request): the summary, not an editor.
              render: (r) =>
                canWrite ? (
                  <Button
                    size="small"
                    appearance="subtle"
                    onClick={() =>
                      setCallingSettingsFor({ endpoint: `${base}/caps`, queryKey: ['caps', tid, siteId], row: r })
                    }
                  >
                    {callingSettingsSummary(r)}
                  </Button>
                ) : (
                  callingSettingsSummary(r)
                ),
            },
            validationColumn,
          ]}
          fields={[
            ...identityFields(policyFields, numberChoicesFor, { siteDataLink: 'discovery_cap_id' }),
            ...e911Fields,
            { key: 'display_name', label: 'Display name' },
            { key: 'phone_model', label: 'Phone model' },
            { key: 'device_config_profile', label: 'Device config profile' },
            { key: 'mac_address', label: 'MAC address' },
            { key: 'serial_number', label: 'Serial number' },
            { key: 'phone_location', label: 'Location in office' },
            { key: 'lan_jack', label: 'LAN jack socket ID' },
          ]}
        />
      )}

      {tab === 'resource-accounts' && (
        <PagedSection
          fitScreen
          title="Resource accounts"
          hint="Identity + number for Auto Attendant / Call Queue resource accounts. Model a new one before it exists live, then use Request accounts below to ask the customer to create and license it - see the note below."
          endpoint={`${base}/resource-accounts`}
          queryKey={['resource-accounts', tid, siteId]}
          params={listParams}
          fixed={{ site_id: siteId }}
          readOnly={!canWrite}
          bulkDelete={siteTools ? { noun: "resource account", plural: "resource accounts", note: "Their numbers go back to this site's free pool and they are taken off their auto attendants and call queues here. Site Data keeps them (remove one from the site there), and nothing is changed in Teams." } : undefined}
          onChanged={embedded?.onChanged}
          headerActions={
            siteTools && (
              <>
                <PopulateVoiceButton disabled={populate.isPending} onClick={() => populate.mutate('resource-accounts')} />
                <Button size="small" disabled={requestAccounts.isPending} onClick={() => requestAccounts.mutate()}>
                  {requestAccounts.isPending ? 'Generating…' : 'Request accounts'}
                </Button>
                <Button size="small" onClick={() => setLinkOpen(true)}>
                  Link discovered resource account…
                </Button>
                <Button
                  size="small"
                  disabled={confirmAccounts.isPending}
                  title="Mark every resource account brought in from Site Data as designed, nothing needing changing"
                  onClick={() => confirmAccounts.mutate(undefined)}
                >
                  Confirm all imported
                </Button>
                {requestedFile && (
                  <Button
                    size="small"
                    appearance="subtle"
                    onClick={() => apiDownload(`/t/${tid}/files/${requestedFile.id}/download`, requestedFile.filename)}
                  >
                    Download request
                  </Button>
                )}
              </>
            )
          }
          emptyText="No resource accounts yet."
          columns={[
            withSrTags({ key: 'display_name', label: 'Name', list: { filter: 'text' } }),
            { key: 'kind', label: 'Kind', list: { filter: 'choice', options: filterChoices(VOICE_APP_KIND_LABELS) } },
            { key: 'upn', label: 'UPN', list: { filter: 'text' } },
            { key: 'phone_number', label: 'Number', list: { filter: 'text' } },
            ...e911Columns,
            {
              key: 'application_id',
              label: 'Status',
              render: (r) =>
                r.application_id ? (
                  <Badge appearance="tint" color="success">
                    created &amp; licensed
                  </Badge>
                ) : r.requested_at ? (
                  <Badge appearance="tint" color="warning">
                    requested {new Date(String(r.requested_at)).toLocaleDateString()}
                  </Badge>
                ) : r.designed_at ? (
                  <Badge appearance="tint" color="informative">
                    designed
                  </Badge>
                ) : (
                  <span className={ls.statusWithAction}>
                    <Badge appearance="outline" color="subtle" title="Brought in from Site Data and not checked yet. Edit it, or confirm nothing needs changing.">
                      imported
                    </Badge>
                    {canWrite && (
                      <Button size="small" appearance="transparent" disabled={confirmAccounts.isPending} onClick={() => confirmAccounts.mutate([String(r.id)])}>
                        Confirm
                      </Button>
                    )}
                  </span>
                ),
            },
          ]}
          fields={[
            { key: 'display_name', label: 'Name', required: true },
            { key: 'kind', label: 'Kind', type: 'select', options: RESOURCE_ACCOUNT_KINDS, required: true },
            { key: 'upn', label: 'Resource account UPN', placeholder: 'aa-reception@customer.com' },
            { key: 'phone_number_id', label: 'Phone number', type: 'ref', searchable: true, choices: numberChoicesFor },
            { key: 'number_type', label: 'Number type', type: 'select', options: NUMBER_TYPES },
            // With E911 on the place picker replaces the old free-text id (E911 C2); a value already typed stays until a place is chosen.
            ...(e911On ? e911Fields : [{ key: 'location_id', label: 'Emergency location ID (for shared calling)' } as FieldDef]),
            {
              key: 'voice_routing_policy_id',
              label: 'Voice routing policy',
              type: 'ref',
              choices: policyChoicesByKey.voice_routing_policy ?? [],
            },
            {
              key: 'created',
              label: 'Created & licensed (run the generated script first, then check this)',
              type: 'boolean',
            },
          ]}
        />
      )}
      {linkOpen && (
        <LinkDiscoveredResourceAccountDialog
          tid={tid}
          siteId={siteId}
          onClose={() => setLinkOpen(false)}
          onDone={() => {
            setLinkOpen(false);
            qc.invalidateQueries({ queryKey: ['resource-accounts', tid, siteId] });
            qc.invalidateQueries({ queryKey: ['call-queues', tid, siteId] });
            qc.invalidateQueries({ queryKey: ['auto-attendants', tid, siteId] });
            qc.invalidateQueries({ queryKey: ['build-summary', tid] });
          }}
        />
      )}
      {tab === 'resource-accounts' && (
        <Card className={s.card}>
          <Text size={200} className={s.muted}>
            New-CsOnlineApplicationInstance always needs a Phone System license applied by a
            User/Global Admin - a role a Teams Administrator doesn't have. Model the account here
            first (name, phone number, and an Auto Attendant/Call Queue linked to it - all before
            it exists live), then click "Request accounts" to generate a document for the
            customer listing what to create and license. Once it's live, the next Discovery sync
            detects it automatically and moves the row to "created &amp; licensed" - no manual
            step needed. The toggle in the edit dialog is a fallback for when the account was
            already created before a formal request, or you want to unblock a row immediately.
          </Text>
        </Card>
      )}

      {tab === 'shared-calling-policies' && (
        <PagedSection
          fitScreen
          title="Shared calling policies"
          hint="Manage the TeamsSharedCallingRoutingPolicy objects themselves - name, resource account (used as outbound/callback caller ID), and emergency callback numbers. Grant an existing policy to a user on the Users/CAPs tab's Policies field."
          endpoint={`${base}/shared-calling-policies`}
          queryKey={['shared-calling-policies', tid, siteId]}
          params={listParams}
          fixed={{ site_id: siteId }}
          readOnly={!canWrite}
          bulkDelete={siteTools ? { noun: "shared calling policy", plural: "shared calling policies", note: "Nothing is changed in Teams." } : undefined}
          onChanged={embedded?.onChanged}
          emptyText="No Shared Calling policies yet - add one, or Populate from Teams."
          headerActions={siteTools ? <SharedCallingPopulateButton base={base} siteId={siteId} onDone={() => void qc.invalidateQueries({ queryKey: ['shared-calling-policies', tid, siteId] })} /> : undefined}
          columns={[
            withSrTags({ key: 'name', label: 'Name', list: { filter: 'text' } }),
            {
              key: 'resource_account_id',
              label: 'Resource account',
              list: { filter: 'text' },
              render: (r) => resourceAccountChoices.find((c) => c.value === r.resource_account_id)?.label ?? '—',
            },
            {
              key: 'emergency_numbers',
              label: 'Emergency numbers',
              render: (r) => ((r.emergency_numbers as string[] | null)?.length ?? 0) + ' set',
            },
          ]}
          fields={[
            { key: 'name', label: 'Name', required: true },
            { key: 'resource_account_id', label: 'Resource account', type: 'ref', choices: resourceAccountChoices },
            { key: 'emergency_numbers', label: 'Emergency numbers (one per line)', type: 'string-array', full: true, placeholder: '+14255556677' },
            { key: 'description', label: 'Description' },
          ]}
        />
      )}
      {tab === 'shared-calling-policies' && (
        <Card className={s.card}>
          <Text size={200} className={s.muted}>
            Per Microsoft's Shared Calling setup guide, a user granted a Shared Calling policy
            must not also have a phone number assigned - Design & Build already enforces this on
            the Users/CAPs tabs by disabling the Number fields once a Shared Calling Policy is
            set there. The linked resource account's phone number must have an emergency location
            assigned (see the Resource accounts tab's "Emergency location ID" field), and the
            emergency numbers here must be the same number type/country as it.
          </Text>
        </Card>
      )}

      {tab === 'call-queues' && (
        <PagedSection
          fitScreen
          title="Call queues"
          hint="Routing, agents and overflow/timeout behaviour for Call Queue resource accounts. Populate from Site Data brings in the site's call queues, auto attendants and resource accounts together."
          endpoint={`${base}/call-queues`}
          queryKey={['call-queues', tid, siteId]}
          params={listParams}
          fixed={{ site_id: siteId }}
          readOnly={!canWrite}
          headerActions={
            siteTools ? (
              <>
                <PopulateVoiceButton disabled={populate.isPending} onClick={() => populate.mutate('resource-accounts')} />
                <CopyToSiteDataButton base={base} kind="call-queues" siteId={siteId} onDone={() => qc.invalidateQueries({ queryKey: ['flows', tid, siteId] })} />
                <RefreshAllVoiceAppsButton base={base} siteId={siteId} onDone={refreshedVoiceApps} />
              </>
            ) : undefined
          }
          bulkDelete={siteTools ? { noun: "call queue", plural: "call queues", note: "Their resource accounts stay. Nothing is changed in Teams." } : undefined}
          onChanged={embedded?.onChanged}
          emptyText="No call queues yet - add one, or Populate from Site Data."
          columns={[
            withSrTags({ key: 'name', label: 'Name', list: { filter: 'text' } }),
            {
              key: 'needs',
              label: 'Needs',
              render: (r) => <VoiceAppNeedsCell name={String(r.name)} needs={voiceAppNeeds.get(String(r.id))} siteId={siteId} canDeploy={canDeployFromHere} />,
            },
            { key: 'routing_method', label: 'Routing', list: { filter: 'choice' } },
            { key: 'agent_alert_time', label: 'Alert (s)', list: {} },
            {
              key: 'agents',
              label: 'Agents',
              // people, plus any groups whose members answer
              render: (r) => {
                const people = Array.isArray(r.agents) ? (r.agents as string[]).length : 0;
                const groups = Array.isArray(r.distribution_lists) ? (r.distribution_lists as string[]).length : 0;
                return groups ? `${people} + ${groups} group${groups === 1 ? '' : 's'}` : people;
              },
            },
            {
              key: 'overflow',
              label: 'Overflow',
              list: { filter: 'choice' },
              render: (r) => (r.overflow as CallQueueActionSettings | null)?.action ?? '—',
            },
            {
              key: 'timeout',
              label: 'Timeout',
              list: { filter: 'choice' },
              render: (r) => (r.timeout as CallQueueActionSettings | null)?.action ?? '—',
            },
            {
              key: 'no_agent_action',
              label: 'No agents',
              list: { filter: 'choice' },
              render: (r) => (r.no_agent_action as CallQueueActionSettings | null)?.action ?? '—',
            },
            {
              key: 'settings',
              label: 'Agents / overflow / timeout',
              render: (r) =>
                canWrite ? (
                  <Button size="small" appearance="subtle" onClick={() => setCallQueueSettingsFor(r)}>
                    Configure…
                  </Button>
                ) : (
                  '—'
                ),
            },
            {
              key: 'access',
              label: 'Access',
              render: (r) =>
                canWrite ? (
                  <Button size="small" appearance="subtle" onClick={() => setAccessFor({ kind: 'call_queue', row: r })}>
                    {Array.isArray(r.authorized_users) ? `${(r.authorized_users as unknown[]).length} authorised` : 'Access…'}
                  </Button>
                ) : (
                  '—'
                ),
            },
            {
              key: 'call_flow',
              label: 'Call flow',
              render: (r) => (
                <Button size="small" appearance="subtle" onClick={() => setCqFlowFor(r)}>
                  View diagram
                </Button>
              ),
            },
            {
              key: 'refresh',
              label: 'From Teams',
              render: (r) =>
                canWrite ? (
                  <RefreshFromTeamsButton
                    base={base}
                    kind="call-queues"
                    row={r as { id: string; name: string; discovery_voice_app_id?: string | null }}
                    onDone={() => {
                      qc.invalidateQueries({ queryKey: ['call-queues', tid, siteId] });
                      qc.invalidateQueries({ queryKey: ['build-issues', tid, siteId] });
                    }}
                  />
                ) : (
                  '—'
                ),
            },
            {
              key: 'site_data',
              label: 'Site Data',
              render: (r) =>
                siteTools ? (
                  <CopyToSiteDataButton
                    base={base}
                    kind="call-queues"
                    siteId={siteId}
                    row={r as { id: string; name: string }}
                    onDone={() => qc.invalidateQueries({ queryKey: ['flows', tid, siteId] })}
                  />
                ) : (
                  '—'
                ),
            },
          ]}
          fields={[
            { key: 'name', label: 'Name', required: true },
            { key: 'rename_site_data', label: 'When the name changes, rename it in Site Data too', type: 'boolean', default: 'true', editOnly: true },
            { key: 'routing_method', label: 'Routing method', type: 'select', options: CALL_QUEUE_ROUTING_METHODS },
            { key: 'agent_alert_time', label: 'Agent alert time (seconds, 15-180)', type: 'number' },
            { key: 'presence_based_routing', label: 'Presence-based routing', type: 'boolean' },
            { key: 'language_id', label: 'Language ID (required if overflow/timeout/no-agent uses Shared Voicemail)' },
            { key: 'notes', label: 'Notes', type: 'textarea', full: true },
          ]}
        />
      )}

      {tab === 'auto-attendants' && (
        <PagedSection
          fitScreen
          title="Auto attendants"
          hint="Language/voice and the real call-flow menu (business hours, after hours, holidays) for Auto Attendant resource accounts. Populate from Site Data brings in the site's auto attendants, call queues and resource accounts together, from the wizard's answers or the live tenant; for a greenfield site, add one by hand and link resource accounts to it in Configure… - it just won't get a phone number until that account is created and licensed."
          endpoint={`${base}/auto-attendants`}
          queryKey={['auto-attendants', tid, siteId]}
          params={listParams}
          fixed={{ site_id: siteId }}
          readOnly={!canWrite}
          headerActions={
            siteTools ? (
              <>
                <PopulateVoiceButton disabled={populate.isPending} onClick={() => populate.mutate('resource-accounts')} />
                <CopyToSiteDataButton base={base} kind="auto-attendants" siteId={siteId} onDone={() => qc.invalidateQueries({ queryKey: ['flows', tid, siteId] })} />
                <RefreshAllVoiceAppsButton base={base} siteId={siteId} onDone={refreshedVoiceApps} />
              </>
            ) : undefined
          }
          bulkDelete={siteTools ? { noun: "auto attendant", plural: "auto attendants", note: "Their resource accounts stay. Nothing is changed in Teams." } : undefined}
          onChanged={embedded?.onChanged}
          emptyText="No auto attendants yet - add one, or Populate from Site Data."
          columns={[
            withSrTags({ key: 'name', label: 'Name', list: { filter: 'text' } }),
            {
              key: 'needs',
              label: 'Needs',
              render: (r) => <VoiceAppNeedsCell name={String(r.name)} needs={voiceAppNeeds.get(String(r.id))} siteId={siteId} canDeploy={canDeployFromHere} />,
            },
            { key: 'language_id', label: 'Language', list: { filter: 'choice' } },
            { key: 'time_zone_id', label: 'Time zone', list: { filter: 'choice' } },
            { key: 'voice_id', label: 'Voice', list: { filter: 'choice' } },
            {
              key: 'default_call_flow',
              label: 'Business hours menu',
              render: (r) => {
                const cf = r.default_call_flow as AutoAttendantCallFlow | null;
                return cf ? `${cf.menu.options.length} option${cf.menu.options.length === 1 ? '' : 's'}` : '—';
              },
            },
            {
              key: 'after_hours',
              label: 'After hours',
              render: (r) => (r.after_hours_call_flow ? 'Configured' : '—'),
            },
            {
              key: 'holidays',
              label: 'Holidays',
              render: (r) => (Array.isArray(r.holiday_call_flows) ? (r.holiday_call_flows as unknown[]).length : 0),
            },
            {
              key: 'settings',
              label: 'Menu editor',
              render: (r) =>
                canWrite ? (
                  <Button size="small" appearance="subtle" onClick={() => setAaSettingsFor(r)}>
                    Configure…
                  </Button>
                ) : (
                  '—'
                ),
            },
            {
              key: 'access',
              label: 'Access',
              render: (r) =>
                canWrite ? (
                  <Button size="small" appearance="subtle" onClick={() => setAccessFor({ kind: 'auto_attendant', row: r })}>
                    {Array.isArray(r.authorized_users) ? `${(r.authorized_users as unknown[]).length} authorised` : 'Access…'}
                  </Button>
                ) : (
                  '—'
                ),
            },
            {
              key: 'call_flow',
              label: 'Call flow',
              render: (r) => (
                <Button size="small" appearance="subtle" onClick={() => setAaFlowFor(r)}>
                  View diagram
                </Button>
              ),
            },
            {
              key: 'refresh',
              label: 'From Teams',
              render: (r) =>
                canWrite ? (
                  <RefreshFromTeamsButton
                    base={base}
                    kind="auto-attendants"
                    row={r as { id: string; name: string; discovery_voice_app_id?: string | null }}
                    onDone={() => {
                      qc.invalidateQueries({ queryKey: ['auto-attendants', tid, siteId] });
                      qc.invalidateQueries({ queryKey: ['build-issues', tid, siteId] });
                    }}
                  />
                ) : (
                  '—'
                ),
            },
            {
              key: 'site_data',
              label: 'Site Data',
              render: (r) =>
                siteTools ? (
                  <CopyToSiteDataButton
                    base={base}
                    kind="auto-attendants"
                    siteId={siteId}
                    row={r as { id: string; name: string }}
                    onDone={() => qc.invalidateQueries({ queryKey: ['flows', tid, siteId] })}
                  />
                ) : (
                  '—'
                ),
            },
          ]}
          fields={[
            { key: 'name', label: 'Name', required: true },
            { key: 'rename_site_data', label: 'When the name changes, rename it in Site Data too', type: 'boolean', default: 'true', editOnly: true },
            { key: 'language_id', label: 'Language', type: 'ref', choices: AA_LANGUAGE_CHOICES },
            { key: 'time_zone_id', label: 'Time zone', type: 'ref', choices: AA_TIME_ZONE_CHOICES },
            { key: 'voice_id', label: 'Voice', type: 'radio', options: ['Male', 'Female'] },
            { key: 'voice_response_enabled', label: 'Voice response (callers can speak their choice)', type: 'boolean' },
            { key: 'notes', label: 'Notes', type: 'textarea', full: true },
          ]}
        />
      )}

    </Shell>
  );
}

export type { BuildEmbedding, BuildTab } from './build/buildShared';

/** The one Populate for voice: the same button on the Resource accounts, Auto attendants and Call queues tabs, filling all three. */
function PopulateVoiceButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <Tooltip relationship="description" content="Brings this site's resource accounts, auto attendants and call queues from Site Data into all three tabs. Rows already here are kept.">
      <Button size="small" disabled={disabled} onClick={onClick}>
        Populate from Site Data
      </Button>
    </Tooltip>
  );
}
