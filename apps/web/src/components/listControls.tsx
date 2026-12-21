import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Button,
  Checkbox,
  Input,
  Link,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Spinner,
  TableHeaderCell,
  Tag,
  TagGroup,
  Text,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import { FilterFilled, FilterRegular } from '@fluentui/react-icons';
import { LIST_FILTER_BLANK, LIST_FILTER_NOT_BLANK, nextListSort, type ListFilterKind, type ListFilters, type ListSort } from '@tvmf/shared';
import { ALL_ROWS_SORT_TITLE, clientListRows, filterChipText, filterValueText, setFilterValues, type ClientListColumn } from '../lib/listControls';

/**
 * The pieces every list uses for sorting and column filters, so they look and behave the same everywhere: a heading with the sort arrow
 * and a filter button, the filter's popover, and the chips that show the filters in use. PagedSection (records.tsx) sends them to the
 * server; the Deployment page holds every row and uses `useClientList`.
 */

/** A choice in a filter's list: the stored value and what it reads as. */
export interface FilterChoice {
  value: string;
  label: string;
}

/** What one column offers: sorting, a filter, and how its filter values read. */
export interface ListColumnControl {
  /** the heading's words, for its chip and popover */
  label: string;
  sortable: boolean;
  /** shown on a heading that can't be sorted, to say why and where to look instead */
  sortHint?: string;
  filter?: ListFilterKind;
  /** a choice filter's fixed list */
  options?: FilterChoice[];
  /** loads a choice filter's list from what the rows hold (server lists) */
  loadOptions?: () => Promise<{ values: string[]; more: boolean }>;
  /** what a loaded value reads as */
  optionLabel?: (value: string) => string;
}

const useStyles = makeStyles({
  filterSlot: { position: 'absolute', right: '6px', top: '50%', transform: 'translateY(-50%)', zIndex: 1 },
  filterButton: { minWidth: '22px', height: '22px', ...shorthands.padding('0') },
  active: { color: tokens.colorBrandForeground1 },
  surface: { display: 'grid', ...shorthands.gap('8px'), width: '260px', maxHeight: '420px' },
  choices: { display: 'grid', ...shorthands.gap('0'), maxHeight: '260px', overflowY: 'auto' },
  actions: { display: 'flex', ...shorthands.gap('8px'), justifyContent: 'flex-end' },
  chips: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', ...shorthands.gap('6px'), ...shorthands.margin('0', '0', '6px') },
  muted: { color: tokens.colorNeutralForeground3 },
});

/** The filter button on a heading, and the popover it opens: a text box, or a list of choices to tick. */
export function ColumnFilterButton({ control, values, onChange }: { control: ListColumnControl; values: string[] | undefined; onChange: (values: string[]) => void }) {
  const s = useStyles();
  const [open, setOpen] = useState(false);
  const active = !!values?.length;
  return (
    <span className={s.filterSlot}>
      <Popover open={open} onOpenChange={(_, d) => setOpen(d.open)} positioning="below-end" trapFocus>
        <PopoverTrigger disableButtonEnhancement>
          <Button
            size="small"
            appearance="transparent"
            className={s.filterButton}
            icon={active ? <FilterFilled className={s.active} /> : <FilterRegular />}
            aria-label={active ? `Change the ${control.label} filter` : `Filter by ${control.label}`}
            title={active ? `Filtered: ${filterChipText(control.label, control.filter!, values!, control.optionLabel ?? optionLabelFrom(control))}` : `Filter by ${control.label}`}
            onClick={(e) => e.stopPropagation()}
          />
        </PopoverTrigger>
        <PopoverSurface className={s.surface} onClick={(e) => e.stopPropagation()}>
          {open && (
            <FilterEditor
              control={control}
              values={values ?? []}
              onApply={(next) => {
                onChange(next);
                setOpen(false);
              }}
            />
          )}
        </PopoverSurface>
      </Popover>
    </span>
  );
}

const optionLabelFrom = (control: ListColumnControl) => (v: string) => control.options?.find((o) => o.value === v)?.label ?? control.optionLabel?.(v) ?? v;

