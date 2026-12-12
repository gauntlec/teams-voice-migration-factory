import { useMemo, useState, type ReactNode } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  Badge,
  Button,
  Card,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Dropdown,
  Field,
  Input,
  Link,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  MessageBar,
  MessageBarBody,
  Option,
  SearchBox,
  Spinner,
  Text,
  Textarea,
  makeStyles,
  mergeClasses,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import { Dialog } from '../components/AppDialog';
import {
  AddRegular,
  AttachRegular,
  ChatRegular,
  CheckmarkRegular,
  CopyRegular,
  DeleteRegular,
  EditRegular,
  MoreHorizontalRegular,
} from '@fluentui/react-icons';
import {
  BUG_SEVERITIES,
  BUG_SEVERITY_LABELS,
  BUG_STATUSES,
  BUG_STATUS_LABELS,
  BUG_ATTACHMENT_MAX_BYTES,
  FEATURE_AREAS,
  type BugReport,
  type BugReportAttachment,
  type BugSeverity,
  type BugStatus,
  type FeatureArea,
  boardRepliesForPrompt,
  type BoardReply,
} from '@tvmf/shared';
import { api, apiDownload, ApiError, apiUpload } from '../api';
import { useAuth } from '../auth';
import { Page } from '../components/Page';
import { CardReplies, ReplyCount, copyText, copyTextLater, fetchReplies, focusReplyBox } from '../components/CardReplies';

const useLocalStyles = makeStyles({
  flexGap2: { display: "flex", ...shorthands.gap('2px') },
  maxW320Mb8: { maxWidth: '320px', marginBottom: '8px' },
  dangerFill: { backgroundColor: tokens.colorPaletteRedBackground3 },
});


/* --------------------------------- styles --------------------------------- */
// Mirrors apps/web/src/pages/FeatureRequests.tsx's board/card/dialog layout -
// same board pattern, bug-shaped fields.

const useStyles = makeStyles({
  board: {
    display: 'flex',
    ...shorthands.gap('12px'),
    alignItems: 'flex-start',
    overflowX: 'auto',
    ...shorthands.padding('4px', '2px', '12px'),
  },
  column: {
    flex: '0 0 280px',
    width: '280px',
    backgroundColor: tokens.colorNeutralBackground2,
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    ...shorthands.border('1px', 'solid', tokens.colorNeutralStroke2),
    display: 'flex',
    flexDirection: 'column',
    maxHeight: 'calc(100vh - 210px)',
  },
  columnOver: { ...shorthands.borderColor(tokens.colorBrandStroke1), backgroundColor: tokens.colorNeutralBackground2Hover },
  columnHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    ...shorthands.padding('10px', '12px'),
    ...shorthands.borderBottom('1px', 'solid', tokens.colorNeutralStroke2),
    fontWeight: tokens.fontWeightSemibold,
    fontSize: tokens.fontSizeBase300,
  },
  columnBody: {
    display: 'flex',
    flexDirection: 'column',
    ...shorthands.gap('8px'),
    ...shorthands.padding('8px'),
    overflowY: 'auto',
  },
  card: {
    ...shorthands.padding('10px'),
    display: 'grid',
    ...shorthands.gap('6px'),
    cursor: 'grab',
    // columnBody is a column-direction flex list, and Fluent's Card ships
    // its own `overflow: hidden` on the root - per the flexbox spec, a
    // flex item with non-visible overflow gets an automatic min-height of
    // 0 instead of one based on its content, so once a column's cards
    // exceed the column's available height, flexbox silently squashed
    // every card down to whatever height fit rather than leaving them at
    // their natural size and letting columnBody's own overflowY:auto
    // scroll - the second half of a wrapped title (or the note/footer
    // below it) was getting sheared off with no ellipsis, not just
    // visually truncated. flexShrink:0 makes cards report their real
    // content height instead.
    flexShrink: 0,
    // Width/style are fixed here; the actual hue is set per-card via an
    // inline `borderColor` (BUG_STATUS_COLOR) since it's data-driven, not a
    // fixed variant makeStyles can enumerate as its own class.
    ...shorthands.borderWidth('1.5px'),
    ...shorthands.borderStyle('solid'),
  },
  cardOpen: {
    display: 'grid',
    ...shorthands.gap('6px'),
    cursor: 'pointer',
    ...shorthands.margin('-4px', '-4px', '0'),
    ...shorthands.padding('4px'),
    ...shorthands.borderRadius(tokens.borderRadiusSmall),
    ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover },
  },
  cardTitle: { fontWeight: tokens.fontWeightSemibold, fontSize: tokens.fontSizeBase300, lineHeight: '1.3' },
  // Replaces a plain Badge for the "area" tag - Badge's `color` prop is
  // limited to 8 fixed semantic tokens (brand/danger/informative/etc), not
  // enough to give all 10 FEATURE_AREAS their own distinct hue, so this is
  // styled directly with AREA_COLOR's own fg/bg/border set inline per row.
  areaTag: {
    display: 'inline-flex',
    alignItems: 'center',
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightMedium,
    lineHeight: '16px',
    ...shorthands.padding('1px', '7px'),
    ...shorthands.borderRadius(tokens.borderRadiusCircular),
    ...shorthands.border('1px', 'solid', 'transparent'),
  },
  // The small dot in front of each column title - the same hue as that
  // status's card border, so the color coding has a visible legend instead
  // of the viewer having to guess what each border color means.
  columnDot: {
    display: 'inline-block',
    width: '8px',
    height: '8px',
    ...shorthands.borderRadius(tokens.borderRadiusCircular),
    marginRight: '8px',
    flexShrink: 0,
  },
  columnTitle: { display: 'flex', alignItems: 'center' },
  noteClamp: {
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    display: '-webkit-box',
    WebkitLineClamp: 3,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
  detailSurface: { maxWidth: '640px', width: '92vw' },
  detailBody: { display: 'grid', ...shorthands.gap('12px') },
  detailField: { display: 'grid', ...shorthands.gap('2px') },
  detailLabel: { fontSize: tokens.fontSizeBase200, fontWeight: tokens.fontWeightSemibold, color: tokens.colorNeutralForeground3 },
  detailValue: { fontSize: tokens.fontSizeBase300, whiteSpace: 'pre-wrap', ...shorthands.margin('0') },
  tags: { display: 'flex', ...shorthands.gap('4px'), flexWrap: 'wrap', alignItems: 'center' },
  cardFoot: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    ...shorthands.gap('4px'),
  },
  meta: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
  empty: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200, ...shorthands.padding('8px') },
  formSurface: { maxWidth: '680px', width: '92vw' },
  form: { display: 'grid', ...shorthands.gap('12px'), width: '100%' },
  formRow: { display: 'grid', gridTemplateColumns: '1fr 1fr', ...shorthands.gap('12px') },
});

