import { useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Spinner, Tab, TabList, Text , makeStyles, shorthands, tokens } from '@fluentui/react-components';
import { ArrowLeftRegular, ArrowUploadRegular, WarningRegular } from '@fluentui/react-icons';
import { portDue, portStageText, E911_MAIN_PLACE, CALLER_ID_OPTIONS, FLOW_KINDS, NETWORK_LOCATIONS, NETWORK_SCOPES, NETWORK_TYPES, NUMBER_RANGE_KINDS, NUMBER_RANGE_KIND_LABELS, type NumberRangeKind, RESOURCE_ACCOUNT_KINDS, VOICEMAIL_PROMPT_LANGUAGES, type AutoAttendantWizardAnswers, type CallQueueWizardAnswers, type Paginated, type TenantUserSummary, callFlowDefaultsForSite, visualFlowFromRows, type VisualCallFlow, type VisualFlowRow } from '@tvmf/shared';
import { api, ApiError } from '../api';
import { fetchAvailableNumbers } from '../lib/fetchAllPages';
import { useAuth } from '../auth';
import { AutoAttendantWizard } from '../components/AutoAttendantWizard';
import { CallQueueWizard } from '../components/CallQueueWizard';
import { ImportRangesDialog } from '../components/ImportRangesDialog';
import { BulkRangesDialog } from '../components/BulkRangesDialog';
import { ImportUsersDialog } from '../components/ImportUsersDialog';
import { Page } from '../components/Page';
import { WizardTiles, useTeamChoices } from '../components/WizardTiles';
import { CallFlowsPreviewWizard, PreviewBadge } from '../components/CallFlowsPreviewWizard';
import { useNotify } from '../hooks/useNotify';
import { BulkEditDialog, filterChoices, LoadError, NoTenant, PagedSection, useRecordStyles, type Choice, type FieldDef, type Row } from '../components/records';
import { RelinkUsersButton, TAB_LABEL, isFlowStale, TABS, numKey, type SiteSummary, type TabKey } from './site/siteShared';
import { OverviewTab, NetworkDiagramCard } from './site/siteOverview';
import { HandsetCell, HandsetListFilterDropdown, HandsetTrackerCard, type HandsetListFilter } from './site/siteHandsets';
import { SiteSuggestionsCard } from './discovery/siteSuggestions';
import { SiteChangesCard, SiteReviewBar } from './site/siteReview';
import { SiteNextSteps } from './site/siteNextSteps';
import { goLiveQueryKey, SiteGoLive } from './site/siteGoLive';
import { SiteE911Card } from './site/siteE911';
import { EmergencyLocationsTab } from './site/siteEmergencyLocations';
import { NumberInventory, FlowImportButton, RaNumbersButton } from './site/siteNumbers';
import { siteCapFields, siteUserFields } from './site/siteFields';


/** The Tenant column's filter: linked to a Microsoft 365 account, linked but the account is disabled, or not linked. */
const TENANT_LINK_CHOICES = [
  { value: 'linked', label: 'Linked' },
  { value: 'disabled', label: 'Disabled' },
  { value: 'not_linked', label: 'Not linked' },
];
const VOICE_APP_KIND_CHOICES = [
  { value: 'auto_attendant', label: 'Auto attendant' },
  { value: 'call_queue', label: 'Call queue' },
];
const useLocalStyles = makeStyles({
  inlineFlexItemsCenterGap6: { display: "inline-flex", ...shorthands.gap('6px'), alignItems: "center" },
  flexWrapGap4: { display: "flex", ...shorthands.gap('4px'), flexWrap: "wrap" },
  mutedText: { color: tokens.colorNeutralForeground3 },
});