function FilterEditor({ control, values, onApply }: { control: ListColumnControl; values: string[]; onApply: (values: string[]) => void }) {
  const s = useStyles();
  const special = (v: string) => v === LIST_FILTER_BLANK || v === LIST_FILTER_NOT_BLANK;
  const [text, setText] = useState(control.filter === 'text' ? (values.find((v) => !special(v)) ?? '') : '');
  const [ticked, setTicked] = useState<Set<string>>(new Set(control.filter === 'choice' ? values : values.filter(special)));
  const [loaded, setLoaded] = useState<{ values: string[]; more: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (control.filter !== 'choice' || control.options || !control.loadOptions) return;
    let live = true;
    control
      .loadOptions()
      .then((r) => live && setLoaded(r))
      .catch((e: Error) => live && setError(e.message || 'Could not load the values'));
    return () => {
      live = false;
    };
    // load once, when the popover opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const labelOf = optionLabelFrom(control);
  const choices: { value: string; label: string }[] = useMemo(() => {
    const list = control.options ?? (loaded?.values ?? []).map((v) => ({ value: v, label: labelOf(v) }));
    // a value already chosen stays on the list even when the rows no longer hold it, so it can be unticked
    const extra = values.filter((v) => !special(v) && !list.some((c) => c.value === v)).map((v) => ({ value: v, label: labelOf(v) }));
    return [...list, ...extra];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [control.options, loaded, values]);
  const toggle = (v: string) =>
    setTicked((prev) => {
      const next = new Set(prev);
      if (next.has(v)) next.delete(v);
      else next.add(v);
      // empty and not empty together would match everything
      if (v === LIST_FILTER_BLANK && next.has(v)) next.delete(LIST_FILTER_NOT_BLANK);
      if (v === LIST_FILTER_NOT_BLANK && next.has(v)) next.delete(LIST_FILTER_BLANK);
      return next;
    });
  const result = () => (control.filter === 'text' ? [...(text.trim() ? [text.trim()] : []), ...[...ticked].filter(special)] : [...ticked]);
  return (
    <>
      <Text weight="semibold">{control.label}</Text>
      {control.filter === 'text' ? (
        <Input
          autoFocus
          size="small"
          placeholder="Contains…"
          value={text}
          onChange={(_, d) => setText(d.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onApply(result());
          }}
        />
      ) : error ? (
        <Text size={200}>{error}</Text>
      ) : !control.options && !loaded && control.loadOptions ? (
        <Spinner size="tiny" label="Loading values…" />
      ) : (
        <div className={s.choices}>
          {choices.length === 0 && (
            <Text size={200} className={s.muted}>
              Nothing to choose from: every row is empty here.
            </Text>
          )}
          {choices.map((c) => (
            <Checkbox key={c.value} label={c.label} checked={ticked.has(c.value)} onChange={() => toggle(c.value)} />
          ))}
          {loaded?.more && (
            <Text size={200} className={s.muted}>
              Only the first {loaded.values.length} values are listed.
            </Text>
          )}
        </div>
      )}
      <div className={s.choices}>
        <Checkbox label="Empty" checked={ticked.has(LIST_FILTER_BLANK)} onChange={() => toggle(LIST_FILTER_BLANK)} />
        <Checkbox label="Not empty" checked={ticked.has(LIST_FILTER_NOT_BLANK)} onChange={() => toggle(LIST_FILTER_NOT_BLANK)} />
      </div>
      <div className={s.actions}>
        <Button size="small" appearance="subtle" disabled={!values.length} onClick={() => onApply([])}>
          Clear
        </Button>
        <Button size="small" appearance="primary" onClick={() => onApply(result())}>
          Apply
        </Button>
      </div>
    </>
  );
}

/**
 * A column heading with the usual sort arrow (first click ascending, then descending, then back to the list's own order) and, where
 * the column can be filtered, a filter button. `aside` is anything else the heading holds on its edge (the resize handle).
 */
export function ListHeaderCell({
  control,
  sort,
  onSort,
  filterValues,
  onFilter,
  sortTitle = ALL_ROWS_SORT_TITLE,
  className,
  style,
  aside,
  children,
}: {
  control: ListColumnControl;
  /** the list's sort, and the key this heading sorts by */
  sort: { current: ListSort | null; key: string };
  onSort: (next: ListSort | null) => void;
  filterValues?: string[];
  onFilter?: (values: string[]) => void;
  sortTitle?: string;
  className?: string;
  style?: CSSProperties;
  aside?: ReactNode;
  children: ReactNode;
}) {
  const dir = sort.current?.key === sort.key ? (sort.current.dir === 'asc' ? 'ascending' : 'descending') : undefined;
  const filterable = !!control.filter && !!onFilter;
  return (
    <TableHeaderCell
      className={className}
      style={{ ...style, ...(filterable ? { paddingRight: 30 } : {}) }}
      sortable={control.sortable}
      sortDirection={dir}
      onClick={control.sortable ? () => onSort(nextListSort(sort.current, sort.key)) : undefined}
      title={control.sortable ? sortTitle : control.sortHint}
      aside={
        filterable || aside ? (
          <>
            {filterable && <ColumnFilterButton control={control} values={filterValues} onChange={onFilter!} />}
            {aside}
          </>
        ) : undefined
      }
    >
      {children}
    </TableHeaderCell>
  );
}

/** The filters in use, as chips above the list (each one removable), and "Clear filters". Shows nothing when there are none. */
export function FilterChips({ controls, filters, onChange }: { controls: Record<string, ListColumnControl>; filters: ListFilters; onChange: (next: ListFilters) => void }) {
  const s = useStyles();
  const keys = Object.keys(filters).filter((k) => filters[k]?.length);
  if (!keys.length) return null;
  return (
    <div className={s.chips}>
      <TagGroup size="small" aria-label="Filters in use" onDismiss={(_, d) => onChange(setFilterValues(filters, String(d.value), []))}>
        {keys.map((k) => {
          const c = controls[k];
          const text = c?.filter ? filterChipText(c.label, c.filter, filters[k]!, optionLabelFrom(c)) : `${k}: ${filters[k]!.map((v) => filterValueText(v)).join(' or ')}`;
          return (
            <Tag key={k} value={k} dismissible dismissIcon={{ 'aria-label': `Remove the filter ${text}` }} appearance="brand">
              {text}
            </Tag>
          );
        })}
      </TagGroup>
      <Link onClick={() => onChange({})}>Clear filters</Link>
    </div>
  );
}

/**
 * Sorting and filters for a list that already holds every row (the Deployment page): the rows to show, and what its headings and chips
 * need. Behaves like a server-paged list's, so every list in the app works the same way.
 */
export function useClientList<T>(rows: T[], columns: Record<string, ClientListColumn<T> & { label: string; options?: FilterChoice[]; sortable?: boolean }>) {
  const [sort, setSort] = useState<ListSort | null>(null);
  const [filters, setFilters] = useState<ListFilters>({});
  // Callers build `columns` on every render; what is shown only changes with the rows, the sort and the filters.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shown = useMemo(() => clientListRows(rows, columns, sort, filters), [rows, sort, filters]);
  const controls = useMemo(() => {
    const out: Record<string, ListColumnControl> = {};
    for (const [key, c] of Object.entries(columns)) {
      // a choice filter with no fixed list offers the values the rows hold
      const options =
        c.options ??
        (c.filter === 'choice'
          ? [...new Set(rows.map((r) => c.value(r)).filter((v) => v != null && String(v).trim() !== '').map(String))].sort().map((v) => ({ value: v, label: v }))
          : undefined);
      out[key] = { label: c.label, sortable: c.sortable !== false, filter: c.filter, options };
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);
  /** Spread onto a ListHeaderCell for column `key`. */
  const header = (key: string) => ({
    control: controls[key]!,
    sort: { current: sort, key },
    onSort: setSort,
    filterValues: filters[key],
    onFilter: (values: string[]) => setFilters((f) => setFilterValues(f, key, values)),
  });
  const chips = <FilterChips controls={controls} filters={filters} onChange={setFilters} />;
  return { shown, header, chips, filtering: Object.keys(filters).length > 0 };
}