/* ----------------------------- prompt builder ----------------------------- */

const SEVERITY_COLOR: Record<BugSeverity, 'danger' | 'warning' | 'informative' | 'subtle'> = {
  critical: 'danger',
  high: 'warning',
  medium: 'informative',
  low: 'subtle',
};

/**
 * A card's border color, by status - roughly progressive (grey "just
 * arrived" -> blue "acknowledged" -> amber "being worked" -> green
 * "shipped"), with duplicate/won't-fix pulled aside in their own hues since
 * they're not really "further along" the same line. Mirrors
 * apps/web/src/pages/FeatureRequests.tsx's own FEATURE_STATUS_COLOR - same
 * idea, that board's own status set.
 */
const BUG_STATUS_COLOR: Record<BugStatus, string> = {
  new: tokens.colorPaletteSteelBorderActive,
  confirmed: tokens.colorPaletteCornflowerBorderActive,
  in_progress: tokens.colorPaletteMarigoldBorderActive,
  fixed: tokens.colorPaletteSeafoamBorderActive,
  deployed: tokens.colorPaletteGreenBorderActive,
  wont_fix: tokens.colorPaletteBeigeBorderActive,
  duplicate: tokens.colorPaletteGrapeBorderActive,
};

/**
 * The "area" tag's fg/bg/border, by platform area - FEATURE_AREAS is shared
 * between this board and FeatureRequests.tsx, and this exact map is
 * duplicated there (no shared component between the two boards - see the
 * flexShrink comment on `card` above), so an area reads as the same color
 * on either board.
 */
