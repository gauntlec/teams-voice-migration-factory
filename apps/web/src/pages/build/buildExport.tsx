import { useState } from 'react';
import { Button, Spinner } from '@fluentui/react-components';
import { ArrowDownloadRegular } from '@fluentui/react-icons';
import { buildExportColumnWidths, buildExportFileName, buildExportSheet, listQueryEntries, type BuildExportKind, type BuildExportRow } from '@tvmf/shared';
import type { PagedListState } from '../../components/records';
import { fetchAllPages } from '../../lib/fetchAllPages';
import { useNotify } from '../../hooks/useNotify';
import { ApiError } from '../../api';

/**
 * Export to Excel on Design & Build's Users and Common area phones tabs: the ticked rows, or with none ticked every row the list
 * holds (its search, column filters and sort, across all pages). One row per user or phone with everything the design holds about it
 * (packages/shared/src/build-export.ts decides the columns).
 */
export function BuildExportButton({
  kind,
  endpoint,
  params,
  list,
  selected,
  sitecode,
  emergencyPlace,
}: {
  kind: BuildExportKind;
  /** the tab's list endpoint, e.g. `/t/<tenant>/build/users` */
  endpoint: string;
  /** the list's own filters (site, service request, handset) */
  params: Record<string, string | undefined>;
  /** the list's search, sort, column filters and how many rows match them (PagedSection's onListStateChange) */
  list: PagedListState | null;
  selected: Set<string>;
  sitecode: string;
  /** while E911 is on: the row's emergency location in words */
  emergencyPlace?: (row: BuildExportRow) => string;
}) {
  const notify = useNotify();
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      const qs = new URLSearchParams();
      // Ticked rows are found among all of the site's rows (or the service request's), so a search or filter set after ticking never
      // drops one. Otherwise the rows the list shows, in the order it shows them.
      const own = selected.size ? { siteId: params.siteId, serviceRequestId: params.serviceRequestId } : { ...params, q: list?.q || undefined };
      for (const [k, v] of Object.entries(own)) if (v) qs.set(k, v);
      if (!selected.size) for (const [k, v] of listQueryEntries(list?.sort, list?.filters)) qs.append(k, v);
      const all = await fetchAllPages<BuildExportRow>(`${endpoint}?${qs.toString()}`);
      const rows = selected.size ? all.items.filter((r) => selected.has(String(r.id))) : all.items;
      if (rows.length === 0) {
        notify('Nothing to export', { intent: 'warning' });
        return;
      }
      const sheet = buildExportSheet(rows, { kind, emergencyPlace });
      const XLSX = await import('xlsx');
      const ws = XLSX.utils.aoa_to_sheet(sheet);
      ws['!cols'] = buildExportColumnWidths(sheet).map((wch) => ({ wch }));
      ws['!autofilter'] = { ref: ws['!ref'] ?? 'A1' };
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, kind === 'users' ? 'Users' : 'Common area phones');
      XLSX.writeFile(wb, buildExportFileName(sitecode, kind));
      notify(`Exported ${rows.length} ${kind === 'users' ? (rows.length === 1 ? 'user' : 'users') : rows.length === 1 ? 'common area phone' : 'common area phones'}`);
    } catch (e) {
      notify('Export failed', { intent: 'error', body: e instanceof ApiError ? e.message : (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button size="small" icon={busy ? <Spinner size="extra-tiny" /> : <ArrowDownloadRegular />} disabled={busy} title="Download an Excel file with everything the design holds about each one" onClick={() => void run()}>
      {selected.size ? `Export selected (${selected.size})` : list ? `Export all (${list.total})` : 'Export all'}
    </Button>
  );
}
