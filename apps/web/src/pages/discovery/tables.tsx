import { useMemo, useState, type ReactNode } from 'react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { Badge, Button, Card, Checkbox, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Dropdown, Field, MessageBar, MessageBarBody, Option, SearchBox, Spinner, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, Text, makeStyles, shorthands, mergeClasses } from '@fluentui/react-components';
import { Dialog } from '../../components/AppDialog';
import { EyeRegular } from '@fluentui/react-icons';
import { Link as RouterLink } from 'react-router';
import { buildAutoAttendantFlowGraphFromLive, buildCallQueueFlowGraphFromLive, isCommonAreaPhone, liveCallQueueGroupIds, TENANT_OBJECT_TYPE_LABELS, TENANT_POLICY_TYPE_LABELS, TENANT_POLICY_TYPES, tenantPolicyColumnKey, type ListFilterKind, type Paginated, type TenantEndpoint, type TenantObject, type TenantObjectType, type TenantPolicySummary, type TenantUserSummary, type TenantGroupSummary } from '@tvmf/shared';
import { api, ApiError } from '../../api';
import { useAuth } from '../../auth';
import { CallFlowDiagram } from '../../components/CallFlowDiagram';
import { DataTable } from '../../components/DataTable';
import { ListHeaderCell, useClientList, useServerList, type FilterChoice, type ServerListColumn } from '../../components/listControls';
import { LoadError } from '../../components/records';
import { useDebounced } from '../../hooks/useDebounced';
import { useGroupNames } from '../../hooks/useGroupNames';
import { useStyles, fmt, Pager, JsonDialog, str, fetchAllPages } from './discoveryShared';
import { HistoryButton } from './history';
import { AddToSiteDialog, useRowSelection, type AddItem } from './addToSite';
import { SuggestedSiteCell, useSiteSuggestions } from './siteSuggestions';
import { CompareUsersDialog } from './compareUsers';
import { TableSkeleton } from '../../components/states';

const useLocalStyles = makeStyles({
  w95vwMaxW95vw: { maxWidth: "95vw", width: "95vw" },
  blockMb10: { display: "block", marginBottom: '10px' },
  minW220: { minWidth: '220px' },
  minW200: { minWidth: '200px' },
  minW260: { minWidth: '260px' },
  gridGap12: { display: "grid", ...shorthands.gap('12px') },
  flexGap8: { display: "flex", ...shorthands.gap('8px') },
  gridGap10: { display: "grid", ...shorthands.gap('10px') },
});