const AREA_COLOR: Record<FeatureArea, { fg: string; bg: string; border: string }> = {
  'Site Data': { fg: tokens.colorPaletteBlueForeground2, bg: tokens.colorPaletteBlueBackground2, border: tokens.colorPaletteBlueBorderActive },
  Discovery: { fg: tokens.colorPaletteTealForeground2, bg: tokens.colorPaletteTealBackground2, border: tokens.colorPaletteTealBorderActive },
  'Design & Build': { fg: tokens.colorPalettePurpleForeground2, bg: tokens.colorPalettePurpleBackground2, border: tokens.colorPalettePurpleBorderActive },
  Deployment: { fg: tokens.colorPalettePumpkinForeground2, bg: tokens.colorPalettePumpkinBackground2, border: tokens.colorPalettePumpkinBorderActive },
  'Service Handover': { fg: tokens.colorPaletteLavenderForeground2, bg: tokens.colorPaletteLavenderBackground2, border: tokens.colorPaletteLavenderBorderActive },
  'Users & Access': { fg: tokens.colorPalettePinkForeground2, bg: tokens.colorPalettePinkBackground2, border: tokens.colorPalettePinkBorderActive },
  'Email & Notifications': { fg: tokens.colorPaletteGoldForeground2, bg: tokens.colorPaletteGoldBackground2, border: tokens.colorPaletteGoldBorderActive },
  'Reporting & Exports': { fg: tokens.colorPaletteForestForeground2, bg: tokens.colorPaletteForestBackground2, border: tokens.colorPaletteForestBorderActive },
  'Platform & Infrastructure': { fg: tokens.colorPaletteMinkForeground2, bg: tokens.colorPaletteMinkBackground2, border: tokens.colorPaletteMinkBorderActive },
  Other: { fg: tokens.colorPalettePlatinumForeground2, bg: tokens.colorPalettePlatinumBackground2, border: tokens.colorPalettePlatinumBorderActive },
};

function buildClaudePrompt(b: BugReport, replies: readonly BoardReply[] = []): string {
  const na = '_Not specified._';
  const lines: (string | null)[] = [
    `# Bug report: ${b.title}`,
    '',
    `- **Area:** ${b.area}`,
    `- **Severity:** ${BUG_SEVERITY_LABELS[b.severity]}`,
    b.affected_customer ? `- **Affected customer/tenant:** ${b.affected_customer}` : null,
    b.environment ? `- **Environment:** ${b.environment}` : null,
    b.reported_by_name ? `- **Reported by:** ${b.reported_by_name}` : null,
    '',
    '## Steps to reproduce',
    b.steps_to_reproduce,
    '',
    '## Expected behaviour',
    b.expected_behavior,
    '',
    '## Actual behaviour',
    b.actual_behavior,
    '',
    '## Resolution notes so far',
    b.resolution_note || na,
    '',
    b.attachment_count ? `_${b.attachment_count} file${b.attachment_count === 1 ? ' is' : 's are'} attached to this report on the Bug reports board._` : null,
    b.attachment_count ? '' : null,
    ...boardRepliesForPrompt(replies),
    '---',
    'Reproduce this in the codebase today, find the root cause, and fix it following the repo conventions in `docs/ARCHITECTURE.md` (shared `DataTable`, `makeStyles` for styling, RBAC in `packages/shared/src/rbac.ts`, plain-SQL migrations, zod DTOs in `packages/shared/src/dto.ts`). Typecheck every workspace and build the web app before finishing. When the fix ships, set this bug report to "Deployed".',
  ];
  return lines.filter((l) => l !== null).join('\n');
}

/** Copies a card's prompt, with its replies (fetched fresh, so the latest answers are in it). */
function copyPrompt(qc: QueryClient, b: BugReport): Promise<boolean> {
  if (!b.reply_count) return copyText(buildClaudePrompt(b));
  return copyTextLater(async () => buildClaudePrompt(b, await fetchReplies(qc, '/bug-reports', b.id)));
}

function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  const m = s / 60;
  if (m < 60) return `${Math.floor(m)}m ago`;
  const h = m / 60;
  if (h < 24) return `${Math.floor(h)}h ago`;
  const d = h / 24;
  if (d < 30) return `${Math.floor(d)}d ago`;
  return new Date(iso).toLocaleDateString();
}

/* --------------------------------- form ---------------------------------- */

interface FormState {
  title: string;
  area: FeatureArea | '';
  severity: BugSeverity;
  steps_to_reproduce: string;
  expected_behavior: string;
  actual_behavior: string;
  affected_customer: string;
  environment: string;
  resolution_note: string;
}

const emptyForm: FormState = {
  title: '',
  area: '',
  severity: 'medium',
  steps_to_reproduce: '',
  expected_behavior: '',
  actual_behavior: '',
  affected_customer: '',
  environment: '',
  resolution_note: '',
};

function toForm(b: BugReport): FormState {
  return {
    title: b.title,
    area: b.area,
    severity: b.severity,
    steps_to_reproduce: b.steps_to_reproduce,
    expected_behavior: b.expected_behavior,
    actual_behavior: b.actual_behavior,
    affected_customer: b.affected_customer ?? '',
    environment: b.environment ?? '',
    resolution_note: b.resolution_note ?? '',
  };
}

