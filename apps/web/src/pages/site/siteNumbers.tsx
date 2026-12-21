import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Badge, Button, Card, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, DialogTrigger, Dropdown, Field, Input, Option, SearchBox, Spinner, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, Text, makeStyles, shorthands } from '@fluentui/react-components';
import { Dialog } from '../../components/AppDialog';
import { DeleteRegular } from '@fluentui/react-icons';
import { listQueryEntries, parkingInOperationsMessage, type ListFilters, type ListSort, type Paginated } from '@tvmf/shared';
import { FilterChips, ListHeaderCell, type ListColumnControl } from '../../components/listControls';
import { SERVER_SORT_TITLE, setFilterValues } from '../../lib/listControls';
import { api, ApiError } from '../../api';
import { DataTable } from '../../components/DataTable';
import { Page } from '../../components/Page';
import { LoadError, useRecordStyles, type Choice, type Row } from '../../components/records';
import { isFlowStale } from './siteShared';

const useLocalStyles = makeStyles({
  minW180: { minWidth: '180px' },
  minW130: { minWidth: '130px' },
  styled: { fontFamily: "ui-monospace, monospace" },
  flexGap8: { display: "flex", ...shorthands.gap('8px') },
  flex1: { flex: 1 },
  gridGap4: { display: "grid", ...shorthands.gap('4px') },
  mt8: { marginTop: '8px' },
});


/** The Numbers list's headings: what each sorts and filters by on the server (the status has its own drop-down above the list). */
const NUMBER_COLUMNS: Record<'e164' | 'range' | 'status' | 'holder', ListColumnControl> = {
  e164: { label: 'Number', sortable: true, filter: 'text' },
  range: { label: 'Range', sortable: true },
  status: { label: 'Status', sortable: true },
  holder: { label: 'Holder', sortable: true, filter: 'text' },
};

interface PhoneNumber {
  id: string;
  e164: string;
  status: 'available' | 'reserved' | 'assigned' | 'parked';
  holder_type: string | null;
  holder_name: string | null;
  /** released in Teams: not to be reassigned before this (number cool-off) */
  cooling_until: string | null;
  cooling_reason: string | null;
  /** what Teams says (set by the Discovery sync): the live holder, and any clash with the Site Data holder */
  live_status: string | null;
  live_holder_name: string | null;
  live_holder_upn: string | null;
  live_only: boolean;
  conflict: string | null;
  /** kept with the carrier for a retention fee; not assignable until brought back into use */
  parked_at: string | null;
  range_start: string | null;
  range_end: string | null;
}

