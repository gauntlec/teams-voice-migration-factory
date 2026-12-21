import { lineUriToNumber, validationIssues, type BuildRowValidation, type ValidationIssue } from '@tvmf/shared';

/** A choice in the Design & Build number picker: the phone_numbers id, and what the list shows. */
export interface NumberChoice {
  value: string;
  label: string;
}

const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-10);

/**
 * The person's own numbers for the Design & Build number picker, which the list of free numbers leaves out because they are not free:
 * the number Site Data gives this person (`site_data_number`, still held by Site Data) and the number Teams has on them now when no
 * one here holds it (`teams_number`). The API adds both to each user and common area phone row. The row's current number is not
 * repeated: the picker already shows it as "(current)".
 */
export function ownNumberChoices(row: Record<string, unknown>): NumberChoice[] {
  const current = row.phone_number_id ? String(row.phone_number_id) : null;
  const live = lineUriToNumber((row.validation as BuildRowValidation | null | undefined)?.liveLineUri ?? null);
  const out: NumberChoice[] = [];
  const sdId = row.site_data_number_id ? String(row.site_data_number_id) : null;
  if (sdId && sdId !== current) {
    const sd = String(row.site_data_number ?? '');
    out.push({ value: sdId, label: `${sd} (Site Data${live && digits(live) === digits(sd) ? ', in Teams now' : ''})` });
  }
  const tId = row.teams_number_id ? String(row.teams_number_id) : null;
  if (tId && tId !== current && tId !== sdId) out.push({ value: tId, label: `${String(row.teams_number ?? '')} (in Teams now)` });
  return out;
}

/**
 * What the Validation column shows for a row that is in the tenant. Only issues that need someone count: a decided item (a number
 * change accepted or rejected, a requested number the design answered) is a record of a choice already made, so a row with nothing
 * else shows green. The hover text still lists the decided items.
 */
export function validationBadgeState(v: BuildRowValidation): { open: ValidationIssue[]; decided: ValidationIssue[]; title: string } {
  const all = validationIssues(v);
  const open = all.filter((i) => i.severity !== 'info');
  const decided = all.filter((i) => i.severity === 'info');
  const title = [...open.map((i) => i.detail), ...decided.map((i) => `Decided - ${i.label}: ${i.detail}`)].join('\n');
  return { open, decided, title };
}