function BugForm({
  mode,
  admin = false,
  initial,
  onClose,
  onSaved,
}: {
  mode: 'create' | 'edit';
  /** an administrator also sets the resolution note; a reporter editing their own report does not */
  admin?: boolean;
  initial?: BugReport;
  onClose: () => void;
  onSaved: () => void;
}) {
  const s = useStyles();
  const [v, setV] = useState<FormState>(initial ? toForm(initial) : emptyForm);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof FormState>(k: K, val: FormState[K]) => setV((p) => ({ ...p, [k]: val }));

  const save = useMutation({
    mutationFn: () => {
      const base = {
        title: v.title.trim(),
        area: v.area || undefined,
        severity: v.severity,
        steps_to_reproduce: v.steps_to_reproduce.trim(),
        expected_behavior: v.expected_behavior.trim(),
        actual_behavior: v.actual_behavior.trim(),
        affected_customer: v.affected_customer.trim(),
        environment: v.environment.trim(),
      };
      return mode === 'create'
        ? api('/bug-reports', { method: 'POST', body: JSON.stringify(base) })
        : api(`/bug-reports/${initial!.id}`, {
            method: 'PATCH',
            body: JSON.stringify(admin ? { ...base, resolution_note: v.resolution_note.trim() } : base),
          });
    },
    onSuccess: () => {
      onSaved();
      onClose();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Save failed'),
  });

  const missing =
    v.title.trim().length < 6 ||
    !v.area ||
    v.steps_to_reproduce.trim().length < 10 ||
    v.expected_behavior.trim().length < 5 ||
    v.actual_behavior.trim().length < 5;

  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface className={s.formSurface}>
        <DialogBody>
          <DialogTitle>{mode === 'create' ? 'New bug report' : 'Edit bug report'}</DialogTitle>
          <DialogContent>
            <div className={s.form}>
              {mode === 'edit' && (
                <MessageBar intent="info">
                  <MessageBarBody>
                    Edit is for correcting the report itself. To answer a question, confirm something or add information, close this and use{' '}
                    <strong>Reply</strong> on the card, so it is kept as a dated reply that everyone sees.
                  </MessageBarBody>
                </MessageBar>
              )}
              <Field
                label="Title"
                required
                hint="One specific line. e.g. “Deployment preview shows commands for unchanged users”, not “deployment bug”."
              >
                <Input value={v.title} maxLength={160} onChange={(_, d) => set('title', d.value)} />
              </Field>

              <div className={s.formRow}>
                <Field label="Area" required hint="Which part of the product this is in.">
                  <Dropdown
                    placeholder="Select…"
                    selectedOptions={v.area ? [v.area] : []}
                    value={v.area}
                    onOptionSelect={(_, d) => set('area', (d.optionValue ?? '') as FeatureArea)}
                  >
                    {FEATURE_AREAS.map((a) => (
                      <Option key={a} value={a}>
                        {a}
                      </Option>
                    ))}
                  </Dropdown>
                </Field>
                <Field label="Severity" hint="Your view of impact — an admin can adjust it.">
                  <Dropdown
                    selectedOptions={[v.severity]}
                    value={BUG_SEVERITY_LABELS[v.severity]}
                    onOptionSelect={(_, d) => set('severity', (d.optionValue as BugSeverity) ?? 'medium')}
                  >
                    {BUG_SEVERITIES.map((sv) => (
                      <Option key={sv} value={sv}>
                        {BUG_SEVERITY_LABELS[sv]}
                      </Option>
                    ))}
                  </Dropdown>
                </Field>
              </div>

              <Field
                label="Steps to reproduce"
                required
                hint="Numbered steps from a clean start, with real values where it matters."
              >
                <Textarea
                  value={v.steps_to_reproduce}
                  resize="vertical"
                  rows={4}
                  onChange={(_, d) => set('steps_to_reproduce', d.value)}
                />
              </Field>

              <div className={s.formRow}>
                <Field label="Expected behaviour" required hint="What should have happened.">
                  <Textarea
                    value={v.expected_behavior}
                    resize="vertical"
                    rows={3}
                    onChange={(_, d) => set('expected_behavior', d.value)}
                  />
                </Field>
                <Field label="Actual behaviour" required hint="What happened instead. Include error text if any.">
                  <Textarea
                    value={v.actual_behavior}
                    resize="vertical"
                    rows={3}
                    onChange={(_, d) => set('actual_behavior', d.value)}
                  />
                </Field>
              </div>

              <div className={s.formRow}>
                <Field label="Affected customer / tenant" hint="If specific to one customer. Optional.">
                  <Input
                    value={v.affected_customer}
                    maxLength={160}
                    onChange={(_, d) => set('affected_customer', d.value)}
                  />
                </Field>
                <Field label="Environment" hint="Browser/OS, URL, role signed in as, etc. Optional.">
                  <Input
                    value={v.environment}
                    maxLength={500}
                    onChange={(_, d) => set('environment', d.value)}
                  />
                </Field>
              </div>

              {mode === 'edit' && admin && (
                <Field
                  label="Resolution note"
                  hint="Root cause, fix summary, or why it won't be fixed. Shown on the card."
                >
                  <Textarea
                    value={v.resolution_note}
                    resize="vertical"
                    rows={2}
                    onChange={(_, d) => set('resolution_note', d.value)}
                  />
                </Field>
              )}

              {error && (
                <MessageBar intent="error">
                  <MessageBarBody>{error}</MessageBarBody>
                </MessageBar>
              )}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button appearance="primary" disabled={missing || save.isPending} onClick={() => save.mutate()}>
              {mode === 'create' ? 'Submit report' : 'Save changes'}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

/* ------------------------------ detail dialog --------------------------- */

function DetailRow({ label, value }: { label: string; value: ReactNode }) {
  const s = useStyles();
  if (value === null || value === undefined || value === '') return null;
  return (
    <div className={s.detailField}>
      <span className={s.detailLabel}>{label}</span>
      <p className={s.detailValue}>{value}</p>
    </div>
  );
}

const fileSize = (n: number) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** The files on a report: download any; attach when you reported it or administer the board; remove what you attached. */
function Attachments({ b, canAttach, canRemove }: { b: BugReport; canAttach: boolean; canRemove: (a: BugReportAttachment) => boolean }) {
  const s = useStyles();
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const key = ['bug-report-attachments', b.id];
  const list = useQuery({ queryKey: key, queryFn: () => api<BugReportAttachment[]>(`/bug-reports/${b.id}/attachments`) });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: key });
    qc.invalidateQueries({ queryKey: ['bug-reports'] });
  };
  const upload = useMutation({
    mutationFn: (f: File) => {
      if (f.size > BUG_ATTACHMENT_MAX_BYTES) throw new ApiError(400, 'That file is too large (10 MB at most).');
      return apiUpload(`/bug-reports/${b.id}/attachments`, f);
    },
    onSuccess: () => {
      setError(null);
      refresh();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not attach the file.'),
  });
  const remove = useMutation({
    mutationFn: (a: BugReportAttachment) => api(`/bug-reports/${b.id}/attachments/${a.id}`, { method: 'DELETE' }),
    onSuccess: refresh,
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not remove the file.'),
  });
  const items = list.data ?? [];
  if (!canAttach && items.length === 0) return null;
  return (
    <div className={s.detailField}>
      <span className={s.detailLabel}>Attachments</span>
      {list.isLoading && <Spinner size="tiny" />}
      {items.map((a) => (
        <div key={a.id} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <AttachRegular />
          <Link
            onClick={() => apiDownload(`/bug-reports/${b.id}/attachments/${a.id}`, a.filename).catch((e) => setError(e instanceof ApiError ? e.message : 'Could not download the file.'))}
          >
            {a.filename}
          </Link>
          <Text size={200} className={s.meta}>
            {fileSize(a.size)} · {a.uploaded_by_name ?? 'Unknown'} · {timeAgo(a.created_at)}
          </Text>
          {canRemove(a) && (
            <Button size="small" appearance="subtle" icon={<DeleteRegular />} aria-label={`Remove ${a.filename}`} disabled={remove.isPending} onClick={() => remove.mutate(a)} />
          )}
        </div>
      ))}
      {canAttach && (
        <div>
          <input
            id={`bug-attach-${b.id}`}
            type="file"
            hidden
            accept=".pdf,.png,.jpg,.jpeg,.gif,.webp,.txt,.csv,.docx,.xlsx,.pptx,.doc,.xls"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) upload.mutate(f);
            }}
          />
          <Button size="small" icon={<AttachRegular />} disabled={upload.isPending} onClick={() => document.getElementById(`bug-attach-${b.id}`)?.click()}>
            {upload.isPending ? 'Attaching…' : 'Attach a file'}
          </Button>
        </div>
      )}
      {error && (
        <MessageBar intent="error">
          <MessageBarBody>{error}</MessageBarBody>
        </MessageBar>
      )}
    </div>
  );
}

