import { useEffect, useId, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Badge,
  Button,
  Card,
  Checkbox,
  Field,
  Input,
  Radio,
  RadioGroup,
  Text,
  Textarea,
  makeStyles,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import { AddRegular, DismissRegular } from '@fluentui/react-icons';
import {
  E911_MAX_NOTIFY_ENTRIES,
  E911_NOTIFICATION_MODES,
  E911_NOTIFICATION_MODE_HINT,
  E911_NOTIFICATION_MODE_LABEL,
  type E911Notification,
  type E911NotificationMode,
  type SiteE911,
} from '@tvmf/shared';
import { api, ApiError } from '../../api';
import { useNotify } from '../../hooks/useNotify';
import { useRecordStyles } from '../../components/records';

const useStyles = makeStyles({
  sections: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', ...shorthands.gap('20px') },
  section: { display: 'grid', alignContent: 'start', ...shorthands.gap('8px'), minWidth: 0 },
  address: {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    ...shorthands.padding('8px', '10px'),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    backgroundColor: tokens.colorNeutralBackground3,
  },
  chips: { display: 'flex', flexWrap: 'wrap', ...shorthands.gap('6px') },
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    maxWidth: '100%',
    ...shorthands.gap('2px'),
    ...shorthands.padding('2px', '2px', '2px', '8px'),
    ...shorthands.borderRadius(tokens.borderRadiusCircular),
    backgroundColor: tokens.colorNeutralBackground3,
  },
  chipText: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  addRow: { display: 'flex', ...shorthands.gap('6px'), alignItems: 'end' },
  grow: { flexGrow: 1, minWidth: 0 },
  actions: { display: 'flex', ...shorthands.gap('8px'), alignItems: 'center' },
});

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

const EMPTY: E911Notification = { mode: 'notification_only', notify: [], dialOutNumber: '', note: '' };

/**
 * Site Data's E911 card (docs/E911-LOCATIONS.md, C0): the site contact confirms the civic address, and says who is told of an
 * emergency call. Raw requirements only: Design & Build turns them into the emergency calling policy. Nothing changes in Teams.
 */
