import { describe, expect, it } from 'vitest';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RecordTable, type ColumnDef, type Row } from './records';

// Which buttons a Design & Build style list shows on each row, editable or not ("Compare with Teams" is a read action).
const rows: Row[] = [
  { id: 'r1', upn: 'alex@contoso.test' },
  { id: 'r2', upn: 'sam@contoso.test' },
];
const columns: ColumnDef[] = [{ key: 'upn', label: 'UPN' }];
const compare = (r: Row) => <button aria-label="Compare with Teams" data-row={String(r.id)} />;
const extra = () => <button aria-label="Extra" />;
const noop = () => undefined;

function render(props: { readOnly: boolean; readRowAction?: (r: Row) => ReactNode; extraRowAction?: (r: Row) => ReactNode }) {
  return renderToStaticMarkup(<RecordTable rows={rows} columns={columns} removing={false} onEdit={noop} onDelete={noop} {...props} />);
}
const count = (html: string, label: string) => html.split(`aria-label="${label}"`).length - 1;

describe('RecordTable row actions', () => {
  it('shows a read action on every row of a read-only list, without Edit or Delete', () => {
    const html = render({ readOnly: true, readRowAction: compare });
    expect(count(html, 'Compare with Teams')).toBe(2);
    expect(html).toContain('data-row="r1"');
    expect(html).toContain('data-row="r2"');
    expect(count(html, 'Edit')).toBe(0);
    expect(count(html, 'Delete')).toBe(0);
  });

  it('shows the read action beside Edit and Delete on an editable list', () => {
    const html = render({ readOnly: false, readRowAction: compare });
    expect(count(html, 'Compare with Teams')).toBe(2);
    expect(count(html, 'Edit')).toBe(2);
    expect(count(html, 'Delete')).toBe(2);
  });

  it('still leaves an extra (editing) action off a read-only list', () => {
    const html = render({ readOnly: true, extraRowAction: extra });
    expect(count(html, 'Extra')).toBe(0);
    expect(count(html, 'Edit')).toBe(0);
  });

  it('leaves the editable list as it was when there is no read action', () => {
    const html = render({ readOnly: false, extraRowAction: extra });
    expect(count(html, 'Extra')).toBe(2);
    expect(count(html, 'Edit')).toBe(2);
    expect(count(html, 'Compare with Teams')).toBe(0);
  });

  it('has no actions column on a read-only list with no read action', () => {
    const withAction = render({ readOnly: true, readRowAction: compare });
    const without = render({ readOnly: true });
    // one header cell and one cell per row fewer
    expect(without.split('<th').length).toBe(withAction.split('<th').length - 1);
    expect(without.split('<td').length).toBe(withAction.split('<td').length - rows.length);
  });
});
