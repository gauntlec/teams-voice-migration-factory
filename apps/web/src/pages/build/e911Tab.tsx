import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { Badge, Button, Card, Field, Input, Radio, RadioGroup, Text, makeStyles, shorthands, tokens } from '@fluentui/react-components';
import {
  E911_ADDRESS_FIELD_LABEL,
  E911_ADDRESS_FIELDS,
  E911_MATCH_LABEL,
  type E911AddressFields,
  type E911BuildAddress,
  type E911BuildAddressPatch,
  type E911BuildView,
} from '@tvmf/shared';
import { api } from '../../api';
import { LoadError, useRecordStyles } from '../../components/records';
import { useNotify } from '../../hooks/useNotify';

const useStyles = makeStyles({
  head: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', ...shorthands.gap('8px') },
  grow: { flexGrow: 1 },
  text: {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    ...shorthands.padding('6px', '10px'),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    backgroundColor: tokens.colorNeutralBackground3,
    marginTop: '6px',
  },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', ...shorthands.gap('8px', '12px'), marginTop: '10px' },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', ...shorthands.gap('8px'), marginTop: '10px' },
  items: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', ...shorthands.gap('6px', '16px'), marginTop: '8px' },
  item: { display: 'flex', justifyContent: 'space-between', ...shorthands.gap('8px'), fontVariantNumeric: 'tabular-nums' },
  places: { marginTop: '10px', display: 'grid', ...shorthands.gap('4px') },
  place: { display: 'flex', alignItems: 'center', ...shorthands.gap('8px') },
  warn: { color: tokens.colorPaletteMarigoldForeground2 },
  danger: { color: tokens.colorPaletteRedForeground1 },
});

const STATE_COLOR: Record<E911BuildAddress['match']['state'], 'success' | 'warning' | 'informative' | 'subtle'> = {
  in_teams: 'success',
  choose: 'warning',
  will_be_created: 'informative',
  not_split: 'subtle',
  created: 'warning',
};

/**
 * Design & Build > Emergency locations (docs/E911-LOCATIONS.md, C1b): each of the site's addresses split into the fields Teams
 * needs, how it stands against Teams (from the last Discovery sync), its places, and a summary of what Site Data collected.
 * Problems with the collected values are on the Validation issues tab. Nothing here changes Teams.
 */
export function E911BuildTab({
  base,
  siteId,
  query,
  canWrite,
  onOpenIssues,
  onChanged,
}: {
  base: string;
  siteId: string;
  query: UseQueryResult<E911BuildView>;
  canWrite: boolean;
  onOpenIssues: () => void;
  onChanged: () => void;
}) {
  const r = useRecordStyles();
  const s = useStyles();
  const v = query.data;
  if (query.error) return <LoadError message={(query.error as Error).message} />;
  if (!v) return null;
  if (!v.on)
    return (
      <Card className={r.card}>
        <Text>E911 is off for this site ({v.label}). It is switched on under Tenancy &gt; Sites.</Text>
      </Card>
    );
  const problems = v.items.reduce((n, i) => n + i.problems, 0);
  return (
    <>
      <Card className={r.card}>
        <div>
          <div className={s.head}>
            <Text weight="semibold">What Site Data collected</Text>
            <Badge appearance="tint">{v.label}</Badge>
            <span className={s.grow} />
            <Link to="/admin/sites">Change what's asked under Tenancy &gt; Sites</Link>
          </div>
          <div className={s.items}>
            {v.items.map((i) => (
              <div key={i.item} className={s.item}>
                <Text size={200}>
                  {i.label} <span className={r.muted}>({i.asked.toLowerCase()})</span>
                </Text>
                <Text size={200} className={i.problems ? s.warn : undefined}>
                  {i.count}
                  {i.problems ? `, ${i.problems} with a problem` : ''}
                </Text>
              </div>
            ))}
          </div>
          {v.missing.length > 0 && (
            <Text size={200} block className={s.warn} style={{ marginTop: 8 }}>
              Site Data still needs: {v.missing.join(', ')}.
            </Text>
          )}
          {problems > 0 && (
            <div className={s.row}>
              <Text size={200}>Values that won't deploy as typed are listed on Validation issues. Site Data keeps what the customer typed.</Text>
              <Button size="small" onClick={onOpenIssues}>
                Open Validation issues
              </Button>
            </div>
          )}
        </div>
      </Card>

      {v.addresses.length === 0 && (
        <Card className={r.card}>
          <Text>The site has no address yet. It's added under Tenancy &gt; Sites.</Text>
        </Card>
      )}
      {v.addresses.map((a) => (
        <AddressCard key={a.ref} base={base} siteId={siteId} a={a} canWrite={canWrite} onChanged={onChanged} />
      ))}
    </>
  );
}

