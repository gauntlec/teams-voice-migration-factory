import { useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import {
  Badge,
  Button,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Spinner,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
  Text,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import { Dialog } from './AppDialog';
import { ArrowDownloadRegular, ArrowUploadRegular } from '@fluentui/react-icons';
import { api, ApiError } from '../api';
import { DataTable } from './DataTable';
import { DangerText } from './ui';
import { IMPORT_SETUP, parseImportGrid, type ImportContext, type ImportKind, type ParsedImportRow } from './siteImport';

const useLocalStyles = makeStyles({
  w94vwMaxW900: { maxWidth: '900px', width: "94vw" },
});


/**
 * Import users or common area phones into a Site Data site from an xlsx/csv (`kind`). Parsing and the template are done in
 * the browser with a lazy-loaded SheetJS - the API only ever sees checked JSON rows. What each kind looks like in a sheet,
 * and how a row is checked, is in siteImport.ts. See feature request "Import from Excel".
 */

const useStyles = makeStyles({
  body: { display: 'grid', ...shorthands.gap('12px'), minWidth: '640px' },
  drop: {
    ...shorthands.border('1px', 'dashed', tokens.colorNeutralStroke2),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    ...shorthands.padding('20px'),
    textAlign: 'center',
    color: tokens.colorNeutralForeground3,
    cursor: 'pointer',
  },
  summary: { display: 'flex', ...shorthands.gap('8px'), flexWrap: 'wrap', alignItems: 'center' },
  scroll: { maxHeight: '46vh', overflowY: 'auto' },
  muted: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
});

type ImportResult = {
  created: number;
  skipped: number;
  /** common area phones: imported without a number */
  numbersNotGiven?: number;
  /** users: given the sheet's number as their phone number */
  numbersGiven?: number;
  /** users: the sheet's number wasn't free in the site's ranges, so it was kept as their requested number */
  numbersRequested?: number;
  errors: { row: number; message: string }[];
};

export function ImportUsersDialog({
  kind = 'users',
  base,
  siteId,
  siteCode,
  policyNames,
  onClose,
  onDone,
}: {
  /** users (the default) or common area phones */
  kind?: ImportKind;
  base: string;
  siteId: string;
  siteCode: string;
  policyNames: string[];
  onClose: () => void;
  onDone: () => void;
}) {
  const setup = IMPORT_SETUP[kind];
  const ls = useLocalStyles();
  const s = useStyles();
  const fileRef = useRef<HTMLInputElement>(null);
  const [parsing, setParsing] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const [parsed, setParsed] = useState<ParsedImportRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [templateBusy, setTemplateBusy] = useState(false);
  const [templateDone, setTemplateDone] = useState(false);

  const loadXlsx = () => import('xlsx');

  const validRows = useMemo(
    () => (parsed ?? []).filter((p) => p.status !== 'error' && p.status !== 'skip').map((p) => p.row),
    [parsed],
  );

  async function handleFile(file: File) {
    setErr(null);
    setResult(null);
    setParsing(true);
    setFileName(file.name);
    try {
      const XLSX = await loadXlsx();
      // Read fresh each time a file is loaded: the rows and free numbers change with every import and delete.
      const [ctx, siteNumbers] = await Promise.all([
        api<ImportContext>(`${base}/${kind}/import-context?siteId=${siteId}`),
        // e164 -> sitecode for every number in the tenant, so a requested number that belongs to another site
        // can be told apart from one nobody owns. Only a nicety: without it the row is flagged as not free.
        api<{ e164: string; sitecode: string }[]>(`${base}/numbers/site-map`).catch(() => [] as { e164: string; sitecode: string }[]),
      ]);
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const grid = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, blankrows: false, defval: '' });
      const out = parseImportGrid(kind, grid, { ctx, siteCode, siteNumbers, policyNames });
      setParsed(out);
    } catch (e) {
      setParsed(null);
      setErr(e instanceof Error ? e.message : 'Could not read the file.');
    } finally {
      setParsing(false);
    }
  }

  async function downloadTemplate() {
    setErr(null);
    setTemplateBusy(true);
    try {
      const XLSX = await loadXlsx();
      const ws = XLSX.utils.aoa_to_sheet([setup.templateColumns, setup.templateExample]);
      ws['!cols'] = setup.templateColumns.map(() => ({ wch: 22 }));
      const notes = XLSX.utils.aoa_to_sheet(setup.templateNotes);
      notes['!cols'] = [{ wch: 18 }, { wch: 10 }, { wch: 80 }];
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, setup.sheetName);
      XLSX.utils.book_append_sheet(wb, notes, 'How to fill this in');
      XLSX.writeFile(wb, setup.fileName);
      setTemplateDone(true);
      setTimeout(() => setTemplateDone(false), 2000);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not build the template file.');
    } finally {
      setTemplateBusy(false);
    }
  }

  const importMut = useMutation({
    mutationFn: () =>
      api<ImportResult>(
        `${base}/${kind}/import`,
        { method: 'POST', body: JSON.stringify({ site_id: siteId, rows: validRows }) },
      ),
    onSuccess: (r) => {
      setResult(r);
      onDone();
    },
    onError: (e) => {
      // The API validates the whole rows[] array in one pass, so a single bad
      // row rejects the entire batch - surface which row and why, rather than
      // the pipe's bare "Validation failed", or this is undiagnosable without
      // reading network logs.
      const issues = e instanceof ApiError && e.body && typeof e.body === 'object' && 'issues' in e.body
        ? ((e.body as { issues?: { path: string; message: string }[] }).issues ?? [])
        : [];
      if (issues.length) {
        const validParsed = (parsed ?? []).filter((p) => p.status !== 'error' && p.status !== 'skip'); // the rows sent, in order
        const detail = issues
          .map((iss) => {
            const m = /^rows\.(\d+)\.(.+)$/.exec(iss.path);
            if (!m) return `${iss.path || 'request'}: ${iss.message}`;
            const entry = validParsed[Number(m[1])];
            const name = entry ? setup.labelOf(entry.row) : '';
            const label = entry ? ` (row ${entry.n}${name ? `, ${name}` : ''})` : '';
            return `${iss.message}${label}`;
          })
          .join('; ');
        setErr(`Import failed - ${detail}`);
      } else {
        setErr(e instanceof ApiError ? e.message : 'Import failed');
      }
    },
  });

  const counts = useMemo(() => {
    const c = { ok: 0, warn: 0, error: 0, skip: 0, otherSite: 0 };
    for (const p of parsed ?? []) {
      c[p.status] += 1;
      if (p.numberFlag === 'other-site') c.otherSite += 1;
    }
    return c;
  }, [parsed]);

  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface className={ls.w94vwMaxW900}>
        <DialogBody>
          <DialogTitle>{setup.title}</DialogTitle>
          <DialogContent>
            <div className={s.body}>
              <div className={s.summary}>
                <Button
                  size="small"
                  icon={templateBusy ? <Spinner size="tiny" /> : <ArrowDownloadRegular />}
                  disabled={templateBusy}
                  onClick={downloadTemplate}
                >
                  {templateDone ? 'Downloaded' : 'Download template'}
                </Button>
                <Text className={s.muted}>{setup.hint}</Text>
              </div>

              <input
                ref={fileRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleFile(f);
                  e.target.value = '';
                }}
              />
              <div
                className={s.drop}
                onClick={() => fileRef.current?.click()}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const f = e.dataTransfer.files?.[0];
                  if (f) void handleFile(f);
                }}
              >
                {parsing ? (
                  <Spinner size="tiny" label="Reading…" />
                ) : fileName ? (
                  <>Loaded <b>{fileName}</b> — click to choose another</>
                ) : (
                  <>Click to choose a file, or drop it here</>
                )}
              </div>

              {err && (
                <DangerText>{err}</DangerText>
              )}

              {result && (
                <Text>
                  Imported <b>{result.created}</b> · skipped <b>{result.skipped}</b> ({setup.skippedBecause})
                  {result.numbersNotGiven ? ` · ${result.numbersNotGiven} without a number (not free on this site)` : ''}
                  {result.numbersGiven ? ` · ${result.numbersGiven} given their phone number` : ''}
                  {result.numbersRequested
                    ? ` · ${result.numbersRequested} without a number yet: theirs isn’t free in this site’s ranges, so it is kept as the number they asked for and given to them if a range holding it is added`
                    : ''}
                  {result.errors.length ? ` · ${result.errors.length} failed: ${result.errors.map((x) => x.message).filter((m, i, a) => a.indexOf(m) === i).join('; ')}` : ''}.
                </Text>
              )}

              {parsed && !result && (
                <>
                  <div className={s.summary}>
                    <Badge appearance="tint" color="success">{counts.ok} ready</Badge>
                    {counts.warn - counts.otherSite > 0 && (
                      <Badge appearance="tint" color="warning">{counts.warn - counts.otherSite} with warnings</Badge>
                    )}
                    {counts.otherSite > 0 && (
                      <Badge appearance="tint" color="important">{counts.otherSite} number from another site</Badge>
                    )}
                    {counts.skip > 0 && (
                      <Badge appearance="tint" color="informative">{counts.skip} already imported (skipped)</Badge>
                    )}
                    {counts.error > 0 && (
                      <Badge appearance="tint" color="danger">{counts.error} skipped (errors)</Badge>
                    )}
                  </div>
                  <div className={s.scroll}>
                    <DataTable size="small" minWidth={640}>
                      <TableHeader>
                        <TableRow>
                          <TableHeaderCell>#</TableHeaderCell>
                          {setup.preview.map((c) => (
                            <TableHeaderCell key={c.field}>{c.label}</TableHeaderCell>
                          ))}
                          <TableHeaderCell>Status</TableHeaderCell>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {parsed.map((p) => (
                          <TableRow key={p.n}>
                            <TableCell>{p.n}</TableCell>
                            {setup.preview.map((c) => (
                              <TableCell key={c.field}>{p.row[c.field] ?? '—'}</TableCell>
                            ))}
                            <TableCell>
                              <Badge
                                appearance="tint"
                                size="small"
                                color={
                                  p.status === 'ok'
                                    ? 'success'
                                    : p.status === 'error'
                                      ? 'danger'
                                      : p.status === 'skip'
                                        ? 'informative'
                                        : p.numberFlag === 'other-site'
                                          ? 'important'
                                          : 'warning'
                                }
                              >
                                {p.status === 'ok' ? 'Ready' : p.notes.join(' · ')}
                              </Badge>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </DataTable>
                  </div>
                </>
              )}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onClose}>
              {result ? 'Close' : 'Cancel'}
            </Button>
            {parsed && !result && (
              <Button
                appearance="primary"
                icon={<ArrowUploadRegular />}
                disabled={validRows.length === 0 || importMut.isPending}
                onClick={() => importMut.mutate()}
              >
                {importMut.isPending ? 'Importing…' : `Import ${validRows.length} valid row${validRows.length === 1 ? '' : 's'}`}
              </Button>
            )}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