function DetailDialog({
  b,
  canEdit,
  canAttach,
  canRemoveAttachment,
  onEdit,
  onClose,
  meId,
  canManage,
  focusReply = false,
}: {
  b: BugReport;
  meId: string | undefined;
  /** Opened with the card's Reply button: start in the reply box. */
  focusReply?: boolean;
  /** an administrator of the board: may delete any reply */
  canManage: boolean;
  /** an administrator, or the reporter while the bug is New */
  canEdit: boolean;
  /** an administrator, or the reporter at any stage */
  canAttach: boolean;
  canRemoveAttachment: (a: BugReportAttachment) => boolean;
  onEdit: () => void;
  onClose: () => void;
}) {
  const s = useStyles();
  const qc = useQueryClient();
  const [copied, setCopied] = useState(false);
  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface className={s.detailSurface}>
        <DialogBody>
          <DialogTitle>{b.title}</DialogTitle>
          <DialogContent>
            <div className={s.detailBody}>
              <div className={s.tags}>
                <Badge appearance="tint" color={SEVERITY_COLOR[b.severity]} size="small">
                  {BUG_SEVERITY_LABELS[b.severity]}
                </Badge>
                <span
                  className={s.areaTag}
                  style={{ color: AREA_COLOR[b.area].fg, backgroundColor: AREA_COLOR[b.area].bg, borderColor: AREA_COLOR[b.area].border }}
                >
                  {b.area}
                </span>
                <span
                  className={s.areaTag}
                  style={{ color: BUG_STATUS_COLOR[b.status], backgroundColor: 'transparent', borderColor: BUG_STATUS_COLOR[b.status] }}
                >
                  {BUG_STATUS_LABELS[b.status]}
                </span>
              </div>
              <DetailRow
                label="Reported by"
                value={`${b.reported_by_name ?? 'Unknown'} · ${timeAgo(b.created_at)}`}
              />
              <DetailRow label="Affected customer / tenant" value={b.affected_customer} />
              <DetailRow label="Environment" value={b.environment} />
              <DetailRow label="Steps to reproduce" value={b.steps_to_reproduce} />
              <DetailRow label="Expected behaviour" value={b.expected_behavior} />
              <DetailRow label="Actual behaviour" value={b.actual_behavior} />
              <DetailRow label="Resolution note" value={b.resolution_note} />
              <Attachments b={b} canAttach={canAttach} canRemove={canRemoveAttachment} />
              <CardReplies path="/bug-reports" cardId={b.id} meId={meId} canManage={canManage} listKey={['bug-reports']} focusComposer={focusReply} />
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="subtle" icon={<ChatRegular />} onClick={() => focusReplyBox(b.id)}>
              Reply
            </Button>
            <Button
              appearance="subtle"
              icon={copied ? <CheckmarkRegular /> : <CopyRegular />}
              onClick={async () => {
                if (await copyPrompt(qc, b)) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }
              }}
            >
              {copied ? 'Copied' : 'Copy prompt'}
            </Button>
            {canEdit && (
              <Button
                appearance="secondary"
                icon={<EditRegular />}
                onClick={() => {
                  onClose();
                  onEdit();
                }}
              >
                Edit
              </Button>
            )}
            <Button appearance="primary" onClick={onClose}>
              Close
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