function AddressCard({ base, siteId, a, canWrite, onChanged }: { base: string; siteId: string; a: E911BuildAddress; canWrite: boolean; onChanged: () => void }) {
  const r = useRecordStyles();
  const s = useStyles();
  const qc = useQueryClient();
  const notify = useNotify();
  const [draft, setDraft] = useState<E911AddressFields>(a.fields);
  useEffect(() => setDraft(a.fields), [a.fields]);
  const dirty = E911_ADDRESS_FIELDS.some((f) => draft[f] !== a.fields[f]);
  const url = `${base}/sites/${siteId}/e911/addresses/${a.ref}`;
  const done = (view: E911BuildView) => {
    qc.setQueryData(['build-e911', base, siteId], view);
    onChanged();
  };
  const split = useMutation({
    mutationFn: () => api<E911BuildView>(`${url}/split`, { method: 'POST' }),
    onSuccess: (view) => {
      done(view);
      notify('Address split', { body: 'Check the fields before anything goes into Teams.' });
    },
    onError: (e) => notify('Could not split the address', { intent: 'error', body: (e as Error).message }),
  });
  const save = useMutation({
    mutationFn: (patch: E911BuildAddressPatch) => api<E911BuildView>(url, { method: 'PATCH', body: JSON.stringify(patch) }),
    onSuccess: (view) => {
      done(view);
      notify('Address saved');
    },
    onError: (e) => notify('Could not save the address', { intent: 'error', body: (e as Error).message }),
  });
  const busy = split.isPending || save.isPending;
  const m = a.match;
  const changedFields = () => Object.fromEntries(E911_ADDRESS_FIELDS.filter((f) => draft[f] !== a.fields[f]).map((f) => [f, draft[f]]));

  return (
    <Card className={r.card}>
      <div>
        <div className={s.head}>
          <Text weight="semibold">{a.label}</Text>
          <Badge appearance="tint" color={STATE_COLOR[m.state]}>
            {E911_MATCH_LABEL[m.state]}
            {m.live ? ` · ${m.live.validationStatus}` : ''}
          </Badge>
          <span className={s.grow} />
          {canWrite && (
            <Button size="small" disabled={busy} onClick={() => split.mutate()}>
              {a.split ? 'Split again' : 'Split this address'}
            </Button>
          )}
        </div>
        <Text size={200} className={r.muted} block style={{ marginTop: 6 }}>
          As Site Data has it:
        </Text>
        <Text className={s.text} block>
          {a.siteDataText}
        </Text>
        {a.changedInSiteData && (
          <Text size={200} block className={s.warn} style={{ marginTop: 6 }}>
            This changed in Site Data after it was split. Split it again, or check the fields below still match.
          </Text>
        )}
        {!a.split && (
          <Text size={200} block className={r.muted} style={{ marginTop: 6 }}>
            Not split yet. Below is what splitting would give; nothing is kept until you split or save it.
          </Text>
        )}

        <div className={s.grid}>
          {E911_ADDRESS_FIELDS.map((f) => (
            <Field key={f} label={E911_ADDRESS_FIELD_LABEL[f]} size="small">
              <Input size="small" value={draft[f]} readOnly={!canWrite} onChange={(_, d) => setDraft((x) => ({ ...x, [f]: d.value }))} />
            </Field>
          ))}
        </div>
        <div className={s.row}>
          <Text size={200} className={r.muted}>
            Map pin: {a.latitude != null && a.longitude != null ? `${a.latitude}, ${a.longitude}` : 'none (set on the site under Tenancy > Sites)'}
          </Text>
          <span className={s.grow} />
          {canWrite && dirty && (
            <>
              <Button size="small" disabled={busy} onClick={() => setDraft(a.fields)}>
                Undo changes
              </Button>
              <Button size="small" appearance="primary" disabled={busy} onClick={() => save.mutate(changedFields())}>
                Save
              </Button>
            </>
          )}
        </div>
        {a.missing.length > 0 && (
          <Text size={200} block className={m.state === 'will_be_created' ? s.danger : s.warn} style={{ marginTop: 6 }}>
            Teams would still need: {a.missing.join(', ')}.
          </Text>
        )}

        <MatchPart a={a} canWrite={canWrite} busy={busy} onLink={(live_link) => save.mutate({ live_link })} />

        <div className={s.places}>
          <Text size={200} weight="semibold">
            Places
          </Text>
          {a.places.length === 0 ? (
            <Text size={200} className={r.muted}>
              None: emergency services are sent to the whole building (the address's default location in Teams).
            </Text>
          ) : (
            a.places.map((p) => (
              <div key={p.id} className={s.place}>
                <Text size={200}>{p.name}</Text>
                <Badge size="small" appearance="tint" color={p.state === 'in_teams' ? 'success' : 'informative'}>
                  {p.state === 'in_teams' ? 'In Teams' : 'Will be created'}
                </Badge>
              </div>
            ))
          )}
        </div>
      </div>
    </Card>
  );
}

/** How the address stands against Teams, and the choice to make when it isn't clear. */
function MatchPart({ a, canWrite, busy, onLink }: { a: E911BuildAddress; canWrite: boolean; busy: boolean; onLink: (link: string) => void }) {
  const r = useRecordStyles();
  const s = useStyles();
  const m = a.match;
  if (m.state === 'not_split') return null;
  if (m.state === 'created')
    return (
      <div className={s.row}>
        <Text size={200} className={s.warn}>
          A deployment created it in Teams. Validate it in Teams admin center (Locations &gt; Emergency addresses); numbers and network items are given it
          once the next Discovery sync reads it as validated.
        </Text>
      </div>
    );
  if (m.state === 'choose')
    return (
      <div className={s.row}>
        <Field label={`${m.candidates.length} civic addresses in Teams match. Which one is it?`} size="small">
          <RadioGroup value="" disabled={!canWrite || busy} onChange={(_, d) => onLink(d.value)}>
            {m.candidates.map((c) => (
              <Radio key={c.id} value={c.id} label={`${c.line} (${c.validationStatus})`} />
            ))}
            <Radio value="new" label="None of these: the deployment creates a new one" />
          </RadioGroup>
        </Field>
      </div>
    );
  if (m.state === 'in_teams' && m.live)
    return (
      <div className={s.row}>
        <Text size={200}>
          In Teams as {m.live.line} ({m.live.validationStatus}).
          {m.live.validationStatus.toLowerCase() !== 'validated' && (
            <span className={s.warn}> Numbers and network items can't use it until it's validated in Teams admin center.</span>
          )}
          {m.live.differences.length > 0 && (
            <span className={s.warn}> Differs in: {m.live.differences.map((f) => E911_ADDRESS_FIELD_LABEL[f].toLowerCase()).join(', ')}. Voxshift doesn't change it.</span>
          )}
        </Text>
        {canWrite && a.liveLink !== 'auto' && (
          <Button size="small" disabled={busy} onClick={() => onLink('auto')}>
            Let Voxshift match it
          </Button>
        )}
      </div>
    );
  return (
    <div className={s.row}>
      <Text size={200} className={r.muted}>
        Not in Teams (as of the last Discovery sync). A deployment will create it.
      </Text>
      {canWrite && a.liveLink === 'new' && (
        <Button size="small" disabled={busy} onClick={() => onLink('auto')}>
          Use a match in Teams instead
        </Button>
      )}
    </div>
  );
}