function LiveCallFlowDialog({ base, type, row, onClose }: { base: string; type: 'auto_attendant' | 'call_queue'; row: TenantObject; onClose: () => void }) {
  const ls = useLocalStyles();
  const s = useStyles();
  const needsSiblings = type === 'auto_attendant';
  // Every page, not just the first 200: on a big tenant a menu option or
  // agent beyond the first page would otherwise show as a raw id.
  const aaQ = useQuery({
    queryKey: ['tdisc', 'callflow-aa-all', base],
    queryFn: () => fetchAllPages<TenantObject>(`${base}/objects?type=auto_attendant`),
  });
  const cqQ = useQuery({
    queryKey: ['tdisc', 'callflow-cq-all', base],
    queryFn: () => fetchAllPages<TenantObject>(`${base}/objects?type=call_queue`),
  });
  const schedQ = useQuery({
    queryKey: ['tdisc', 'callflow-sched-all', base],
    queryFn: () => fetchAllPages<TenantObject>(`${base}/objects?type=schedule`),
    enabled: needsSiblings,
  });
  // The tenant's resource accounts: an attendant's ApplicationInstances are their object ids, so the front door can name its account and number.
  const raQ = useQuery({
    queryKey: ['tdisc', 'callflow-ra-all', base],
    queryFn: () => fetchAllPages<TenantObject>(`${base}/objects?type=resource_account`),
    enabled: needsSiblings,
  });
  const usersQ = useQuery({
    queryKey: ['tdisc', 'callflow-users-all', base],
    // disabled accounts too: a call flow can still name one, and it should show its UPN rather than an id
    queryFn: () => fetchAllPages<TenantUserSummary>(`${base}/users?includeDisabled=true`),
  });

  // Get-CsAutoAttendant/Get-CsCallQueue's own CallTarget/Agent ObjectId
  // fields are tenant_users.entra_id, not object_id - matching on the wrong
  // column silently resolved nothing.
  // A queue's group agents are named from Discovery's group list, through the same map (an attendant's queues show their ids).
  const groupNames = useGroupNames(base.match(/^\/t\/([^/]+)/)?.[1], type === 'call_queue' ? liveCallQueueGroupIds(row.data) : []);
  const usersByEntraId = useMemo(
    () => new Map([...(usersQ.data?.items ?? []).filter((u) => u.entra_id).map((u) => [u.entra_id!.toLowerCase(), u.upn] as [string, string]), ...Object.entries(groupNames)]),
    [usersQ.data, groupNames],
  );

  const resourceAccountsByObjectId = useMemo(
    () =>
      new Map(
        (raQ.data?.items ?? []).map((o) => [
          o.object_key.toLowerCase(),
          {
            name: o.display_name ?? null,
            upn: typeof o.data.UserPrincipalName === 'string' ? o.data.UserPrincipalName : null,
            number: typeof o.data.PhoneNumber === 'string' && o.data.PhoneNumber ? o.data.PhoneNumber : null,
          },
        ]),
      ),
    [raQ.data],
  );

  const graph = useMemo(() => {
    if (type === 'call_queue') {
      // Siblings name a Forward-to-voice-app target; drawn without them until they load.
      const siblings =
        aaQ.data && cqQ.data
          ? {
              autoAttendants: aaQ.data.items.map((o) => ({ name: o.display_name ?? o.object_key, data: o.data })),
              callQueues: cqQ.data.items.map((o) => ({ name: o.display_name ?? o.object_key, data: o.data })),
            }
          : undefined;
      return buildCallQueueFlowGraphFromLive({ name: row.display_name ?? row.object_key, data: row.data }, usersByEntraId, siblings);
    }
    if (!aaQ.data || !cqQ.data || !schedQ.data) return null;
    return buildAutoAttendantFlowGraphFromLive(
      { name: row.display_name ?? row.object_key, data: row.data },
      aaQ.data.items.map((o) => ({ name: o.display_name ?? o.object_key, data: o.data })),
      cqQ.data.items.map((o) => ({ name: o.display_name ?? o.object_key, data: o.data })),
      schedQ.data.items.map((o) => ({ key: o.object_key, data: o.data })),
      usersByEntraId,
      resourceAccountsByObjectId,
    );
  }, [type, row, aaQ.data, cqQ.data, schedQ.data, usersByEntraId, resourceAccountsByObjectId]);

  const loading = (needsSiblings && (aaQ.isLoading || cqQ.isLoading || schedQ.isLoading || raQ.isLoading)) || usersQ.isLoading;
  const loadError = ((needsSiblings ? (aaQ.error ?? cqQ.error ?? schedQ.error) : null) ?? usersQ.error) as Error | null;

  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface className={ls.w95vwMaxW95vw}>
        <DialogBody>
          <DialogTitle>Call flow: {row.display_name ?? row.object_key}</DialogTitle>
          <DialogContent>
            <Text size={200} className={mergeClasses(s.muted, ls.blockMb10)}>
              {type === 'auto_attendant'
                ? "Business hours, after hours and holiday routing, from this tenant's live configuration - including every Auto Attendant a menu option hands off to, followed all the way through. \"Front door\" marks an Auto Attendant with a phone number attached."
                : 'What happens to a call in this queue - overflow, timeout and no-agent routing, from live configuration.'}
            </Text>
            {loading ? (
              <Spinner size="tiny" label="Loading…" />
            ) : loadError ? (
              <LoadError message={loadError.message} />
            ) : !graph || graph.nodes.length === 0 ? (
              <Text size={200} className={s.muted}>
                Nothing to draw.
              </Text>
            ) : (
              <CallFlowDiagram graph={graph} exportFilename={`call-flow-${row.display_name ?? row.object_key}`} />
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

/** The Site Data site a discovered voice app / resource account is already on, linked to that site's Site Data page. */
function AssignedSiteCell({ o }: { o: TenantObject }) {
  if (!o.site_id) return <Badge appearance="tint" color="informative">In Site Data, no site</Badge>;
  const label = o.site_name ? `${o.site_code} — ${o.site_name}` : (o.site_code ?? 'Site');
  return (
    <RouterLink to={`/data-collection/sites/${o.site_id}`} title="Already on this site in Site Data">
      {label}
    </RouterLink>
  );
}

/**
 * One column of an object list: what it shows, and the list's column it sorts and filters by on the server, across every page
 * (`key`: apps/api/src/modules/tenant-discovery/discovery-lists.ts). A column without a key can't be sorted or filtered.
 */
export interface ObjectColumn {
  label: string;
  render: (o: TenantObject) => ReactNode;
  key?: string;
  filter?: ListFilterKind;
  /** false: filter only */
  sortable?: boolean;
}

/** Generic snapshot list for one object type. */
export function ObjectsTable({
  base,
  type,
  title,
  columns,
  flowType,
  actions,
  addToSite,
}: {
  base: string;
  /** adds an "Add to site" tick box, button and row action; `kind` is what the object becomes on the site */
  addToSite?: { kind: 'resource_account' | 'call_queue' | 'auto_attendant'; onAdded: () => void };
  type: TenantObjectType;
  title?: string;
  columns?: ObjectColumn[];
  /** When set, adds a "Call flow" button per row opening LiveCallFlowDialog scoped to that object. */
  flowType?: 'auto_attendant' | 'call_queue';
  /** Extra toolbar content (e.g. an Import button) rendered after the search box. */
  actions?: ReactNode;
}) {
  const ls = useLocalStyles();
  const s = useStyles();
  const [qInput, setQInput] = useState('');
  const q = useDebounced(qInput);
  const [view, setView] = useState<TenantObject | null>(null);
  const [flowFor, setFlowFor] = useState<TenantObject | null>(null);
  const sel = useRowSelection();
  const sug = useSiteSuggestions();
  const [addItems, setAddItems] = useState<AddItem[] | null>(null);
  const toItem = (o: TenantObject): AddItem => ({ id: o.id, label: o.display_name ?? o.object_key, kind: addToSite!.kind, detail: o.object_key });
  const limit = 50;
  const cols: ObjectColumn[] = columns ?? [
    { label: 'Name', render: (o) => o.display_name ?? o.object_key, key: 'display_name', filter: 'text' },
    { label: 'Identity', render: (o) => o.object_key, key: 'object_key', filter: 'text' },
  ];
  // Sorted and filtered on the server, across every page; the site is the Site Data site it is already on.
  const listColumns: Record<string, ServerListColumn> = {
    ...Object.fromEntries(cols.filter((c) => c.key).map((c) => [c.key!, { label: c.label, filter: c.filter, sortable: c.sortable }])),
    site: { label: 'Site', filter: 'choice' },
    last_seen: { label: 'Last seen' },
  };
  const sl = useServerList({ columns: listColumns, params: { type, q }, valuesUrl: `${base}/column-values/objects` });
  const { page, setPage } = sl;

  const list = useQuery({
    queryKey: ['tdisc', 'objects', base, ...sl.key],
    queryFn: () => api<Paginated<TenantObject>>(`${base}/objects?${sl.query(limit)}`),
    placeholderData: keepPreviousData,
  });
  const items = list.data?.items ?? [];
  // Rows Site Data already holds show their site instead of "Add to site".
  const addable = items.filter((o) => !o.in_site_data);
  const total = list.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / limit));

  return (
    <Card className={s.card}>
      <div className={s.toolbar}>
        <Text weight="semibold">
          {title ?? TENANT_OBJECT_TYPE_LABELS[type]} <span className={s.muted}>({total.toLocaleString()})</span>
        </Text>
        <div className={s.row}>
          <SearchBox size="small" placeholder="Search…" value={qInput} onChange={(_, d) => setQInput(d.value)} className={ls.minW220} />
          {actions}
          {addToSite && (
            <Button size="small" appearance="primary" disabled={sel.count === 0} onClick={() => setAddItems(sel.items)}>
              Add to site… ({sel.count})
            </Button>
          )}
        </div>
      </div>
      {sl.chips}
      {list.isLoading ? (
        <TableSkeleton rows={4} cols={5} />
      ) : list.isError ? (
        <LoadError message={(list.error as Error).message} />
      ) : items.length === 0 ? (
        <Text size={200} className={s.muted}>
          {q || sl.filtering ? 'No matches.' : 'Nothing discovered yet.'}
        </Text>
      ) : (
        <>
          <DataTable size="small" minWidth={Math.max(560, (cols.length + 2) * 150)} stickyHeader>
            <TableHeader>
              <TableRow>
                {addToSite && (
                  <TableHeaderCell>
                    <Checkbox
                      aria-label="Select all on this page"
                      checked={addable.length > 0 && addable.every((o) => sel.has(o.id))}
                      disabled={addable.length === 0}
                      onChange={(_, d) => sel.setMany(addable.map(toItem), !!d.checked)}
                    />
                  </TableHeaderCell>
                )}
                {cols.map((c) =>
                  c.key ? (
                    <ListHeaderCell key={c.key} {...sl.header(c.key)}>
                      {c.label}
                    </ListHeaderCell>
                  ) : (
                    <TableHeaderCell key={c.label}>{c.label}</TableHeaderCell>
                  ),
                )}
                {addToSite && <ListHeaderCell {...sl.header('site')}>Site</ListHeaderCell>}
                <ListHeaderCell {...sl.header('last_seen')}>Last seen</ListHeaderCell>
                <TableHeaderCell />
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((o) => (
                <TableRow key={o.id}>
                  {addToSite && (
                    <TableCell>
                      {!o.in_site_data && (
                        <Checkbox aria-label={`Select ${o.display_name ?? o.object_key}`} checked={sel.has(o.id)} onChange={() => sel.toggle(toItem(o))} />
                      )}
                    </TableCell>
                  )}
                  {cols.map((c) => (
                    <TableCell key={c.key ?? c.label}>{c.render(o)}</TableCell>
                  ))}
                  {addToSite && (
                    <TableCell>
                      {o.in_site_data ? (
                        <div className={s.row}>
                          <AssignedSiteCell o={o} />
                          {/* Keep the "number is in another site's ranges" warning; drop the plain suggestion. */}
                          {sug.byId.get(o.id) && sug.byId.get(o.id)!.state !== 'suggest' && (
                            <SuggestedSiteCell id={o.id} byId={sug.byId} mixedById={new Map()} />
                          )}
                        </div>
                      ) : (
                        <SuggestedSiteCell id={o.id} byId={sug.byId} mixedById={sug.mixedById} />
                      )}
                    </TableCell>
                  )}
                  <TableCell>{fmt(o.discovered_at)}</TableCell>
                  <TableCell>
                    <div className={s.row}>
                      <Button size="small" appearance="subtle" icon={<EyeRegular />} onClick={() => setView(o)}>
                        View
                      </Button>
                      {flowType && (
                        <Button size="small" appearance="subtle" onClick={() => setFlowFor(o)}>
                          Call flow
                        </Button>
                      )}
                      {addToSite && !o.in_site_data && (
                        <Button size="small" appearance="subtle" onClick={() => setAddItems([toItem(o)])}>
                          Add to site…
                        </Button>
                      )}
                      <HistoryButton base={base} objectId={o.id} title={o.display_name ?? o.object_key} />
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </DataTable>
          <Pager page={page} pages={pages} total={total} onPage={setPage} />
        </>
      )}
      {view && <JsonDialog title={view.display_name ?? view.object_key} data={view.data} onClose={() => setView(null)} />}
      {flowFor && flowType && <LiveCallFlowDialog base={base} type={flowType} row={flowFor} onClose={() => setFlowFor(null)} />}
      {addItems && addToSite && (
        <AddToSiteDialog
          items={addItems}
          onClose={() => {
            setAddItems(null);
            sel.clear();
          }}
          onDone={addToSite.onAdded}
        />
      )}
    </Card>
  );
}

/** Policy types in the Type filter, as Teams names them, with the words the list shows. */
const POLICY_TYPE_CHOICES: FilterChoice[] = TENANT_POLICY_TYPES.map((p) => ({ value: p, label: TENANT_POLICY_TYPE_LABELS[p] }));
const YES_NO = (yes: string, no: string): FilterChoice[] => [
  { value: 'true', label: yes },
  { value: 'false', label: no },
];

export function PoliciesTable({ base }: { base: string }) {
  const ls = useLocalStyles();
  const s = useStyles();
  const [qInput, setQInput] = useState('');
  const q = useDebounced(qInput);
  const [view, setView] = useState<TenantPolicySummary | null>(null);
  const limit = 50;
  // Sorted and filtered on the server, across every page (the Type filter replaces the old policy type drop-down).
  const sl = useServerList({
    columns: {
      policy_type: { label: 'Type', filter: 'choice', options: POLICY_TYPE_CHOICES },
      name: { label: 'Name', filter: 'text' },
      is_global: { label: 'Scope', filter: 'choice', options: YES_NO('Global', 'Per-user') },
    },
    params: { q },
    valuesUrl: `${base}/column-values/policies`,
  });
  const { page, setPage } = sl;

  const list = useQuery({
    queryKey: ['tdisc', 'policies', base, ...sl.key],
    queryFn: () => api<Paginated<TenantPolicySummary>>(`${base}/policies?${sl.query(limit)}`),
    placeholderData: keepPreviousData,
  });
  const items = list.data?.items ?? [];
  const total = list.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / limit));

  return (
    <Card className={s.card}>
      <div className={s.toolbar}>
        <Text weight="semibold">
          Policies <span className={s.muted}>({total.toLocaleString()})</span>
        </Text>
        <div className={s.row}>
          <SearchBox size="small" placeholder="Search…" value={qInput} onChange={(_, d) => setQInput(d.value)} className={ls.minW200} />
        </div>
      </div>
      {sl.chips}
      {list.isLoading ? (
        <TableSkeleton rows={4} cols={5} />
      ) : list.isError ? (
        <LoadError message={(list.error as Error).message} />
      ) : items.length === 0 ? (
        <Text size={200} className={s.muted}>
          {q || sl.filtering ? 'No matches.' : 'Nothing discovered yet.'}
        </Text>
      ) : (
        <>
          <DataTable size="small" minWidth={720} stickyHeader>
            <TableHeader>
              <TableRow>
                <ListHeaderCell {...sl.header('policy_type')}>Type</ListHeaderCell>
                <ListHeaderCell {...sl.header('name')}>Name</ListHeaderCell>
                <ListHeaderCell {...sl.header('is_global')}>Scope</ListHeaderCell>
                <TableHeaderCell />
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((p) => (
                <TableRow key={p.id}>
                  <TableCell>{TENANT_POLICY_TYPE_LABELS[p.policy_type] ?? p.policy_type}</TableCell>
                  <TableCell>{p.name}</TableCell>
                  <TableCell>
                    {p.is_global ? (
                      <Badge appearance="tint" color="brand" size="small">
                        Global
                      </Badge>
                    ) : (
                      <Badge appearance="outline" size="small">
                        Per-user
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className={s.row}>
                      <Button size="small" appearance="subtle" icon={<EyeRegular />} onClick={() => setView(p)}>
                        View
                      </Button>
                      <HistoryButton
                        base={base}
                        objectId={p.object_id}
                        title={`${TENANT_POLICY_TYPE_LABELS[p.policy_type] ?? p.policy_type}: ${p.name}`}
                      />
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </DataTable>
          <Pager page={page} pages={pages} total={total} onPage={setPage} />
        </>
      )}
      {view && (
        <JsonDialog
          title={`${TENANT_POLICY_TYPE_LABELS[view.policy_type] ?? view.policy_type}: ${view.name}`}
          data={view.data}
          onClose={() => setView(null)}
        />
      )}
    </Card>
  );
}

/** The policy columns the Users list shows (every policy type can be filtered on the server; these three are on screen). */
const USER_POLICY_COLUMNS = (['TeamsCallingPolicy', 'OnlineVoiceRoutingPolicy', 'TenantDialPlan'] as const).map((type) => ({
  type,
  key: tenantPolicyColumnKey(type),
  label: TENANT_POLICY_TYPE_LABELS[type],
}));

/**
 * What the Users list sorts and filters by, on the server across every page (discovery-lists.ts in the API). The Type and Voice filters
 * replace the old account type drop-down and "Voice-enabled only" tick box.
 */
const USER_LIST_COLUMNS: Record<string, ServerListColumn> = {
  upn: { label: 'UPN', filter: 'text' },
  display_name: { label: 'Name', filter: 'text' },
  account_type: { label: 'Type', filter: 'choice' },
  account_enabled: { label: 'Account', filter: 'choice', options: YES_NO('Enabled', 'Disabled') },
  enterprise_voice_enabled: { label: 'Voice', filter: 'choice', options: YES_NO('Enterprise Voice', 'Not voice-enabled') },
  line_uri: { label: 'Number', filter: 'text' },
  number_type: { label: 'Number type', filter: 'choice' },
  feature_types: { label: 'Features', filter: 'choice', sortable: false, sortHint: 'An account can have several features, so this list is filtered by it, not sorted' },
  ...Object.fromEntries(USER_POLICY_COLUMNS.map((p) => [p.key, { label: p.label, filter: 'choice' as const }])),
  department: { label: 'Department', filter: 'text' },
  usage_location: { label: 'Usage location', filter: 'choice' },
  site_data: { label: 'Site Data', filter: 'choice', options: YES_NO('Linked', 'Not linked') },
  site_from_number: {
    label: 'Site (from number)',
    filter: 'choice',
    sortable: false,
    sortHint: 'Worked out from the number ranges each time, so this list is filtered by it, not sorted',
  },
};

export function UsersTable({ base, canImport, canAdd, onImported }: { base: string; canImport: boolean; canAdd: boolean; onImported: () => void }) {
  const ls = useLocalStyles();
  const s = useStyles();
  const [qInput, setQInput] = useState('');
  const q = useDebounced(qInput);
  const [view, setView] = useState<TenantUserSummary | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const sel = useRowSelection();
  const sug = useSiteSuggestions();
  const [addItems, setAddItems] = useState<AddItem[] | null>(null);
  const [compare, setCompare] = useState<[string, string] | null>(null);
  // A common area phone is an account like any other here; its licence plan says which it is, and the dialog lets you change it.
  const toItem = (u: TenantUserSummary): AddItem => ({
    id: u.id,
    label: u.display_name ?? u.upn,
    detail: u.display_name ? u.upn : undefined,
    kind: 'account',
    as: isCommonAreaPhone(u.assigned_plans) ? 'cap' : 'user',
  });
  const limit = 50;
  // Disabled accounts are listed here (pickers leave them out); the Account filter narrows to either.
  const sl = useServerList({ columns: USER_LIST_COLUMNS, params: { includeDisabled: 'true', q }, valuesUrl: `${base}/column-values/users` });
  const { page, setPage } = sl;

  const list = useQuery({
    queryKey: ['tdisc', 'users', base, ...sl.key],
    queryFn: () => api<Paginated<TenantUserSummary>>(`${base}/users?${sl.query(limit)}`),
    placeholderData: keepPreviousData,
  });
  const items = list.data?.items ?? [];
  const total = list.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / limit));

  return (
    <Card className={s.card}>
      <div className={s.toolbar}>
        <Text weight="semibold">
          Users <span className={s.muted}>({total.toLocaleString()})</span>
        </Text>
        <div className={s.row}>
          <SearchBox size="small" placeholder="Search UPN, name, number, department…" value={qInput} onChange={(_, d) => setQInput(d.value)} className={ls.minW260} />
          {canImport && (
            <Button size="small" appearance="primary" onClick={() => setImportOpen(true)}>
              Import into Site Data…
            </Button>
          )}
          <Button
            size="small"
            disabled={sel.count !== 2}
            title="Tick two users to see their voice setup side by side"
            onClick={() => setCompare([sel.items[0].id, sel.items[1].id])}
          >
            Compare{sel.count === 2 ? ' (2)' : ''}
          </Button>
          {canAdd && (
            <Button size="small" appearance="primary" disabled={sel.count === 0} onClick={() => setAddItems(sel.items)}>
              Add to site… ({sel.count})
            </Button>
          )}
        </div>
      </div>
      {sl.chips}
      {list.isLoading ? (
        <TableSkeleton rows={4} cols={5} />
      ) : list.isError ? (
        <LoadError message={(list.error as Error).message} />
      ) : items.length === 0 ? (
        <Text size={200} className={s.muted}>
          {q || sl.filtering ? 'No matches.' : 'Nothing discovered yet.'}
        </Text>
      ) : (
        <>
          <DataTable size="small" minWidth={1900} stickyHeader>
            <TableHeader>
              <TableRow>
                <TableHeaderCell>
                  <Checkbox
                    aria-label="Select all on this page"
                    checked={items.length > 0 && items.every((u) => sel.has(u.id))}
                    onChange={(_, d) => sel.setMany(items.map(toItem), !!d.checked)}
                  />
                </TableHeaderCell>
                {['upn', 'display_name', 'account_type', 'account_enabled', 'enterprise_voice_enabled', 'line_uri', 'number_type', 'feature_types', ...USER_POLICY_COLUMNS.map((p) => p.key), 'department', 'usage_location', 'site_data', 'site_from_number'].map((k) => (
                  <ListHeaderCell key={k} {...sl.header(k)}>
                    {USER_LIST_COLUMNS[k]!.label}
                  </ListHeaderCell>
                ))}
                <TableHeaderCell />
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((u) => (
                <TableRow key={u.id}>
                  <TableCell>
                    <Checkbox aria-label={`Select ${u.upn}`} checked={sel.has(u.id)} onChange={() => sel.toggle(toItem(u))} />
                  </TableCell>
                  <TableCell title={u.upn}>{u.upn}</TableCell>
                  <TableCell title={u.display_name ?? ''}>{u.display_name ?? '—'}</TableCell>
                  <TableCell>
                    {u.account_type ?? '—'}
                    {isCommonAreaPhone(u.assigned_plans) && (
                      <Badge appearance="tint" size="small" title="Has a common area phone licence plan">
                        CAP
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    {u.account_enabled === false ? (
                      <Badge
                        appearance="tint"
                        color="warning"
                        size="small"
                        title="The account is disabled in Microsoft 365. Discovery keeps it because it is licensed for Teams or already in Site Data or Design & Build. It is never offered in pickers or added to a site."
                      >
                        Disabled
                      </Badge>
                    ) : (
                      <span className={s.muted}>Enabled</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {u.enterprise_voice_enabled ? (
                      <Badge appearance="tint" color="success" size="small">
                        EV
                      </Badge>
                    ) : (
                      <span className={s.muted}>—</span>
                    )}
                  </TableCell>
                  <TableCell>{u.line_uri ? u.line_uri.replace(/^tel:/i, '') : '—'}</TableCell>
                  <TableCell>{u.number_type ?? '—'}</TableCell>
                  <TableCell>
                    <div className={s.chips}>
                      {(u.feature_types ?? []).slice(0, 4).map((f) => (
                        <Badge key={f} appearance="outline" size="small">
                          {f}
                        </Badge>
                      ))}
                      {(u.feature_types ?? []).length > 4 && (
                        <span className={s.muted}>+{u.feature_types.length - 4}</span>
                      )}
                    </div>
                  </TableCell>
                  {USER_POLICY_COLUMNS.map((p) => (
                    <TableCell key={p.key}>{u.policies?.[p.type] ?? '—'}</TableCell>
                  ))}
                  <TableCell>{u.department ?? '—'}</TableCell>
                  <TableCell>{u.usage_location ?? '—'}</TableCell>
                  <TableCell>
                    {u.discovery_user_id ? (
                      <Badge appearance="tint" color="success" size="small">
                        Linked
                      </Badge>
                    ) : (
                      <span className={s.muted}>—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <SuggestedSiteCell id={u.id} byId={sug.byId} mixedById={sug.mixedById} />
                  </TableCell>
                  <TableCell>
                    <div className={s.row}>
                      <Button size="small" appearance="subtle" icon={<EyeRegular />} onClick={() => setView(u)}>
                        View
                      </Button>
                      {canAdd && u.account_enabled !== false && (
                        <Button size="small" appearance="subtle" onClick={() => setAddItems([toItem(u)])}>
                          Add to site…
                        </Button>
                      )}
                      <HistoryButton base={base} objectId={u.object_id} title={u.display_name ?? u.upn} />
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </DataTable>
          <Pager page={page} pages={pages} total={total} onPage={setPage} />
        </>
      )}
      {view && <JsonDialog title={view.display_name ?? view.upn} data={view} onClose={() => setView(null)} />}
      {compare && <CompareUsersDialog base={base} a={compare[0]} b={compare[1]} onClose={() => setCompare(null)} />}
      {addItems && (
        <AddToSiteDialog
          items={addItems}
          onClose={() => {
            setAddItems(null);
            sel.clear();
          }}
          onDone={onImported}
        />
      )}
      {importOpen && (
        <ImportDialog
          base={base}
          kind="user"
          onClose={() => setImportOpen(false)}
          onDone={() => {
            setImportOpen(false);
            onImported();
          }}
        />
      )}
    </Card>
  );
}

export function ResourceAccountsTab({ base, canImport, canAdd, onImported }: { base: string; canImport: boolean; canAdd: boolean; onImported: () => void }) {
  const [importOpen, setImportOpen] = useState(false);

  return (
    <>
      <ObjectsTable
        base={base}
        type="resource_account"
        addToSite={canAdd ? { kind: 'resource_account', onAdded: onImported } : undefined}
        columns={[
          { label: 'Name', render: (o) => o.display_name ?? o.object_key, key: 'display_name', filter: 'text' },
          { label: 'UPN', render: (o) => str(o, 'UserPrincipalName'), key: 'data.user_principal_name', filter: 'text' },
          { label: 'Application', render: (o) => str(o, 'ApplicationId'), key: 'data.application_id', filter: 'choice' },
          { label: 'Number', render: (o) => str(o, 'PhoneNumber'), key: 'data.phone_number', filter: 'text' },
        ]}
        actions={
          canImport && (
            <Button size="small" appearance="primary" onClick={() => setImportOpen(true)}>
              Import into Site Data…
            </Button>
          )
        }
      />
      {importOpen && (
        <ImportDialog
          base={base}
          kind="resource_account"
          onClose={() => setImportOpen(false)}
          onDone={() => {
            setImportOpen(false);
            onImported();
          }}
        />
      )}
    </>
  );
}

/** Import dialog row choice: leave this candidate out. */
const SKIP = '__skip__';

/** One discovered-but-not-yet-captured candidate, shape shared by the users and resource-account import previews. */
type ImportCandidate = { id: string; name: string | null; upn?: string | null; kind?: string | null; phone: string | null; suggestedSiteId: string | null };

/**
 * Reverse-import a live-discovered object (Users tab or Resource accounts
 * tab) into Site Data. Each candidate gets its own destination site -
 * pre-filled from a best-effort suggestion (phone-number range match, then
 * naming-convention match against known sitecodes) and editable per row -
 * plus a "set all to" convenience for the common single-site case.
 */
function ImportDialog({
  base,
  kind,
  onClose,
  onDone,
}: {
  base: string;
  kind: 'user' | 'resource_account';
  onClose: () => void;
  onDone: () => void;
}) {
  const ls = useLocalStyles();
  const s = useStyles();
  const { activeTenantId } = useAuth();
  const [evOnly, setEvOnly] = useState(true);
  const [bulkSiteId, setBulkSiteId] = useState('');
  const [rowSiteId, setRowSiteId] = useState<Record<string, string>>({});
  const [result, setResult] = useState<{ created: number; skipped: number; linked?: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const importPath = kind === 'user' ? 'import-users' : 'import-resource-accounts';

  const sites = useQuery({
    queryKey: ['tdisc', 'sites', activeTenantId],
    queryFn: () =>
      api<{ sites: { id: string; sitecode: string; name: string | null }[] }>(`/t/${activeTenantId}/discovery`),
  });
  const preview = useQuery({
    queryKey: ['tdisc', 'import-preview', kind, base, evOnly],
    queryFn: () =>
      api<{ candidates: ImportCandidate[] }>(
        `${base}/${importPath}/preview${kind === 'user' ? `?onlyEnterpriseVoice=${evOnly}` : ''}`,
      ),
  });
  const candidates = preview.data?.candidates ?? [];
  const run = useMutation({
    mutationFn: () =>
      api<{ created: number; skipped: number; linked?: number }>(`${base}/${importPath}`, {
        method: 'POST',
        body: JSON.stringify({
          assignments: candidates
            .map((c) => ({ id: c.id, siteId: rowSiteId[c.id] ?? c.suggestedSiteId ?? '' }))
            .filter((a) => a.siteId),
          ...(kind === 'user' ? { onlyEnterpriseVoice: evOnly } : {}),
        }),
      }),
    onSuccess: (r) => setResult(r),
    onError: (e) => setErr(e instanceof ApiError ? e.message : 'Import failed'),
  });

  const siteList = sites.data?.sites ?? [];
  const siteLabel = (id: string) => {
    const x = siteList.find((s) => s.id === id);
    return x ? `${x.sitecode} · ${x.name ?? ''}` : '';
  };
  const readyCount = candidates.filter((c) => rowSiteId[c.id] ?? c.suggestedSiteId).length;
  const noun = kind === 'user' ? 'user' : 'resource account';

  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Import discovered {noun}s into Site Data</DialogTitle>
          <DialogContent>
            {result ? (
              <MessageBar intent="success">
                <MessageBarBody>
                  Created <b>{result.created}</b> Site Data {noun}
                  {result.created === 1 ? '' : 's'}
                  {result.linked ? ` and linked ${result.linked} existing` : ''}
                  {result.skipped ? `; skipped ${result.skipped} left out or with no site` : ''}.
                </MessageBarBody>
              </MessageBar>
            ) : (
              <div className={ls.gridGap12}>
                <Text size={200}>
                  {kind === 'user'
                    ? 'Creates a Site Data user for every discovered tenant user that is not captured yet (matched on UPN). Existing users are never overwritten; unlinked matches are linked.'
                    : 'Creates a Site Data resource account for every discovered resource account that is not captured yet (matched on name).'}
                  {' '}Each row below is pre-filled with a best-effort site suggestion (phone number range, then
                  naming convention) - review and override before importing; rows left blank are skipped.
                </Text>
                {kind === 'user' && (
                  <Checkbox
                    checked={evOnly}
                    onChange={(_, d) => setEvOnly(!!d.checked)}
                    label="Only users with Enterprise Voice enabled"
                  />
                )}
                <Field label="Set all rows to">
                  <div className={ls.flexGap8}>
                    <Dropdown
                      placeholder={sites.isLoading ? 'Loading sites…' : 'Select a site'}
                      selectedOptions={bulkSiteId ? [bulkSiteId] : []}
                      value={bulkSiteId ? siteLabel(bulkSiteId) : ''}
                      onOptionSelect={(_, d) => setBulkSiteId(d.optionValue ?? '')}
                      className={ls.minW220}
                    >
                      {siteList.map((x) => (
                        <Option key={x.id} value={x.id} text={`${x.sitecode} · ${x.name ?? ''}`}>
                          {x.sitecode} · {x.name ?? ''}
                        </Option>
                      ))}
                    </Dropdown>
                    <Button
                      size="small"
                      disabled={!bulkSiteId}
                      onClick={() =>
                        setRowSiteId(Object.fromEntries(candidates.map((c) => [c.id, bulkSiteId])))
                      }
                    >
                      Apply to all
                    </Button>
                  </div>
                </Field>
                {preview.isError ? (
                  <LoadError message={`Could not load candidates: ${(preview.error as Error).message}`} />
                ) : preview.isLoading ? (
                  <Spinner size="tiny" />
                ) : candidates.length === 0 ? (
                  <Text size={200} className={s.muted}>
                    Nothing to import - every discovered {noun} is already captured.
                  </Text>
                ) : (
                  <DataTable size="small" minWidth={560}>
                    <TableHeader>
                      <TableRow>
                        <TableHeaderCell>Name</TableHeaderCell>
                        <TableHeaderCell>{kind === 'user' ? 'UPN' : 'Number'}</TableHeaderCell>
                        <TableHeaderCell>Site</TableHeaderCell>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {candidates.map((c) => {
                        const value = rowSiteId[c.id] ?? c.suggestedSiteId ?? '';
                        return (
                          <TableRow key={c.id}>
                            <TableCell>{c.name ?? '—'}</TableCell>
                            <TableCell>{kind === 'user' ? c.upn : c.phone ?? '—'}</TableCell>
                            <TableCell>
                              <Dropdown
                                size="small"
                                placeholder={rowSiteId[c.id] === '' ? "Don't import" : 'Pick a site…'}
                                selectedOptions={value ? [value] : []}
                                value={value ? siteLabel(value) : ''}
                                onOptionSelect={(_, d) =>
                                  setRowSiteId((prev) => ({ ...prev, [c.id]: d.optionValue === SKIP ? '' : d.optionValue ?? '' }))
                                }
                                className={ls.minW200}
                              >
                                {/* A suggested row could not be left out before - every row had a site. */}
                                <Option value={SKIP} text="Don't import">
                                  Don't import
                                </Option>
                                {siteList.map((x) => (
                                  <Option key={x.id} value={x.id} text={`${x.sitecode} · ${x.name ?? ''}`}>
                                    {x.sitecode} · {x.name ?? ''}
                                  </Option>
                                ))}
                              </Dropdown>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </DataTable>
                )}
                {err && <LoadError message={err} />}
              </div>
            )}
          </DialogContent>
          <DialogActions>
            {result ? (
              <Button appearance="primary" onClick={onDone}>
                Done
              </Button>
            ) : (
              <>
                <Button appearance="secondary" onClick={onClose}>
                  Cancel
                </Button>
                <Button appearance="primary" disabled={readyCount === 0 || run.isPending} onClick={() => run.mutate()}>
                  Import {readyCount > 0 ? readyCount.toLocaleString() : ''}
                </Button>
              </>
            )}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

/* --------------------------------- page --------------------------------- */

/**
 * The M365 group cache (`tenant_groups`) - populated by the optional
 * Microsoft Graph sign-in on the Discovery connect card and kept fresh by
 * regular discovery runs (see `syncTenantGroups`,
 * apps/worker/src/discovery/run.ts). A plain browsable/searchable list of
 * what's available to `GroupAutocomplete`'s Shared Voicemail groupId
 * picker - not a `tenant_objects` type, so no change history here.
 */
export function GroupsTable({ base }: { base: string }) {
  const ls = useLocalStyles();
  const s = useStyles();
  const [qInput, setQInput] = useState('');
  const q = useDebounced(qInput);
  const limit = 50;
  const sl = useServerList({
    columns: {
      display_name: { label: 'Display name', filter: 'text' },
      mail: { label: 'Mail', filter: 'text' },
      object_id: { label: 'Object ID', filter: 'text' },
      synced_at: { label: 'Last synced' },
    },
    params: { q },
    valuesUrl: `${base}/column-values/groups`,
  });
  const { page, setPage } = sl;

  const list = useQuery({
    queryKey: ['tdisc', 'groups', base, ...sl.key],
    queryFn: () => api<Paginated<TenantGroupSummary>>(`${base}/groups?${sl.query(limit)}`),
    placeholderData: keepPreviousData,
  });
  const items = list.data?.items ?? [];
  const total = list.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / limit));

  return (
    <Card className={s.card}>
      <div className={s.toolbar}>
        <Text weight="semibold">
          M365 groups <span className={s.muted}>({total.toLocaleString()})</span>
        </Text>
        <SearchBox
          size="small"
          placeholder="Search name, mail, object ID…"
          value={qInput}
          onChange={(_, d) => setQInput(d.value)}
          className={ls.minW260}
        />
      </div>
      {sl.chips}
      {list.isLoading ? (
        <TableSkeleton rows={4} cols={5} />
      ) : list.isError ? (
        <LoadError message={(list.error as Error).message} />
      ) : items.length === 0 ? (
        <Text size={200} className={s.muted}>
          {q || sl.filtering
            ? 'No matches.'
            : 'Nothing discovered yet - connect Microsoft Graph on the Discovery connect card, or run a discovery once it is connected.'}
        </Text>
      ) : (
        <>
          <DataTable size="small" minWidth={720} stickyHeader>
            <TableHeader>
              <TableRow>
                <ListHeaderCell {...sl.header('display_name')}>Display name</ListHeaderCell>
                <ListHeaderCell {...sl.header('mail')}>Mail</ListHeaderCell>
                <ListHeaderCell {...sl.header('object_id')}>Object ID</ListHeaderCell>
                <ListHeaderCell {...sl.header('synced_at')}>Last synced</ListHeaderCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((g) => (
                <TableRow key={g.object_id}>
                  <TableCell title={g.display_name}>{g.display_name}</TableCell>
                  <TableCell>{g.mail ?? '—'}</TableCell>
                  <TableCell title={g.object_id}>{g.object_id}</TableCell>
                  <TableCell>{fmt(g.synced_at)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </DataTable>
          <Pager page={page} pages={pages} total={total} onPage={setPage} />
        </>
      )}
    </Card>
  );
}

/**
 * Shared phone endpoints — Common Area Phones and phone-enabled resource
 * accounts, derived from the users / resource-account snapshot. (Microsoft
 * retired the Graph device-inventory API, so there is no hardware model /
 * serial / firmware to show.)
 */
export function EndpointsTable({ base, canAdd, onAdded }: { base: string; canAdd: boolean; onAdded: () => void }) {
  const ls = useLocalStyles();
  const s = useStyles();
  const list = useQuery({
    queryKey: ['tdisc', 'endpoints', base],
    queryFn: () => api<{ items: TenantEndpoint[] }>(`${base}/endpoints`),
  });
  const items = list.data?.items ?? [];
  // Every endpoint is here (common area phones and phone-enabled resource accounts: a short list), so it sorts and filters in the browser.
  const cl = useClientList(items, {
    kind: { label: 'Type', value: (e) => (e.kind === 'common_area_phone' ? 'Common area phone' : 'Resource account'), filter: 'choice' },
    name: { label: 'Name', value: (e) => e.name, filter: 'text' },
    upn: { label: 'UPN', value: (e) => e.upn, filter: 'text' },
    number: { label: 'Number', value: (e) => e.number, filter: 'text' },
    callingPolicy: { label: 'Calling policy', value: (e) => e.callingPolicy, filter: 'choice' },
    ipPhonePolicy: { label: 'IP phone policy', value: (e) => e.ipPhonePolicy, filter: 'choice' },
    enabled: { label: 'Enabled', value: (e) => (e.enabled == null ? null : e.enabled ? 'Yes' : 'No'), filter: 'choice' },
  });
  const shown = cl.shown;
  const sel = useRowSelection();
  const sug = useSiteSuggestions();
  const [addItems, setAddItems] = useState<AddItem[] | null>(null);
  // A common area phone is added as a common area phone; a phone-enabled resource account as a resource account.
  const toItem = (e: TenantEndpoint): AddItem =>
    e.kind === 'common_area_phone'
      ? { id: e.id, label: e.name ?? e.upn ?? e.id, detail: e.upn ?? undefined, kind: 'account', as: 'cap' }
      : { id: e.id, label: e.name ?? e.upn ?? e.id, detail: e.upn ?? undefined, kind: 'resource_account' };

  return (
    <div className={ls.gridGap10}>
      {canAdd && (
        <div className={ls.flexGap8}>
          <Button size="small" appearance="primary" disabled={sel.count === 0} onClick={() => setAddItems(sel.items)}>
            Add to site… ({sel.count})
          </Button>
        </div>
      )}
      <MessageBar intent="info">
        <MessageBarBody>
          Common Area Phones and phone-enabled resource accounts found in the tenant. Microsoft
          retired the Graph device-inventory API, so hardware model / serial / firmware aren’t
          available here — that detail lives in the Teams admin center.
        </MessageBarBody>
      </MessageBar>
      {cl.chips}
      {list.isLoading ? (
        <Spinner size="tiny" label="Loading…" />
      ) : list.isError ? (
        <LoadError message={(list.error as Error).message} />
      ) : items.length === 0 ? (
        <Text size={200} className={s.muted}>
          No Common Area Phones or phone-enabled resource accounts in the last discovery.
        </Text>
      ) : shown.length === 0 ? (
        <Text size={200} className={s.muted}>
          No matches.
        </Text>
      ) : (
        <DataTable minWidth={1000} stickyHeader>
          <TableHeader>
            <TableRow>
              {canAdd && (
                <TableHeaderCell>
                  <Checkbox aria-label="Select all shown" checked={shown.length > 0 && shown.every((e) => sel.has(e.id))} onChange={(_, d) => sel.setMany(shown.map(toItem), !!d.checked)} />
                </TableHeaderCell>
              )}
              {(['kind', 'name', 'upn', 'number', 'callingPolicy', 'ipPhonePolicy', 'enabled'] as const).map((k) => (
                <ListHeaderCell key={k} {...cl.header(k)}>
                  {cl.header(k).control.label}
                </ListHeaderCell>
              ))}
              <TableHeaderCell>Site (from number)</TableHeaderCell>
              {canAdd && <TableHeaderCell />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((e, i) => (
              <TableRow key={`${e.kind}-${e.id}-${i}`}>
                {canAdd && (
                  <TableCell>
                    <Checkbox aria-label={`Select ${e.name ?? e.upn ?? ''}`} checked={sel.has(e.id)} onChange={() => sel.toggle(toItem(e))} />
                  </TableCell>
                )}
                <TableCell>
                  <Badge appearance="tint" size="small">
                    {e.kind === 'common_area_phone' ? 'Common area phone' : 'Resource account'}
                  </Badge>
                </TableCell>
                <TableCell>{e.name ?? '—'}</TableCell>
                <TableCell>{e.upn ?? '—'}</TableCell>
                <TableCell>{e.number ?? '—'}</TableCell>
                <TableCell>{e.callingPolicy ?? '—'}</TableCell>
                <TableCell>{e.ipPhonePolicy ?? '—'}</TableCell>
                <TableCell>{e.enabled == null ? '—' : e.enabled ? 'Yes' : 'No'}</TableCell>
                <TableCell>
                  <SuggestedSiteCell id={e.id} byId={sug.byId} mixedById={sug.mixedById} />
                </TableCell>
                {canAdd && (
                  <TableCell>
                    <Button size="small" appearance="subtle" onClick={() => setAddItems([toItem(e)])}>
                      Add to site…
                    </Button>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </DataTable>
      )}
      {addItems && (
        <AddToSiteDialog
          items={addItems}
          onClose={() => {
            setAddItems(null);
            sel.clear();
          }}
          onDone={onAdded}
        />
      )}
    </div>
  );
}