/* --------------------------------- card ---------------------------------- */

function BugCard({
  b,
  canManage,
  canOwn,
  onOpen,
  onReply,
  onEdit,
  onMove,
  onDelete,
  meId,
}: {
  meId: string | undefined;
  b: BugReport;
  /** Open the card's details with the cursor in the reply box. */
  onReply: () => void;
  canManage: boolean;
  /** The reporter's own report, still New: they may edit or withdraw it. */
  canOwn: boolean;
  onOpen: () => void;
  onEdit: () => void;
  onMove: (status: BugStatus) => void;
  onDelete: () => void;
}) {
  const ls = useLocalStyles();
  const s = useStyles();
  const qc = useQueryClient();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    const ok = await copyPrompt(qc, b);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <Card
      className={s.card}
      style={{ borderColor: BUG_STATUS_COLOR[b.status] }}
      draggable={canManage}
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', b.id);
        e.dataTransfer.effectAllowed = 'move';
      }}
    >
      <div
        className={s.cardOpen}
        role="button"
        tabIndex={0}
        onClick={onOpen}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpen();
          }
        }}
        title="View details"
      >
        <div className={s.cardTitle}>{b.title}</div>
        <div className={s.tags}>
          <Badge appearance="tint" color={SEVERITY_COLOR[b.severity]} size="small">
            {BUG_SEVERITY_LABELS[b.severity]}
          </Badge>
          <span
            className={s.areaTag}
            style={{ color: AREA_COLOR[b.area].fg, backgroundColor: AREA_COLOR[b.area].bg, borderColor: AREA_COLOR[b.area].border }}
          >
            {b.area}
          </span>
        </div>
        {b.resolution_note && <div className={s.noteClamp}>Note: {b.resolution_note}</div>}
      </div>
      <div className={s.cardFoot}>
        <Text className={s.meta}>
          {b.reported_by_name ?? 'Unknown'} · {timeAgo(b.created_at)}
          {b.attachment_count > 0 && (
            <span title={`${b.attachment_count} attached file${b.attachment_count === 1 ? '' : 's'}`}>
              {' · '}
              <AttachRegular style={{ verticalAlign: 'text-bottom' }} /> {b.attachment_count}
            </span>
          )}
          <ReplyCount cardId={b.id} count={b.reply_count} lastAt={b.last_reply_at} lastBy={b.last_reply_by} meId={meId} />
        </Text>
        <div className={ls.flexGap2}>
          <Button size="small" appearance="subtle" icon={<ChatRegular />} onClick={onReply} title="Reply to this report" aria-label="Reply to this report">
            Reply
          </Button>
          <Button
            size="small"
            appearance="subtle"
            icon={copied ? <CheckmarkRegular /> : <CopyRegular />}
            onClick={copy}
            title="Copy the prompt for Claude"
            aria-label="Copy the prompt for Claude"
          >
            {copied ? 'Copied' : 'Prompt'}
          </Button>
          {(canManage || canOwn) && (
            <Menu>
              <MenuTrigger disableButtonEnhancement>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<MoreHorizontalRegular />}
                  aria-label="More actions"
                />
              </MenuTrigger>
              <MenuPopover>
                <MenuList>
                  <MenuItem icon={<EditRegular />} onClick={onEdit}>
                    Edit…
                  </MenuItem>
                  {canManage && BUG_STATUSES.filter((st) => st !== b.status).map((st) => (
                    <MenuItem key={st} onClick={() => onMove(st)}>
                      Move to {BUG_STATUS_LABELS[st]}
                    </MenuItem>
                  ))}
                  <MenuItem icon={<DeleteRegular />} onClick={onDelete}>
                    Delete
                  </MenuItem>
                </MenuList>
              </MenuPopover>
            </Menu>
          )}
        </div>
      </div>
    </Card>
  );
}