export function SiteWorkspace() {
  const ls = useLocalStyles();
  const s = useRecordStyles();
  const { siteId = '' } = useParams();
  const { activeTenantId, can, me } = useAuth();
  const notify = useNotify();
  const qc = useQueryClient();
  // ?tab=ranges opens the site on that tab (the Number porting screen's Back button uses it); otherwise Overview.
  const [searchParams] = useSearchParams();
  // The Call flows tab is now part of Auto attendants & call queues: an old ?tab=flows link opens that.
  const wantedTab = searchParams.get('tab') === 'flows' ? 'voice-apps' : searchParams.get('tab');
  const [tab, setTab] = useState<TabKey>((TABS as readonly string[]).includes(wantedTab ?? '') ? (wantedTab as TabKey) : 'overview');
  const [importOpen, setImportOpen] = useState(false);
  const [importCapsOpen, setImportCapsOpen] = useState(false);
  const [importRangesOpen, setImportRangesOpen] = useState(false);
  // ranges ticked for "Change selected" (bug report "Number Range Import from Excel")
  const [rangesSelected, setRangesSelected] = useState<Set<string>>(new Set());
  const [bulkRangesOpen, setBulkRangesOpen] = useState(false);

  const tid = activeTenantId;
  const base = `/t/${tid}/discovery`;

  const summary = useQuery({
    queryKey: ['site-summary', tid, siteId],
    enabled: !!tid && !!siteId,
    queryFn: () => api<SiteSummary>(`${base}/sites/${siteId}`),
  });
  // Where each subnet is, for E911 (C1): the site's addresses and places, offered on the Subnets form while E911 is on.
  const e911PlaceChoices = useQuery({
    queryKey: ['e911-place-choices', tid, siteId],
    enabled: !!tid && !!siteId && !!summary.data?.e911.on,
    queryFn: () => api<Choice[]>(`${base}/sites/${siteId}/e911/places`),
  });

  // Available numbers for this site, for the phone-number pickers: every page of them, not only the first 200.
  const avail = useQuery({
    queryKey: ['site-avail-numbers', tid, siteId],
    enabled: !!tid && !!siteId,
    queryFn: () => fetchAvailableNumbers(base, siteId),
  });

  const availableChoices: Choice[] = useMemo(
    () => (avail.data?.items ?? []).map((n) => ({ value: n.id, label: n.e164 })),
    [avail.data],
  );

  // This site's resource accounts, for the AA/CQ wizard's "which phone
  // identity will answer this" picker - a light, separate query from the
  // Resource accounts tab's own paginated list, since the wizard needs
  // every row up front rather than one page at a time.
  const siteResourceAccounts = useQuery({
    queryKey: ['site-ras-lite', tid, siteId],
    enabled: !!tid && !!siteId,
    queryFn: () => api<Paginated<{ id: string; name: string }>>(`${base}/resource-accounts?siteId=${siteId}&limit=200`),
  });
  const siteVoiceApps = useQuery({
    queryKey: ['voice-apps-choices', tid, siteId],
    queryFn: () =>
      api<Paginated<{ id: string; name: string; kind: string; resource_accounts: { numbers: string[] }[]; call_flow: Row | null; }>>(`${base}/voice-apps?siteId=${siteId}&limit=200`),
  });
  const voiceAppChoices: Choice[] = useMemo(
    () => (siteVoiceApps.data?.items ?? []).map((v) => ({ value: v.id, label: `${v.name} (${v.kind === 'call_queue' ? 'call queue' : 'auto attendant'})` })),
    [siteVoiceApps.data],
  );
  const resourceAccountChoices: Choice[] = useMemo(
    () => (siteResourceAccounts.data?.items ?? []).map((r) => ({ value: r.id, label: r.name })),
    [siteResourceAccounts.data],
  );

  // Shares WizardTiles' own query/cache (same queryKey) - the "edit an
  // existing wizard capture" flow below needs the same "department/team"
  // suggestions the "New" tiles already fetch, without a second network call.
  const teamChoices = useTeamChoices(tid ?? '', siteId);
  // The wizard-captured Call flows row currently reopened for editing (see
  // onEditRow on the flows PagedSection below) - null when nothing's open.
  const [editingFlow, setEditingFlow] = useState<Row | null>(null);
  // Call Flows (preview): engineers only while it is a preview (decided 10 Nov 2026)
  const [previewOpen, setPreviewOpen] = useState(false);
  const canPreview = !!me && me.role !== 'CUSTOMER';
  /** A saved Call flow reopened: one made in Call Flows (preview) opens there (step 4), anything else in its classic wizard. */
  const [previewEdit, setPreviewEdit] = useState<{ flowId: string; flow: VisualCallFlow; straightToQueue: boolean; number: string | null; notice?: string } | null>(null);
  /** `notice`: why this flow opened by itself (the number typed in a new call flow already answers it) - shown in the wizard */
  const openFlow = async (flow: Row, notice?: string) => {
    if (flow.editor !== 'call-flows' || !canPreview || !tid) {
      if (notice) notify('You’re changing an existing call flow', { body: notice, intent: 'warning' });
      setEditingFlow(flow);
      return;
    }
    try {
      const rows = (await api<Paginated<VisualFlowRow & { voice_app_id: string | null }>>(`${base}/flows?siteId=${siteId}&limit=200`)).items;
      const site = summary.data?.site as { country?: string | null; address?: string | null } | undefined;
      const r = visualFlowFromRows(flow as unknown as VisualFlowRow, rows, { timeZoneId: callFlowDefaultsForSite(site ?? {}).timeZoneId });
      if (!r.ok) {
        notify(notice ? 'You’re changing an existing call flow' : 'Opened in the classic wizard', { body: `${notice ? `${notice} ` : ''}The preview can't show all of it, so it opened in the classic wizard: ${r.reasons.join(' ')}`, intent: notice ? 'warning' : 'info' });
        setEditingFlow(flow);
        return;
      }
      const top = rows.find((x) => x.id === r.top.id);
      const app = siteVoiceApps.data?.items.find((a) => a.id === top?.voice_app_id);
      setPreviewEdit({ flowId: r.top.id, flow: r.flow, straightToQueue: r.straightToQueue, number: app?.resource_accounts.flatMap((ra) => ra.numbers)[0] ?? null, notice });
    } catch (e) {
      notify('Couldn’t open the call flow', { body: e instanceof ApiError ? e.message : 'Try again.', intent: 'error' });
    }
  };
  /** A number already answering a call flow: open that flow instead (`jumped`: the wizard did it by itself, so say so). */
  const openVoiceAppFlow = (voiceAppId: string, jumped?: boolean) => {
    const app = siteVoiceApps.data?.items.find((a) => a.id === voiceAppId);
    if (!app) return;
    const notice = jumped ? `The number you typed already answers "${app.name}", so that call flow opened instead of a new one. Changes you save here change "${app.name}".` : undefined;
    if (app.call_flow?.wizard_answers) void openFlow(app.call_flow, notice);
    else {
      if (notice) notify('You’re changing an existing call flow', { body: notice, intent: 'warning' });
      setDesignFor({ id: app.id, name: app.name, kind: app.kind as 'auto_attendant' | 'call_queue', resourceAccountId: null });
    }
  };
  const [designFor, setDesignFor] = useState<{ id: string; name: string; kind: 'auto_attendant' | 'call_queue'; resourceAccountId: string | null } | null>(null);

  const numberChoicesFor = (row: Row | null): Choice[] => {
    const cur =
      row && row.phone_number_id
        ? [{ value: String(row.phone_number_id), label: `${row.phone_number} (current)` }]
        : [];
    return [...cur, ...availableChoices];
  };

  // Bulk edit: select many rows (checkboxes, records.tsx), set a handful of
  // fields once in one dialog, apply to every selected row in a single
  // PATCH .../bulk request - see TelephonyService.bulkUpdateUsers/Caps,
  // shared with Design & Build's identical flow via applyBulkPatch.
  const [usersSelected, setUsersSelected] = useState<Set<string>>(new Set());
  const [usersHandset, setUsersHandset] = useState<HandsetListFilter>('');
  const [capsSelected, setCapsSelected] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState<'users' | 'caps' | null>(null);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const bulkSave = useMutation({
    mutationFn: ({ kind, ids, patch }: { kind: 'users' | 'caps'; ids: string[]; patch: Record<string, unknown> }) =>
      api<{ updated: number }>(`${base}/${kind}/bulk`, { method: 'PATCH', body: JSON.stringify({ ids, patch }) }),
    onSuccess: (_, vars) => {
      setBulkOpen(null);
      setBulkError(null);
      if (vars.kind === 'users') setUsersSelected(new Set());
      else setCapsSelected(new Set());
      qc.invalidateQueries({ queryKey: [vars.kind, tid, siteId] });
      refreshSummary();
    },
    onError: (e) => setBulkError(e instanceof ApiError ? e.message : 'Bulk update failed'),
  });

  if (!tid) return <NoTenant />;
  if (summary.isLoading) return <Spinner label="Loading site…" />;
  if (summary.isError) return <LoadError message={(summary.error as Error).message} />;

  const { site, review, pendingChanges, callingPolicies, numberSummary, overview, contactUsers, e911 } = summary.data!;
  const canReview = can('discovery:review');
  // Nothing is locked by the review: data keeps changing until the migration, and changes after submission are tracked.
  const locked = !can('discovery:write');
  const canManageOverview = can('discovery:sites:manage');

  const policyChoices: Choice[] = callingPolicies.map((p) => ({ value: p.id, label: p.name }));
  const policyName = (id: unknown) => callingPolicies.find((p) => p.id === id)?.name ?? '—';
  const yesNo = (v: unknown) => (v ? 'Yes' : 'No');

  // Anything that changes users or numbers also changes which numbers are free, so the pickers' list is read again too.
  // An auto attendant or call queue and its call flow are one row: anything that changes either refreshes both lists.
  const refreshVoiceApps = () => {
    refreshSummary();
    void siteVoiceApps.refetch();
    qc.invalidateQueries({ queryKey: ['voice-apps', tid, siteId] });
    qc.invalidateQueries({ queryKey: ['flows', tid, siteId] });
  };
  const refreshSummary = () => {
    qc.invalidateQueries({ queryKey: ['site-avail-numbers', tid, siteId] });
    if (tid) qc.invalidateQueries({ queryKey: goLiveQueryKey(tid, siteId) });
    return summary.refetch();
  };

  // Fields bulk edit exposes - the Users/CAPs fields above minus upn,
  // display_name, phone_number_id and requested_number, which are per-row-
  // unique identifiers (see discoveryUserBulkPatchSchema/
  // discoveryCapBulkPatchSchema, packages/shared/src/dto.ts).
  const userBulkFields: FieldDef[] = [
    { key: 'calling_policy_id', label: 'Calling policy', type: 'ref', choices: policyChoices },
    { key: 'caller_id', label: 'Caller ID', type: 'select', options: CALLER_ID_OPTIONS },
    { key: 'voicemail_enabled', label: 'Voicemail enabled', type: 'boolean' },
    {
      key: 'voicemail_language',
      label: 'Voicemail language',
      type: 'ref',
      choices: VOICEMAIL_PROMPT_LANGUAGES.map((l) => ({ value: l.code, label: `${l.label} (${l.code})` })),
    },
    { key: 'requires_handset', label: 'Requires a physical handset', type: 'boolean' },
    { key: 'handset_model', label: 'Handset model' },
    { key: 'access_port_id', label: 'Access port ID' },
    { key: 'comments', label: 'Comments', type: 'textarea', full: true },
  ];
  const capBulkFields: FieldDef[] = [
    { key: 'device_model', label: 'Device model' },
    { key: 'calling_policy_id', label: 'Calling policy', type: 'ref', choices: policyChoices },
    { key: 'caller_id', label: 'Caller ID', type: 'select', options: CALLER_ID_OPTIONS },
    { key: 'access_port_id', label: 'Access port ID' },
    { key: 'comments', label: 'Comments', type: 'textarea', full: true },
  ];

  return (
    <Page
      title={site.name || site.sitecode}
      subtitle={[site.sitecode, site.address, site.country].filter(Boolean).join(' · ')}
      actions={
        <Link to="/data-collection">
          <Button appearance="subtle" icon={<ArrowLeftRegular />}>
            All sites
          </Button>
        </Link>
      }
    >
      <div className={s.summary}>
        <Text size={200}>
          Numbers: <b>{numberSummary.total}</b>
        </Text>
        <Text size={200}>
          Available: <b>{numberSummary.available}</b>
        </Text>
        <Text size={200}>
          Reserved: <b>{numberSummary.reserved}</b>
        </Text>
        <Text size={200}>
          Parked: <b>{numberSummary.parked}</b>
        </Text>
        <Text size={200}>
          Assigned: <b>{numberSummary.assigned}</b>
        </Text>
        {tid && <SiteGoLive tenantId={tid} siteId={siteId} onChange={canManageOverview && tab !== 'overview' ? () => setTab('overview') : undefined} />}
      </div>

      {site.mode === 'project' && tid && <SiteNextSteps tenantId={tid} siteId={siteId} review={review.status} canSeeBuild={can('build:read')} />}

      <SiteReviewBar
        base={base}
        siteId={siteId}
        review={review}
        pendingChanges={pendingChanges}
        canWrite={can('discovery:write')}
        canReview={canReview}
        onChanged={refreshSummary}
      />
      {canReview && pendingChanges > 0 && <SiteChangesCard base={base} siteId={siteId} pendingChanges={pendingChanges} onChanged={refreshSummary} />}

      <BulkEditDialog
        open={bulkOpen !== null}
        onOpenChange={(o) => !o && setBulkOpen(null)}
        kindLabel={bulkOpen === 'caps' ? 'common area phones' : 'users'}
        fields={bulkOpen === 'caps' ? capBulkFields : userBulkFields}
        count={bulkOpen === 'caps' ? capsSelected.size : usersSelected.size}
        saving={bulkSave.isPending}
        error={bulkError}
        onSave={(patch) => {
          if (!bulkOpen) return;
          const ids = [...(bulkOpen === 'caps' ? capsSelected : usersSelected)];
          bulkSave.mutate({ kind: bulkOpen, ids, patch });
        }}
      />

      <SiteSuggestionsCard siteId={siteId} sitecode={site.sitecode} locked={locked} onAdded={refreshSummary} />

      <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as TabKey)}>
        {TABS.filter((t) => t !== 'e911' || e911.on).map((t) => (
          <Tab key={t} value={t}>
            {TAB_LABEL[t]}
          </Tab>
        ))}
      </TabList>

      {tab === 'overview' && (
        <>
          <OverviewTab
            base={base}
            siteId={siteId}
            overview={overview}
            contactUsers={contactUsers}
            canEdit={canManageOverview}
            locked={locked}
            onSaved={refreshSummary}
          />
          <HandsetTrackerCard base={base} siteId={siteId} canEdit={canManageOverview} />
        </>
      )}

      {tab === 'ranges' && (
        <PagedSection
          title="Number ranges"
          hint="Creating a range generates its individual numbers into this site's inventory. Use Number porting to track LOA/CSR documents for a port."
          endpoint={`${base}/number-ranges`}
          queryKey={['ranges', tid, siteId]}
          params={{ siteId }}
          fixed={{ sitecode: site.sitecode }}
          readOnly={locked}
          onChanged={refreshSummary}
          selectable={!locked}
          selected={rangesSelected}
          onSelectedChange={setRangesSelected}
          headerActions={
            <>
              {!locked && (
                <Button size="small" icon={<ArrowUploadRegular />} onClick={() => setImportRangesOpen(true)}>
                  Import from Excel…
                </Button>
              )}
              {!locked && (
                <Button size="small" disabled={rangesSelected.size === 0} onClick={() => setBulkRangesOpen(true)}>
                  Change selected ({rangesSelected.size})
                </Button>
              )}
              <Link to={`/data-collection/sites/${siteId}/number-porting`}>
                <Button size="small">Number porting</Button>
              </Link>
            </>
          }
          columns={[
            { key: 'range_start', label: 'From', list: { filter: 'text' } },
            { key: 'range_end', label: 'To', list: { filter: 'text' } },
            { key: 'kind', label: 'Number transition', list: { filter: 'choice', options: filterChoices(NUMBER_RANGE_KIND_LABELS) }, render: (r) => NUMBER_RANGE_KIND_LABELS[r.kind as NumberRangeKind] ?? String(r.kind ?? '—') },
            {
              key: 'size',
              label: 'Numbers',
              list: {},
              render: (r) => String((r as Row & { counts: { total: number } }).counts?.total ?? 0),
            },
            {
              key: 'assigned',
              label: 'Assigned',
              list: {},
              render: (r) =>
                String((r as Row & { counts: { assigned: number } }).counts?.assigned ?? 0),
            },
            { key: 'carrier', label: 'Carrier', list: { filter: 'choice' } },
            {
              key: 'new_carrier',
              label: 'Moving to',
              list: { filter: 'choice' },
              render: (r) => (r.kind === 'port' ? ((r.new_carrier as string | null) ?? '—') : '—'),
            },
            {
              key: 'port_status',
              label: 'Port status',
              list: { filter: 'choice', optionLabel: (v) => v.replace(/_/g, ' ') },
              render: (r) => {
                if (r.kind === 'retain') return 'not applicable';
                if (r.kind !== 'port') return r.port_status ? String(r.port_status).replace(/_/g, ' ') : '—';
                const due = portDue(r as never, new Date().toISOString().slice(0, 10));
                return (
                  <span>
                    {portStageText(r as never)}
                    {due && (
                      <>
                        {' '}
                        <Badge appearance="tint" color="warning" size="small" title="The scheduled port date has arrived. Confirm on the Number porting page when the port completes.">
                          confirm port
                        </Badge>
                      </>
                    )}
                  </span>
                );
              },
            },
          ]}
          fields={[
            { key: 'range_start', label: 'Range start', required: true, placeholder: '19133743250' },
            { key: 'range_end', label: 'Range end', required: true, placeholder: '19133743257' },
            { key: 'kind', label: 'Number transition', type: 'select', options: NUMBER_RANGE_KINDS, optionLabels: NUMBER_RANGE_KIND_LABELS, required: true },
            { key: 'carrier', label: 'Carrier (where the numbers are now)' },
            { key: 'new_carrier', label: 'New carrier (port-in: where they are moving to)', placeholder: 'Required for a port-in', disabledWhen: (v) => v.kind !== 'port' },
            { key: 'comments', label: 'Comments', type: 'textarea', full: true },
          ]}
        />
      )}

      {tab === 'numbers' && (
        <NumberInventory base={base} siteId={siteId} sitecode={site.sitecode} operations={site.mode === 'operations'} canPark={canReview} locked={locked} onChanged={refreshSummary} />
      )}

      {tab === 'users' && (
        <PagedSection
          title="Users"
          bulkDelete={{ noun: 'user', plural: 'users', note: "Their phone numbers go back to this site's free pool. Anything already populated into Design & Build stays there, unlinked." }}
          hint="Teams users with Enterprise Voice. Each holds at most one number from this site's inventory."
          endpoint={`${base}/users`}
          queryKey={['users', tid, siteId]}
          params={{ siteId, handset: usersHandset || undefined }}
          fixed={{ site_id: siteId }}
          readOnly={locked}
          onChanged={refreshSummary}
          selectable={!locked}
          selected={usersSelected}
          onSelectedChange={setUsersSelected}
          headerActions={
            <>
              <HandsetListFilterDropdown value={usersHandset} onChange={setUsersHandset} />
              <RelinkUsersButton
                base={base}
                siteId={siteId}
                disabled={locked}
                onDone={() => {
                  qc.invalidateQueries({ queryKey: ['users', tid, siteId] });
                  refreshSummary();
                }}
              />
              {!locked && (
                <Button
                  size="small"
                  icon={<ArrowUploadRegular />}
                  onClick={() => setImportOpen(true)}
                >
                  Import from Excel…
                </Button>
              )}
              {!locked && (
                <Button size="small" disabled={usersSelected.size === 0} onClick={() => setBulkOpen('users')}>
                  Bulk edit ({usersSelected.size} selected)
                </Button>
              )}
            </>
          }
          columns={[
            { key: 'upn', label: 'UPN', list: { filter: 'text' } },
            { key: 'display_name', label: 'Name', list: { filter: 'text' } },
            {
              key: 'phone_number',
              label: 'Number',
              list: { filter: 'text' },
              render: (r) => {
                const linked = (r.phone_number as string | null) ?? null;
                const requested = (r.requested_number as string | null) ?? null;
                const mismatch =
                  requested &&
                  numKey(requested) !== numKey(linked ?? '') &&
                  numKey(requested) !== '';
                return (
                  <span className={ls.inlineFlexItemsCenterGap6}>
                    {linked ?? '—'}
                    {mismatch && (
                      <Badge
                        appearance="tint"
                        color="warning"
                        size="small"
                        icon={<WarningRegular />}
                        title={
                          // requested_number comes from Import from Excel (there is no box for it on the form): say how to answer it
                          r.requested_number_state === 'outside_site_ranges'
                            ? 'The number this user asked for (in the Excel import) is not in any of this site’s ranges. Add a range that holds it and they are given it, or edit the user and pick another phone number.'
                            : r.requested_number_state === 'taken'
                              ? 'The number this user asked for (in the Excel import) is in this site’s ranges, but it’s already assigned, parked or reserved. Edit the user and pick another phone number.'
                              : r.requested_number_state === 'free'
                                ? 'The number this user asked for (in the Excel import) is free in this site’s ranges but not given to them yet. Edit the user and pick it as their phone number.'
                                : 'The number this user asked for isn’t the one assigned here. Edit the user and pick their phone number, or reconcile it in Design & Build.'
                        }
                      >
                        Requested {requested}
                        {r.requested_number_state === 'outside_site_ranges' ? ': not in the site’s ranges' : r.requested_number_state === 'taken' ? ': already in use' : r.requested_number_state === 'free' ? ': free, not given yet' : ''}
                      </Badge>
                    )}
                  </span>
                );
              },
            },
            {
              key: 'calling_policy_id',
              label: 'Calling policy',
              list: { filter: 'choice' },
              render: (r) => policyName(r.calling_policy_id),
            },
            { key: 'caller_id', label: 'Caller ID', list: { filter: 'choice' } },
            {
              key: 'voicemail_enabled',
              label: 'Voicemail',
              list: { filter: 'choice', options: [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }] },
              render: (r) => yesNo(r.voicemail_enabled),
            },
            {
              key: 'handset_model',
              label: 'Handset',
              // the model; "needs a handset" is the Handset filter above the list
              list: { filter: 'text' },
              render: (r) => <HandsetCell needed={!!r.requires_handset} model={r.handset_model as string | null} installedAt={r.handset_installed_at as string | null} />,
            },
            {
              key: 'tenant_user_id',
              label: 'Tenant',
              list: { filter: 'choice', options: TENANT_LINK_CHOICES },
              render: (r) => <TenantLinkCell linked={!!r.tenant_user_id} enabled={r.tenant_account_enabled as boolean | null | undefined} />,
            },
          ]}
          suggest={{
            field: 'upn',
            run: async (upn) => {
              const hit = await api<TenantUserSummary | null>(
                `/t/${tid}/tenant-discovery/users/lookup?upn=${encodeURIComponent(upn)}`,
              );
              if (!hit)
                return {
                  found: false,
                  note: 'Not found in the last Discovery run. A disabled account is found once Discovery has run again after it is added here.',
                };
              const bits = [
                hit.line_uri ? hit.line_uri.replace(/^tel:/, '') : null,
                hit.enterprise_voice_enabled ? 'Enterprise Voice on' : 'Enterprise Voice off',
                hit.policies?.TeamsCallingPolicy ? `Calling policy ${hit.policies.TeamsCallingPolicy}` : null,
                hit.department,
              ].filter(Boolean);
              return {
                found: true,
                values: { display_name: hit.display_name ?? '' },
                note:
                  hit.account_enabled === false
                    ? `Found in tenant, but the account is disabled in Microsoft 365: ${bits.join(' · ')}`
                    : `Found in tenant: ${bits.join(' · ')}`,
              };
            },
          }}
          fields={siteUserFields(numberChoicesFor, policyChoices)}
        />
      )}

      {bulkRangesOpen && (
        <BulkRangesDialog
          base={base}
          ids={[...rangesSelected]}
          onClose={() => {
            setBulkRangesOpen(false);
            setRangesSelected(new Set());
          }}
          onDone={() => {
            qc.invalidateQueries({ queryKey: ['ranges', tid, siteId] });
            refreshSummary();
          }}
        />
      )}

      {importRangesOpen && (
        <ImportRangesDialog
          base={base}
          siteId={siteId}
          onClose={() => setImportRangesOpen(false)}
          onDone={() => {
            qc.invalidateQueries({ queryKey: ['ranges', tid, siteId] });
            qc.invalidateQueries({ queryKey: ['site-numbers'] });
            refreshSummary();
          }}
        />
      )}

      {importOpen && (
        <ImportUsersDialog
          base={base}
          siteId={siteId}
          siteCode={site.sitecode}
          policyNames={callingPolicies.map((p) => p.name)}
          onClose={() => setImportOpen(false)}
          onDone={() => {
            qc.invalidateQueries({ queryKey: ['users', tid, siteId] });
            refreshSummary();
          }}
        />
      )}

      {importCapsOpen && (
        <ImportUsersDialog
          kind="caps"
          base={base}
          siteId={siteId}
          siteCode={site.sitecode}
          policyNames={callingPolicies.map((p) => p.name)}
          onClose={() => setImportCapsOpen(false)}
          onDone={() => {
            qc.invalidateQueries({ queryKey: ['caps', tid, siteId] });
            refreshSummary();
          }}
        />
      )}

      {tab === 'caps' && (
        <PagedSection
          title="Common area phones"
          bulkDelete={{ noun: 'common area phone', plural: 'common area phones', note: "Their phone numbers go back to this site's free pool. Anything already populated into Design & Build stays there, unlinked." }}
          hint="Shared / lobby / meeting-room phones. Each holds at most one number."
          endpoint={`${base}/caps`}
          queryKey={['caps', tid, siteId]}
          params={{ siteId }}
          fixed={{ site_id: siteId }}
          readOnly={locked}
          onChanged={refreshSummary}
          selectable={!locked}
          selected={capsSelected}
          onSelectedChange={setCapsSelected}
          headerActions={
            <>
              <RelinkUsersButton
                kind="caps"
                base={base}
                siteId={siteId}
                disabled={locked}
                onDone={() => {
                  qc.invalidateQueries({ queryKey: ['caps', tid, siteId] });
                  refreshSummary();
                }}
              />
              {!locked && (
                <Button size="small" icon={<ArrowUploadRegular />} onClick={() => setImportCapsOpen(true)}>
                  Import from Excel…
                </Button>
              )}
              {!locked && (
                <Button size="small" disabled={capsSelected.size === 0} onClick={() => setBulkOpen('caps')}>
                  Bulk edit ({capsSelected.size} selected)
                </Button>
              )}
            </>
          }
          columns={[
            { key: 'display_name', label: 'Display name', list: { filter: 'text' } },
            { key: 'phone_number', label: 'Number', list: { filter: 'text' } },
            { key: 'device_model', label: 'Device', list: { filter: 'choice' } },
            {
              key: 'calling_policy_id',
              label: 'Calling policy',
              list: { filter: 'choice' },
              render: (r) => policyName(r.calling_policy_id),
            },
            { key: 'caller_id', label: 'Caller ID', list: { filter: 'choice' } },
            {
              key: 'tenant_user_id',
              label: 'Tenant',
              list: { filter: 'choice', options: TENANT_LINK_CHOICES },
              render: (r) => <TenantLinkCell linked={!!r.tenant_user_id} enabled={r.tenant_account_enabled as boolean | null | undefined} />,
            },
          ]}
          fields={siteCapFields(numberChoicesFor, policyChoices)}
        />
      )}

      {tab === 'voice-apps' && (
        <>
        {!locked && (
          <WizardTiles
            base={base}
            tenantId={tid}
            siteId={siteId}
            resourceAccountChoices={resourceAccountChoices}
            onCreated={refreshVoiceApps}
            onCallFlowsPreview={canPreview ? () => setPreviewOpen(true) : undefined}
            site={{ country: (site.country as string | null) ?? null, address: (site.address as string | null) ?? null }}
          />
        )}
        <PagedSection
          title="Auto attendants & call queues"
          bulkDelete={{
            noun: 'auto attendant or call queue',
            plural: 'auto attendants and call queues',
            note: 'Each one’s call flow is deleted with it. Their resource accounts and numbers stay on the site; they just stop answering for it. Anything already in Design & Build stays there, unlinked.',
          }}
          hint="One row per auto attendant or call queue, named as it is in Teams: the resource accounts that answer it (managed under Resource accounts) and its call flow - how it behaves - designed with the guided setup above or with Design call flow. Deleting one deletes its call flow too."
          endpoint={`${base}/voice-apps`}
          queryKey={['voice-apps', tid, siteId]}
          params={{ siteId }}
          fixed={{ site_id: siteId }}
          readOnly={locked}
          onChanged={() => {
            refreshVoiceApps();
            // adding one with a number also makes its resource account
            qc.invalidateQueries({ queryKey: ['ras', tid, siteId] });
            qc.invalidateQueries({ queryKey: ['site-ras-lite', tid, siteId] });
          }}
          extraRowAction={(r) => {
            const flow = r.call_flow as Row | null;
            const ras = (r.resource_accounts as { id: string }[] | undefined) ?? [];
            if (locked || !tid) return null;
            if (flow?.wizard_answers) {
              return (
                <span className={ls.flexWrapGap4}>
                  <Button size="small" appearance="subtle" onClick={() => void openFlow(flow)}>
                    Edit call flow
                  </Button>
                  {can('build:write') && <FlowImportButton flow={flow} tid={tid} siteId={siteId} onChanged={refreshVoiceApps} />}
                </span>
              );
            }
            return (
              <Button size="small" appearance="subtle" onClick={() => setDesignFor({ id: r.id as string, name: r.name as string, kind: r.kind as 'auto_attendant' | 'call_queue', resourceAccountId: ras[0]?.id ?? null })}>
                Design call flow
              </Button>
            );
          }}
          columns={[
            { key: 'name', label: 'Name', list: { filter: 'text' } },
            { key: 'kind', label: 'Kind', list: { filter: 'choice', options: VOICE_APP_KIND_CHOICES }, render: (r) => (r.kind === 'call_queue' ? 'Call queue' : 'Auto attendant') },
            {
              key: 'resource_accounts',
              label: 'Resource accounts',
              render: (r) => {
                const ras = (r.resource_accounts as { id: string; name: string; upn: string | null; numbers: string[] }[] | undefined) ?? [];
                if (ras.length === 0) return '—';
                return (
                  <div>
                    {ras.map((a) => (
                      <div key={a.id}>
                        {a.upn ?? a.name}
                        {a.numbers.length ? ` · ${a.numbers.join(', ')}` : ''}
                      </div>
                    ))}
                  </div>
                );
              },
            },
            {
              key: 'call_flow',
              label: 'Call flow',
              render: (r) => {
                const flow = r.call_flow as Row | null;
                if (!flow) return <Badge appearance="outline">Not designed</Badge>;
                return (
                  <div className={ls.flexWrapGap4}>
                    <Badge appearance="tint" color="brand">{flow.tenant_object_id ? 'Discovery' : flow.wizard_answers ? 'Designed' : 'Notes'}</Badge>
                    {flow.editor === 'call-flows' && <PreviewBadge />}
                    {!!flow.imported_at && !isFlowStale(flow) && (
                      <Badge appearance="tint" color="success" title="In Design & Build">
                        Imported
                      </Badge>
                    )}
                    {isFlowStale(flow) && (
                      <Badge appearance="tint" color="warning" title="Edited since it was last imported into Design & Build">
                        Edited
                      </Badge>
                    )}
                  </div>
                );
              },
            },
            { key: 'business_hours', label: 'Business hours', list: { filter: 'text' } },
          ]}
          fields={[
            { key: 'name', label: 'Name of service', required: true, placeholder: 'Main Line' },
            { key: 'kind', label: 'Kind', type: 'select', options: RESOURCE_ACCOUNT_KINDS, required: true },
            { key: 'phone_number_id', label: 'Telephone number (optional - one of this site\'s free numbers)', type: 'ref', choices: availableChoices, addOnly: true, full: true },
            { key: 'directory_entry', label: 'Directory entry' },
            { key: 'business_hours', label: 'Business hours', placeholder: '24/7' },
            { key: 'who_answers', label: 'Who should answer the call', type: 'textarea', full: true },
            { key: 'ooh_action', label: 'Out-of-hours action', type: 'textarea', full: true },
            { key: 'exception_conditions', label: 'Exception handling — conditions', type: 'textarea', full: true },
            { key: 'exception_action', label: 'Exception handling — action', type: 'textarea', full: true },
            { key: 'holiday', label: 'Holiday handling', type: 'textarea', full: true },
            { key: 'advanced_features', label: 'Advanced features', type: 'textarea', full: true },
            { key: 'comments', label: 'Comments', type: 'textarea', full: true, rows: 6 },
          ]}
        />
        <PagedSection
          title="Other call routing"
          hint="Free-text notes on routing that isn't an auto attendant or call queue - a hunt group, a fax line, an overflow to a mobile."
          endpoint={`${base}/flows`}
          queryKey={['flows', tid, siteId, 'other']}
          params={{ siteId, kind: 'other' }}
          fixed={{ site_id: siteId, kind: 'other' }}
          readOnly={locked}
          columns={[
            { key: 'name', label: 'Name', list: { filter: 'text' } },
            {
              key: 'description',
              label: 'Description',
              list: { filter: 'text' },
              render: (r) => {
                const v = (r.description as string) ?? '';
                return v.length > 90 ? `${v.slice(0, 90)}…` : v || '—';
              },
            },
          ]}
          fields={[
            { key: 'name', label: 'Name', required: true },
            { key: 'description', label: 'Description', type: 'textarea', full: true },
          ]}
        />
        </>
      )}

      {tab === 'resource-accounts' && (
        <PagedSection
          title="Resource accounts"
          bulkDelete={{ noun: 'resource account', plural: 'resource accounts', note: "Their phone numbers go back to this site's free pool. Anything already populated into Design & Build stays there, unlinked." }}
          hint="The accounts that hold a phone number for an auto attendant or call queue. Each answers for one voice app (leave it blank if none is set up yet). May hold several numbers — use the Numbers button."
          endpoint={`${base}/resource-accounts`}
          queryKey={['ras', tid, siteId]}
          params={{ siteId }}
          fixed={{ site_id: siteId }}
          readOnly={locked}
          onChanged={refreshSummary}
          extraRowAction={(r) =>
            !locked ? (
              <RaNumbersButton
                ra={r as Row & { name: string; phone_numbers: { id: string; e164: string }[] }}
                available={availableChoices}
                base={base}
                onChanged={() => {
                  refreshSummary();
                  avail.refetch();
                }}
              />
            ) : null
          }
          columns={[
            { key: 'name', label: 'Name', list: { filter: 'text' } },
            { key: 'upn', label: 'UPN', list: { filter: 'text' } },
            { key: 'kind', label: 'Kind', list: { filter: 'choice', options: VOICE_APP_KIND_CHOICES }, render: (r) => (r.kind === 'call_queue' ? 'Call queue' : 'Auto attendant') },
            {
              key: 'phone_numbers',
              label: 'Numbers',
              // by the first of its numbers
              list: { filter: 'text' },
              render: (r) => {
                const nums = (r.phone_numbers as { e164: string }[] | undefined) ?? [];
                const found = r.discovered_number as string | null;
                return (
                  <div>
                    {nums.length ? nums.map((n) => n.e164).join(', ') : '—'}
                    {found && !r.discovered_number_attached && (
                      <Text size={200} className={ls.mutedText} block>
                        {found} is on this account in Teams but not attached here. Add the account to the site from Discovery again to bring the number into this site's ranges.
                      </Text>
                    )}
                  </div>
                );
              },
            },
            { key: 'voice_app_name', label: 'Answers for', list: { filter: 'text' }, render: (r) => (r.voice_app_name as string | null) ?? '—' },
          ]}
          fields={[
            { key: 'name', label: 'Name', required: true, placeholder: 'Main Line RA' },
            { key: 'upn', label: 'UPN (if known)' },
            { key: 'kind', label: 'Kind', type: 'select', options: RESOURCE_ACCOUNT_KINDS, required: true },
            { key: 'voice_app_id', label: 'Answers for (voice app)', type: 'ref', choices: voiceAppChoices },
            { key: 'comments', label: 'Comments', type: 'textarea', full: true },
          ]}
        />
      )}

      {tab === 'network' && (
        <>
          <SiteE911Card base={base} siteId={siteId} e911={e911} canWrite={!locked} onChanged={refreshSummary} />
          <NetworkDiagramCard base={base} tid={tid ?? ''} siteId={siteId} />
          <PagedSection
            title="Subnets"
            hint="Internal and external subnets, used for media routing and, where E911 is on, to work out where an emergency call is coming from."
            endpoint={`${base}/network`}
            queryKey={['network', tid, siteId]}
            params={{ siteId }}
            fixed={{ site_id: siteId }}
            readOnly={locked}
            onChanged={refreshSummary}
            columns={[
              { key: 'scope', label: 'Scope', list: { filter: 'choice', options: NETWORK_SCOPES.map((v) => ({ value: v, label: v })) } },
              { key: 'subnet', label: 'Subnet', list: { filter: 'text' } },
              { key: 'mask', label: 'Mask', list: {} },
              { key: 'location', label: 'Location', list: { filter: 'choice', options: NETWORK_LOCATIONS.map((v) => ({ value: v, label: v })) } },
              { key: 'vlan_id', label: 'VLAN ID', list: {}, render: (r) => (r.vlan_id as number | null) ?? '—' },
              { key: 'network_type', label: 'Type', list: { filter: 'choice', options: NETWORK_TYPES.map((v) => ({ value: v, label: v })) } },
              // Where the subnet is, for E911 (C1): only while E911 is on for the site.
              ...(e911.on ? [{ key: 'place_label', label: 'Where it is (E911)' }] : []),
            ]}
            fields={[
              { key: 'scope', label: 'Scope', type: 'select', options: NETWORK_SCOPES, required: true },
              { key: 'subnet', label: 'Subnet', required: true, placeholder: '10.20.0.0' },
              { key: 'mask', label: 'Mask (bits)', type: 'number', placeholder: '24' },
              { key: 'location', label: 'Location', type: 'select', options: NETWORK_LOCATIONS },
              { key: 'vlan_id', label: 'VLAN ID (optional)', type: 'number', placeholder: 'e.g. 20' },
              { key: 'network_type', label: 'Network type', type: 'select', options: NETWORK_TYPES },
              ...(e911.on ? [{ key: 'place', label: 'Where it is (E911)', type: 'ref' as const, choices: e911PlaceChoices.data ?? [], default: E911_MAIN_PLACE }] : []),
            ]}
          />
        </>
      )}

      {tab === 'e911' && e911.on && tid && (
        <EmergencyLocationsTab
          base={base}
          tid={tid}
          siteId={siteId}
          e911={e911}
          readOnly={locked}
          onChanged={refreshSummary}
          openNetwork={() => setTab('network')}
        />
      )}

      {/* Reopening a wizard-captured call flow for editing (Edit call flow on its row) - a
          fresh instance per row (key={editingFlow.id}) so each edit starts from that row's
          own saved answers, not whatever an earlier edit left behind. */}
      {tid && editingFlow?.kind === 'auto_attendant' && (
        <AutoAttendantWizard
          key={editingFlow.id}
          open
          site={{ country: (site.country as string | null) ?? null, address: (site.address as string | null) ?? null }}
          onOpenChange={(o) => !o && setEditingFlow(null)}
          base={base}
          tenantId={tid}
          siteId={siteId}
          resourceAccountChoices={resourceAccountChoices}
          teamChoices={teamChoices}
          editing={{
            id: editingFlow.id,
            name: editingFlow.name as string,
            answers: editingFlow.wizard_answers as AutoAttendantWizardAnswers,
            resourceAccountId: (editingFlow.resource_account_id as string | null) ?? null,
          }}
          onCreated={() => {
            setEditingFlow(null);
            refreshVoiceApps();
          }}
        />
      )}
      {tid && editingFlow?.kind === 'call_queue' && (
        <CallQueueWizard
          key={editingFlow.id}
          open
          onOpenChange={(o) => !o && setEditingFlow(null)}
          base={base}
          tenantId={tid}
          siteId={siteId}
          resourceAccountChoices={resourceAccountChoices}
          editing={{
            id: editingFlow.id,
            name: editingFlow.name as string,
            answers: editingFlow.wizard_answers as CallQueueWizardAnswers,
            resourceAccountId: (editingFlow.resource_account_id as string | null) ?? null,
          }}
          onCreated={() => {
            setEditingFlow(null);
            refreshVoiceApps();
          }}
        />
      )}
      {tid && canPreview && !locked && (
        <CallFlowsPreviewWizard
          open={previewOpen}
          onOpenChange={setPreviewOpen}
          base={base}
          tenantId={tid}
          siteId={siteId}
          site={{ country: (site.country as string | null) ?? null, address: (site.address as string | null) ?? null }}
          spareNumbers={avail.data?.items ?? []}
          voiceApps={(siteVoiceApps.data?.items ?? []).map((a) => ({ id: a.id, name: a.name, numbers: a.resource_accounts.flatMap((r) => r.numbers) }))}
          teamChoices={teamChoices}
          onOpenExisting={openVoiceAppFlow}
          onCreated={(name) => {
            refreshVoiceApps();
            qc.invalidateQueries({ queryKey: ['ras', tid, siteId] });
            qc.invalidateQueries({ queryKey: ['site-ras-lite', tid, siteId] });
            qc.invalidateQueries({ queryKey: ['wizard-team-planned-flows', tid, siteId] });
            notify(`Saved "${name}"`, { body: 'It is on the Call flows list, ready to import to Design & Build.', intent: 'success' });
          }}
        />
      )}
      {tid && canPreview && !locked && previewEdit && (
        <CallFlowsPreviewWizard
          key={previewEdit.flowId}
          open
          onOpenChange={(o) => !o && setPreviewEdit(null)}
          editing={previewEdit}
          base={base}
          tenantId={tid}
          siteId={siteId}
          site={{ country: (site.country as string | null) ?? null, address: (site.address as string | null) ?? null }}
          spareNumbers={[]}
          voiceApps={[]}
          teamChoices={teamChoices.filter((c) => c.flowId !== previewEdit.flowId)}
          onOpenExisting={() => {}}
          onCreated={(name) => {
            setPreviewEdit(null);
            refreshVoiceApps();
            qc.invalidateQueries({ queryKey: ['wizard-team-planned-flows', tid, siteId] });
            notify(`Saved changes to "${name}"`, { intent: 'success' });
          }}
        />
      )}
      {/* Design call flow on an auto attendant or call queue that has none yet: the wizard saves the flow as its capture. */}
      {tid && designFor?.kind === 'auto_attendant' && (
        <AutoAttendantWizard
          key={designFor.id}
          open
          site={{ country: (site.country as string | null) ?? null, address: (site.address as string | null) ?? null }}
          onOpenChange={(o) => !o && setDesignFor(null)}
          base={base}
          tenantId={tid}
          siteId={siteId}
          resourceAccountChoices={resourceAccountChoices}
          teamChoices={teamChoices}
          forVoiceApp={designFor}
          onCreated={() => {
            setDesignFor(null);
            refreshVoiceApps();
          }}
        />
      )}
      {tid && designFor?.kind === 'call_queue' && (
        <CallQueueWizard
          key={designFor.id}
          open
          onOpenChange={(o) => !o && setDesignFor(null)}
          base={base}
          tenantId={tid}
          siteId={siteId}
          resourceAccountChoices={resourceAccountChoices}
          forVoiceApp={designFor}
          onCreated={() => {
            setDesignFor(null);
            refreshVoiceApps();
          }}
        />
      )}
    </Page>
  );
}

/* -------------------------------- overview ------------------------------- */

/** The Tenant column of Users and Common area phones: linked to a Discovery account, and whether that account is disabled. */
function TenantLinkCell({ linked, enabled }: { linked: boolean; enabled: boolean | null | undefined }) {
  if (!linked) return <>—</>;
  if (enabled === false) {
    return (
      <Badge appearance="tint" color="warning" size="small" title="Linked to the tenant, but the account is disabled in Microsoft 365">
        Disabled
      </Badge>
    );
  }
  return (
    <Badge appearance="tint" color="success" size="small">
      Linked
    </Badge>
  );
}