export function NumberInventory({
  base,
  siteId,
  sitecode,
  operations,
  canPark,
  locked,
  onChanged,
}: {
  base: string;
  siteId: string;
  sitecode: string;
  /** The site is in operations: numbers are parked only through a service request. */
  operations: boolean;
  /** Project managers and engineers park spare numbers before the site moves to operations. */
  canPark: boolean;
  locked: boolean;
  onChanged: () => void;
}) {
  const ls = useLocalStyles();
  const s = useRecordStyles();
  const [statusFilter, setStatusFilter] = useState<'all' | 'available' | 'reserved' | 'assigned' | 'parked'>('all');
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const limit = 50;
  // Sorted and filtered on the server, across every page, like the other Site Data lists.
  const [sort, setSortState] = useState<ListSort | null>(null);
  const [filters, setFiltersState] = useState<ListFilters>({});
  const setSort = (next: ListSort | null) => {
    setSortState(next);
    setPage(1);
  };
  const setFilters = (next: ListFilters) => {
    setFiltersState(next);
    setPage(1);
  };
  const header = (key: keyof typeof NUMBER_COLUMNS) => ({
    control: NUMBER_COLUMNS[key],
    sort: { current: sort, key },
    onSort: setSort,
    filterValues: filters[key],
    onFilter: NUMBER_COLUMNS[key].filter ? (values: string[]) => setFilters(setFilterValues(filters, key, values)) : undefined,
    sortTitle: SERVER_SORT_TITLE,
  });

  useEffect(() => {
    const h = setTimeout(() => {
      setQ(qInput.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(h);
  }, [qInput]);

  const qs = new URLSearchParams({ siteId, page: String(page), limit: String(limit) });
  if (statusFilter !== 'all') qs.set('status', statusFilter);
  if (q) qs.set('q', q);
  for (const [k, v] of listQueryEntries(sort, filters)) qs.append(k, v);

  const list = useQuery({
    queryKey: ['site-numbers', base, siteId, statusFilter, q, sort, filters, page],
    queryFn: () => api<Paginated<PhoneNumber>>(`${base}/numbers?${qs.toString()}`),
  });

  const reserve = useMutation({
    mutationFn: ({ id, reserved }: { id: string; reserved: boolean }) =>
      api(`${base}/numbers/${id}/reserve`, { method: 'PATCH', body: JSON.stringify({ reserved }) }),
    onSuccess: () => {
      list.refetch();
      onChanged();
    },
  });

  const [parkError, setParkError] = useState<string | null>(null);
  const park = useMutation({
    mutationFn: ({ id, parked }: { id: string; parked: boolean }) => api(`${base}/numbers/${id}/park`, { method: 'PATCH', body: JSON.stringify({ parked }) }),
    onSuccess: () => {
      setParkError(null);
      list.refetch();
      onChanged();
    },
    onError: (e) => setParkError(e instanceof ApiError ? e.message : 'Could not change the number.'),
  });
  const parking = canPark && !operations;

  // Number cool-off: released numbers wait this long before they can be given to someone else (0 = off).
  const policy = useQuery({ queryKey: ['number-policy', base], queryFn: () => api<{ cooloff_days: number }>(`${base}/number-policy`) });
  const [daysInput, setDaysInput] = useState<string | null>(null);
  const savePolicy = useMutation({
    mutationFn: (days: number) => api(`${base}/number-policy`, { method: 'PATCH', body: JSON.stringify({ cooloff_days: days }) }),
    onSuccess: () => {
      setDaysInput(null);
      policy.refetch();
    },
  });
  const [ending, setEnding] = useState<PhoneNumber | null>(null);
  const [reason, setReason] = useState('');
  const endCooloff = useMutation({
    mutationFn: () => api(`${base}/numbers/${ending!.id}/end-cooloff`, { method: 'POST', body: JSON.stringify({ reason }) }),
    onSuccess: () => {
      setEnding(null);
      setReason('');
      list.refetch();
    },
  });
  const cooling = (n: PhoneNumber) => !!n.cooling_until && Date.parse(n.cooling_until) > Date.now();

  const total = list.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / limit));
  const items = list.data?.items ?? [];

  return (
    <Card className={s.card}>
      <div className={s.cardHead}>
        <div>
          <Text weight="semibold">
            Numbers <span className={s.muted}>({total})</span>
          </Text>
          <Text size={200} className={s.muted} block>
            Generated from this site's ranges. Assign numbers to users, CAPs or resource accounts.
          </Text>
          <Text size={200} className={s.muted} block>
            {operations
              ? parkingInOperationsMessage(sitecode)
              : 'Park the spare numbers the customer is keeping before the site moves to operations: a parked number costs only the carrier\'s retention fee and cannot be given to anyone until it is brought back into use.'}
          </Text>
          {policy.data && (
            <Text size={200} className={s.muted} block>
              A number released in Teams cools off for{' '}
              {daysInput === null ? (
                <>
                  <b>{policy.data.cooloff_days === 0 ? 'no days (off)' : `${policy.data.cooloff_days} days`}</b> before it can be reused
                  {!locked && (
                    <Button size="small" appearance="transparent" onClick={() => setDaysInput(String(policy.data!.cooloff_days))}>
                      Change
                    </Button>
                  )}
                </>
              ) : (
                <>
                  <Input size="small" type="number" value={daysInput} onChange={(_, d) => setDaysInput(d.value)} className={ls.minW130} /> days (0 turns it off){' '}
                  <Button size="small" appearance="primary" disabled={savePolicy.isPending || daysInput === '' || Number(daysInput) < 0} onClick={() => savePolicy.mutate(Number(daysInput))}>
                    Save
                  </Button>{' '}
                  <Button size="small" onClick={() => setDaysInput(null)}>
                    Cancel
                  </Button>
                </>
              )}
            </Text>
          )}
        </div>
        <div className={s.toolbar}>
          <SearchBox
            size="small"
            placeholder="Search number…"
            value={qInput}
            onChange={(_, d) => setQInput(d.value)}
            className={ls.minW180}
          />
          <Dropdown
            size="small"
            value={statusFilter}
            selectedOptions={[statusFilter]}
            onOptionSelect={(_, d) => {
              setStatusFilter((d.optionValue as typeof statusFilter) ?? 'all');
              setPage(1);
            }}
            className={ls.minW130}
          >
            {['all', 'available', 'reserved', 'assigned', 'parked'].map((o) => (
              <Option key={o} value={o}>
                {o}
              </Option>
            ))}
          </Dropdown>
        </div>
      </div>

      {list.isError && <LoadError message={(list.error as Error).message} />}
      {parkError && <LoadError message={parkError} />}
      <FilterChips controls={NUMBER_COLUMNS} filters={filters} onChange={setFilters} />
      {list.isLoading ? (
        <Spinner size="tiny" />
      ) : items.length === 0 ? (
        <Text size={200} className={s.muted}>
          {total === 0 && !q && !Object.keys(filters).length ? 'Add a number range to generate the inventory.' : 'No matches.'}
        </Text>
      ) : (
        <>
          <DataTable size="small" minWidth={640} stickyHeader>
              <TableHeader>
                <TableRow>
                  <ListHeaderCell {...header('e164')}>Number</ListHeaderCell>
                  <ListHeaderCell {...header('range')}>Range</ListHeaderCell>
                  <ListHeaderCell {...header('status')}>Status</ListHeaderCell>
                  <ListHeaderCell {...header('holder')}>Holder</ListHeaderCell>
                  {(!locked || parking) && <TableHeaderCell />}
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((n) => (
                  <TableRow key={n.id}>
                    <TableCell className={ls.styled}>{n.e164}</TableCell>
                    <TableCell>
                      {n.range_start
                        ? n.range_end && n.range_end !== n.range_start
                          ? `${n.range_start} – ${n.range_end}`
                          : n.range_start
                        : '—'}
                    </TableCell>
                    <TableCell>
                      <Badge
                        appearance="tint"
                        color={
                          n.status === 'assigned'
                            ? 'success'
                            : n.status === 'reserved'
                              ? 'warning'
                              : n.status === 'parked'
                                ? 'subtle'
                                : 'informative'
                        }
                        title={n.status === 'parked' && n.parked_at ? `Parked on ${new Date(n.parked_at).toLocaleDateString()}` : undefined}
                      >
                        {n.status}
                      </Badge>
                      {cooling(n) && (
                        <Badge appearance="tint" color="warning" title={n.cooling_reason ?? 'Released in Teams'}>
                          cooling off until {new Date(n.cooling_until!).toLocaleDateString()}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      {n.holder_name ? `${n.holder_name} (${n.holder_type})` : n.live_status ? `${n.live_holder_name ?? n.live_holder_upn ?? 'Another object'} (live in Teams)` : '—'}
                      {n.conflict && (
                        <Badge appearance="tint" color="danger" title={n.conflict}>
                          Conflict with Teams
                        </Badge>
                      )}
                      {n.conflict && <Text size={200} className={s.muted} block>{n.conflict}</Text>}
                    </TableCell>
                    {(!locked || parking) && (
                      <TableCell>
                        {!locked && cooling(n) && (
                          <Button size="small" appearance="subtle" onClick={() => setEnding(n)}>
                            End cool-off
                          </Button>
                        )}
                        {parking && (n.status === 'available' || n.status === 'parked') && !n.live_status && (
                          <Button
                            size="small"
                            appearance="subtle"
                            disabled={park.isPending}
                            onClick={() => park.mutate({ id: n.id, parked: n.status !== 'parked' })}
                          >
                            {n.status === 'parked' ? 'Unpark' : 'Park'}
                          </Button>
                        )}
                        {!locked && (n.status === 'available' || n.status === 'reserved') && (
                          <Button
                            size="small"
                            appearance="subtle"
                            disabled={reserve.isPending}
                            onClick={() =>
                              reserve.mutate({ id: n.id, reserved: n.status !== 'reserved' })
                            }
                          >
                            {n.status === 'reserved' ? 'Release' : 'Reserve'}
                          </Button>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
          </DataTable>
          {pages > 1 && (
            <div className={s.pager}>
              <Text size={200} className={s.muted}>
                Page {page} of {pages} · {total} total
              </Text>
              <Button
                size="small"
                appearance="subtle"
                disabled={page <= 1 || list.isFetching}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Prev
              </Button>
              <Button
                size="small"
                appearance="subtle"
                disabled={page >= pages || list.isFetching}
                onClick={() => setPage((p) => Math.min(pages, p + 1))}
              >
                Next
              </Button>
            </div>
          )}
        </>
      )}
      {ending && (
        <Dialog open onOpenChange={(_, d) => !d.open && setEnding(null)}>
          <DialogSurface>
            <DialogBody>
              <DialogTitle>End the cool-off for {ending.e164}?</DialogTitle>
              <DialogContent>
                <Text block>
                  It was released in Teams and is held until {new Date(ending.cooling_until!).toLocaleDateString()} so its new holder does not get calls meant
                  for the previous one. Say why it must be reused now - this is recorded.
                </Text>
                <Field label="Reason" required>
                  <Input value={reason} onChange={(_, d) => setReason(d.value)} maxLength={500} />
                </Field>
                {endCooloff.isError && <LoadError message={endCooloff.error instanceof ApiError ? endCooloff.error.message : 'Could not end the cool-off.'} />}
              </DialogContent>
              <DialogActions>
                <DialogTrigger disableButtonEnhancement>
                  <Button appearance="secondary">Cancel</Button>
                </DialogTrigger>
                <Button appearance="primary" disabled={reason.trim().length < 3 || endCooloff.isPending} onClick={() => endCooloff.mutate()}>
                  End cool-off
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
    </Card>
  );
}

/* --------------------- resource-account number manager --------------------- */

export function RaNumbersButton({
  ra,
  available,
  base,
  onChanged,
}: {
  ra: Row & { name: string; phone_numbers: { id: string; e164: string }[] };
  available: Choice[];
  base: string;
  onChanged: () => void;
}) {
  const ls = useLocalStyles();
  const s = useRecordStyles();
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState('');
  const [error, setError] = useState<string | null>(null);

  const attach = useMutation({
    mutationFn: () =>
      api(`${base}/resource-accounts/${ra.id}/numbers`, {
        method: 'POST',
        body: JSON.stringify({ phone_number_id: pick }),
      }),
    onSuccess: () => {
      setPick('');
      setError(null);
      onChanged();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Failed'),
  });
  const detach = useMutation({
    mutationFn: (numberId: string) =>
      api(`${base}/resource-accounts/${ra.id}/numbers/${numberId}`, { method: 'DELETE' }),
    onSuccess: onChanged,
  });

  return (
    <>
      <Button size="small" appearance="subtle" onClick={() => setOpen(true)}>
        Numbers ({ra.phone_numbers?.length ?? 0})
      </Button>
      <Dialog open={open} onOpenChange={(_, d) => setOpen(d.open)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Numbers for {ra.name}</DialogTitle>
            <DialogContent>
              <div className={s.dialogForm}>
                <div className={s.chips}>
                  {(ra.phone_numbers?.length ?? 0) === 0 && (
                    <Text size={200} className={s.muted}>
                      None attached.
                    </Text>
                  )}
                  {(ra.phone_numbers ?? []).map((n) => (
                    <Badge key={n.id} appearance="outline" size="large">
                      {n.e164}
                      <Button
                        size="small"
                        appearance="transparent"
                        icon={<DeleteRegular />}
                        aria-label="Detach"
                        onClick={() => detach.mutate(n.id)}
                      />
                    </Badge>
                  ))}
                </div>
                <Field label="Attach an available number">
                  <div className={ls.flexGap8}>
                    <Dropdown
                      placeholder="Select…"
                      selectedOptions={pick ? [pick] : []}
                      value={available.find((c) => c.value === pick)?.label ?? ''}
                      onOptionSelect={(_, d) => setPick(d.optionValue ?? '')}
                      className={ls.flex1}
                    >
                      {available.map((c) => (
                        <Option key={c.value} value={c.value}>
                          {c.label}
                        </Option>
                      ))}
                    </Dropdown>
                    <Button
                      appearance="primary"
                      disabled={!pick || attach.isPending}
                      onClick={() => attach.mutate()}
                    >
                      Attach
                    </Button>
                  </div>
                </Field>
                {error && <LoadError message={error} />}
              </div>
            </DialogContent>
            <DialogActions>
              <DialogTrigger disableButtonEnhancement>
                <Button appearance="secondary">Close</Button>
              </DialogTrigger>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </>
  );
}

/* ------------------------ Call flows wizard import ------------------------ */

/**
 * "Import to Design & Build" - the row action on a wizard-captured Call
 * flows row. Converts the capture into a real build_auto_attendants/
 * build_call_queues row via BuildService.importFlowWizard, then shows
 * whatever it couldn't resolve (an unmatched agent name, an unlinked
 * department) so the engineer knows exactly what to fix. Once imported, the
 * row instead links straight into Design & Build for that review.
 */
export function FlowImportButton({
  flow,
  tid,
  siteId,
  onChanged,
}: {
  flow: Row & { wizard_answers?: unknown; imported_at?: string | null; updated_at?: string | null };
  tid: string;
  siteId: string;
  onChanged: () => void;
}) {
  const ls = useLocalStyles();
  const [warnings, setWarnings] = useState<string[] | null>(null);
  const [alsoImported, setAlsoImported] = useState<{ name: string; kind: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  // The row this capture updates has been deployed: what the import would replace, waiting for a yes.
  const [confirm, setConfirm] = useState<string | null>(null);
  const doImport = useMutation({
    mutationFn: (confirmed: boolean) =>
      api<{ warnings: string[]; alsoImported?: { name: string; kind: string }[] }>(`/t/${tid}/build/flows/${flow.id}/import`, {
        method: 'POST',
        body: JSON.stringify(confirmed ? { confirm: true } : {}),
      }),
    onSuccess: (r) => {
      setError(null);
      setConfirm(null);
      setWarnings(r.warnings ?? []);
      setAlsoImported(r.alsoImported ?? []);
      onChanged();
    },
    onError: (e) => {
      const body = e instanceof ApiError ? (e.body as { code?: string } | undefined) : undefined;
      if (e instanceof ApiError && e.status === 409 && body?.code === 'confirm_import') {
        setConfirm(e.message);
        return;
      }
      setError(e instanceof ApiError ? e.message : 'Import failed');
    },
  });

  if (!flow.wizard_answers) return null;
  const stale = isFlowStale(flow);
  // The trigger swaps to "Imported →" the moment the row list refetches
  // (onChanged, called from the same onSuccess that also opens the
  // warnings dialog below) - keep the dialog itself unconditional so that
  // refetch doesn't unmount it out from under a warnings dialog that just
  // opened. Confirmed live: without this, the dialog never appeared at all.
  return (
    <>
      {flow.imported_at && !stale ? (
        <Link to={`/build/sites/${siteId}`}>
          <Button size="small" appearance="subtle">
            Imported →
          </Button>
        </Link>
      ) : (
        <Button
          size="small"
          appearance={stale ? 'primary' : 'subtle'}
          disabled={doImport.isPending}
          onClick={() => doImport.mutate(false)}
          title={stale ? "This row was edited since it was last synced to Design & Build" : undefined}
        >
          {doImport.isPending ? 'Syncing…' : stale ? 'Update Design & Build' : 'Import to Design & Build'}
        </Button>
      )}
      <Dialog open={!!confirm} onOpenChange={(_, d) => !d.open && setConfirm(null)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Replace a deployed {flow.kind === 'auto_attendant' ? 'auto attendant' : 'call queue'}?</DialogTitle>
            <DialogContent>
              <Text block>{confirm}</Text>
              <Text block size={200} className={ls.mt8}>
                Its name stays as deployed. Nothing changes in Teams until it is deployed again.
              </Text>
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button appearance="primary" disabled={doImport.isPending} onClick={() => doImport.mutate(true)}>
                {doImport.isPending ? 'Importing…' : 'Replace with the capture'}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
      <Dialog
        open={warnings !== null || !!error}
        onOpenChange={(_, d) => {
          if (!d.open) {
            setWarnings(null);
            setError(null);
          }
        }}
      >
        <DialogSurface>
          <DialogBody>
            <DialogTitle>{error ? 'Sync failed' : 'Synced to Design & Build'}</DialogTitle>
            <DialogContent>
              {error && <Text block>{error}</Text>}
              {!error && alsoImported.length > 0 && (
                <Text block>
                  Also imported, because this call flow sends calls to them:{' '}
                  {alsoImported.map((a) => `${a.name} (${a.kind === 'auto_attendant' ? 'auto attendant' : 'call queue'})`).join(', ')}.
                </Text>
              )}
              {warnings && warnings.length === 0 && <Text block>Everything resolved cleanly - no follow-up needed.</Text>}
              {warnings && warnings.length > 0 && (
                <div className={ls.gridGap4}>
                  <Text block>This needs a quick check in Design & Build:</Text>
                  {warnings.map((w, i) => (
                    <Text key={i} size={200} block>
                      · {w}
                    </Text>
                  ))}
                </div>
              )}
            </DialogContent>
            <DialogActions>
              <DialogTrigger disableButtonEnhancement>
                <Button appearance="secondary">Close</Button>
              </DialogTrigger>
              {!error && (
                <Link to={`/build/sites/${siteId}`}>
                  <Button appearance="primary">Open in Design & Build</Button>
                </Link>
              )}
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </>
  );
}