/* --------------------------------- page ---------------------------------- */

export function BugReports() {
  const ls = useLocalStyles();
  const s = useStyles();
  const qc = useQueryClient();
  const { can, me } = useAuth();
  const canManage = can('bug:manage');
  /** An administrator edits any report; the person who reported a bug edits its description while it is still New. */
  const isOwnNew = (b: BugReport) => !!me?.id && b.reported_by === me.id && b.status === 'new';
  const canEdit = (b: BugReport) => canManage || isOwnNew(b);
  const canCreate = can('bug:create');

  const [dialog, setDialog] = useState<{ mode: 'create' } | { mode: 'edit'; b: BugReport } | null>(null);
  const [detail, setDetail] = useState<BugReport | null>(null);
  const [detailReply, setDetailReply] = useState(false);
  const [overCol, setOverCol] = useState<BugStatus | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<BugReport | null>(null);
  const [search, setSearch] = useState('');

  const list = useQuery({
    queryKey: ['bug-reports'],
    queryFn: () => api<BugReport[]>('/bug-reports'),
    placeholderData: keepPreviousData,
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ['bug-reports'] });

  const move = useMutation({
    mutationFn: ({ id, status }: { id: string; status: BugStatus }) =>
      api(`/bug-reports/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
    onSuccess: invalidate,
  });
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => api(`/bug-reports/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setConfirmDelete(null);
      setDeleteError(null);
      invalidate();
    },
    onError: (e) => setDeleteError(e instanceof ApiError ? e.message : 'Could not delete the report.'),
  });

  const byStatus = useMemo(() => {
    const term = search.trim().toLowerCase();
    const rows = term
      ? (list.data ?? []).filter(
          (b) => b.title.toLowerCase().includes(term) || (b.affected_customer ?? '').toLowerCase().includes(term),
        )
      : (list.data ?? []);
    const m = new Map<BugStatus, BugReport[]>();
    for (const st of BUG_STATUSES) m.set(st, []);
    for (const b of rows) m.get(b.status)?.push(b);
    return m;
  }, [list.data, search]);

  const actions: ReactNode = canCreate ? (
    <Button appearance="primary" icon={<AddRegular />} onClick={() => setDialog({ mode: 'create' })}>
      New bug report
    </Button>
  ) : undefined;

  return (
    <Page platform
      title="Bug reports"
      subtitle="Defects found in the platform itself. An admin moves a card through triage as it's confirmed, fixed and shipped."
      actions={actions}
    >
      <SearchBox
        size="small"
        placeholder="Search by title or affected customer…"
        value={search}
        onChange={(_, d) => setSearch(d.value)}
        className={ls.maxW320Mb8}
      />
      {list.isLoading ? (
        <Spinner size="tiny" />
      ) : list.isError ? (
        <MessageBar intent="error">
          <MessageBarBody>{(list.error as Error).message}</MessageBarBody>
        </MessageBar>
      ) : (
        <div className={s.board}>
          {BUG_STATUSES.map((st) => {
            const items = byStatus.get(st) ?? [];
            return (
              <div
                key={st}
                className={mergeClasses(s.column, overCol === st && s.columnOver)}
                onDragOver={(e) => {
                  if (!canManage) return;
                  e.preventDefault();
                  if (overCol !== st) setOverCol(st);
                }}
                onDragLeave={() => setOverCol((c) => (c === st ? null : c))}
                onDrop={(e) => {
                  e.preventDefault();
                  setOverCol(null);
                  const id = e.dataTransfer.getData('text/plain');
                  const cur = (list.data ?? []).find((b) => b.id === id);
                  if (id && cur && cur.status !== st) move.mutate({ id, status: st });
                }}
              >
                <div className={s.columnHead}>
                  <span className={s.columnTitle}>
                    <span className={s.columnDot} style={{ backgroundColor: BUG_STATUS_COLOR[st] }} />
                    {BUG_STATUS_LABELS[st]}
                  </span>
                  <Badge appearance="tint" color="informative" size="small">
                    {items.length}
                  </Badge>
                </div>
                <div className={s.columnBody}>
                  {items.length === 0 ? (
                    <div className={s.empty}>Nothing here.</div>
                  ) : (
                    items.map((b) => (
                      <BugCard
                        key={b.id}
                        meId={me?.id}
                        b={b}
                        canManage={canManage}
                        canOwn={isOwnNew(b)}
                        onOpen={() => {
                          setDetailReply(false);
                          setDetail(b);
                        }}
                        onReply={() => {
                          setDetailReply(true);
                          setDetail(b);
                        }}
                        onEdit={() => setDialog({ mode: 'edit', b })}
                        onMove={(status) => move.mutate({ id: b.id, status })}
                        onDelete={() => setConfirmDelete(b)}
                      />
                    ))
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {detail && (
        <DetailDialog
          b={(list.data ?? []).find((x) => x.id === detail.id) ?? detail}
          canEdit={canEdit((list.data ?? []).find((x) => x.id === detail.id) ?? detail)}
          canAttach={canManage || (!!me?.id && detail.reported_by === me.id)}
          canRemoveAttachment={(a) => canManage || (!!me?.id && a.uploaded_by === me.id)}
          onEdit={() => setDialog({ mode: 'edit', b: detail })}
          onClose={() => setDetail(null)}
          meId={me?.id}
          canManage={canManage}
          focusReply={detailReply}
        />
      )}

      {dialog?.mode === 'create' && (
        <BugForm mode="create" onClose={() => setDialog(null)} onSaved={invalidate} />
      )}
      {dialog?.mode === 'edit' && (
        <BugForm mode="edit" admin={canManage} initial={dialog.b} onClose={() => setDialog(null)} onSaved={invalidate} />
      )}

      {confirmDelete && (
        <Dialog open onOpenChange={(_, d) => !d.open && (setConfirmDelete(null), setDeleteError(null))}>
          <DialogSurface>
            <DialogBody>
              <DialogTitle>Delete this bug report?</DialogTitle>
              <DialogContent>
                “{confirmDelete.title}” will be permanently removed. This cannot be undone.
                {deleteError && (
                  <MessageBar intent="error">
                    <MessageBarBody>{deleteError}</MessageBarBody>
                  </MessageBar>
                )}
              </DialogContent>
              <DialogActions>
                <DialogTrigger disableButtonEnhancement>
                  <Button appearance="secondary">Cancel</Button>
                </DialogTrigger>
                <Button
                  appearance="primary"
                  className={ls.dangerFill}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(confirmDelete.id)}
                >
                  Delete
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
    </Page>
  );
}