export function SiteE911Card({
  base,
  siteId,
  e911,
  canWrite,
  onChanged,
}: {
  base: string;
  siteId: string;
  e911: SiteE911;
  canWrite: boolean;
  onChanged: () => void;
}) {
  const r = useRecordStyles();
  const s = useStyles();
  const notify = useNotify();
  const listId = useId();

  const [draft, setDraft] = useState<E911Notification>(e911.notification ?? EMPTY);
  const [entry, setEntry] = useState('');
  const saved = JSON.stringify(e911.notification ?? EMPTY);
  useEffect(() => setDraft(e911.notification ?? EMPTY), [saved]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = JSON.stringify(draft) !== saved || !e911.notification;

  // The site's users, offered while typing who to notify (anyone else can be typed in full).
  const users = useQuery({
    queryKey: ['e911-site-users', base, siteId],
    enabled: e911.on && canWrite,
    queryFn: () => api<{ items: { upn: string | null; display_name: string | null }[] }>(`${base}/users?siteId=${siteId}&limit=200`),
  });

  const confirm = useMutation({
    mutationFn: (confirmed: boolean) =>
      api<SiteE911>(`${base}/sites/${siteId}/e911/confirmation`, { method: 'PUT', body: JSON.stringify({ confirmed }) }),
    onSuccess: (_d, confirmed) => {
      notify(confirmed ? 'Address confirmed' : 'Confirmation taken back');
      onChanged();
    },
    onError: (e) => notify('Could not save the confirmation', { intent: 'error', body: e instanceof ApiError ? e.message : undefined }),
  });

  const save = useMutation({
    mutationFn: (v: E911Notification) => api<SiteE911>(`${base}/sites/${siteId}/e911/notification`, { method: 'PUT', body: JSON.stringify(v) }),
    onSuccess: () => {
      notify('Emergency call notifications saved');
      onChanged();
    },
    onError: (e) => notify('Could not save the notifications', { intent: 'error', body: e instanceof ApiError ? e.message : undefined }),
  });

  if (!e911.on) {
    return (
      <Card className={r.card}>
        <div>
          <Text weight="semibold">E911</Text>{' '}
          <Badge appearance="tint" color="informative">
            {e911.label}
          </Badge>
          <Text size={200} className={r.muted} block>
            E911 is off for this site, so there's nothing to confirm here. It's switched on under Tenancy &gt; Sites. The subnets below are
            still used for media routing.
          </Text>
        </div>
      </Card>
    );
  }

  const addEntry = () => {
    const v = entry.trim();
    if (!v) return;
    if (draft.notify.some((x) => x.toLowerCase() === v.toLowerCase())) {
      setEntry('');
      return;
    }
    setDraft({ ...draft, notify: [...draft.notify, v] });
    setEntry('');
  };
  const notifying = draft.mode !== 'none';
  const full = draft.notify.length >= E911_MAX_NOTIFY_ENTRIES;

  return (
    <Card className={r.card}>
      <div className={r.cardHead}>
        <div>
          <Text weight="semibold">E911</Text>{' '}
          <Badge appearance="tint" color="brand">
            {e911.label}
          </Badge>
          <Text size={200} className={r.muted} block>
            What emergency services are told, and who at the site hears about an emergency call. Your engineer turns this into the Teams
            settings.
          </Text>
        </div>
      </div>

      <div className={s.sections}>
        <section className={s.section} aria-labelledby={`${listId}-addr`}>
          <Text id={`${listId}-addr`} weight="semibold" size={300}>
            Civic address
          </Text>
          {e911.addressText ? (
            <Text className={s.address}>{e911.addressText}</Text>
          ) : (
            <Text size={200} className={r.muted}>
              The site has no address yet. It's added under Tenancy &gt; Sites.
            </Text>
          )}
          <Checkbox
            checked={!!e911.confirmation}
            disabled={!canWrite || !e911.addressText || confirm.isPending}
            onChange={(_e, d) => confirm.mutate(!!d.checked)}
            label="I confirm this is the site's civic address, where emergency services should go"
          />
          {e911.confirmation ? (
            <Text size={200} className={r.muted}>
              Confirmed by {e911.confirmation.byName ?? 'someone'} on {when(e911.confirmation.at)}.
            </Text>
          ) : (
            e911.addressText && (
              <Text size={200} style={{ color: tokens.colorPaletteMarigoldForeground2 }}>
                Not confirmed yet. If the address changes, it needs confirming again.
              </Text>
            )
          )}
        </section>

        <section className={s.section} aria-labelledby={`${listId}-notify`}>
          <Text id={`${listId}-notify`} weight="semibold" size={300}>
            Who is told of an emergency call
          </Text>
          <RadioGroup
            value={draft.mode}
            disabled={!canWrite}
            onChange={(_e, d) => setDraft({ ...draft, mode: d.value as E911NotificationMode })}
            aria-labelledby={`${listId}-notify`}
          >
            {E911_NOTIFICATION_MODES.map((m) => (
              <Radio
                key={m}
                value={m}
                label={
                  <>
                    {E911_NOTIFICATION_MODE_LABEL[m]}
                    <Text size={200} className={r.muted} block>
                      {E911_NOTIFICATION_MODE_HINT[m]}
                    </Text>
                  </>
                }
              />
            ))}
          </RadioGroup>

          {notifying && (
            <>
              <Field
                label={`People or groups to notify (${draft.notify.length} of ${E911_MAX_NOTIFY_ENTRIES})`}
                hint="Email address or UPN of a person or a group. Teams notifies at most 50 people in all, counting group members."
              >
                <div className={s.addRow}>
                  <Input
                    className={s.grow}
                    value={entry}
                    disabled={!canWrite || full}
                    list={`${listId}-users`}
                    placeholder={full ? 'The list is full' : 'security@example.com'}
                    onChange={(_e, d) => setEntry(d.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addEntry();
                      }
                    }}
                  />
                  <Button icon={<AddRegular />} disabled={!canWrite || full || !entry.trim()} onClick={addEntry}>
                    Add
                  </Button>
                </div>
              </Field>
              <datalist id={`${listId}-users`}>
                {(users.data?.items ?? [])
                  .filter((u) => u.upn)
                  .map((u) => (
                    <option key={u.upn!} value={u.upn!}>
                      {u.display_name ?? ''}
                    </option>
                  ))}
              </datalist>
              {draft.notify.length > 0 && (
                <div className={s.chips}>
                  {draft.notify.map((n) => (
                    <span key={n} className={s.chip}>
                      <Text size={200} className={s.chipText} title={n}>
                        {n}
                      </Text>
                      <Button
                        size="small"
                        appearance="transparent"
                        icon={<DismissRegular />}
                        aria-label={`Remove ${n}`}
                        disabled={!canWrite}
                        onClick={() => setDraft({ ...draft, notify: draft.notify.filter((x) => x !== n) })}
                      />
                    </span>
                  ))}
                </div>
              )}
              <Field label="Also dial this number (optional)" hint="Joins the call to listen. It can't speak.">
                <Input
                  value={draft.dialOutNumber ?? ''}
                  disabled={!canWrite}
                  inputMode="tel"
                  placeholder="+15550100"
                  onChange={(_e, d) => setDraft({ ...draft, dialOutNumber: d.value })}
                />
              </Field>
            </>
          )}
          <Field label="Anything else your engineer should know (optional)">
            <Textarea
              value={draft.note ?? ''}
              disabled={!canWrite}
              resize="vertical"
              onChange={(_e, d) => setDraft({ ...draft, note: d.value })}
            />
          </Field>
          {canWrite && (
            <div className={s.actions}>
              <Button appearance="primary" disabled={!dirty || save.isPending} onClick={() => save.mutate(draft)}>
                {save.isPending ? 'Saving…' : 'Save notifications'}
              </Button>
              {!e911.notification && (
                <Text size={200} className={r.muted}>
                  Not saved yet.
                </Text>
              )}
            </div>
          )}
        </section>
      </div>
    </Card>
  );
}
