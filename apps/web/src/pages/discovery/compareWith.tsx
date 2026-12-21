import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Combobox, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Option, Text, makeStyles, tokens } from '@fluentui/react-components';
import type { ComparePerson } from '@tvmf/shared';
import { api } from '../../api';
import { Dialog } from '../../components/AppDialog';
import { useDebounced } from '../../hooks/useDebounced';
import { CompareUsersDialog } from './compareUsers';
import { personLabel } from './compareText';

const useStyles = makeStyles({
  surface: { width: '94vw', maxWidth: '560px' },
  body: { display: 'grid', rowGap: '10px' },
  muted: { color: tokens.colorNeutralForeground3 },
});

/**
 * Pick a person in the customer's tenant to compare with (GET tenant-discovery/compare/people). Only switched-on accounts are offered, as in
 * every other person picker; `exclude` leaves out the one already on the other side.
 */
export function ComparePersonPicker({
  tenantId,
  exclude,
  value,
  onChange,
  label = 'Compare with',
}: {
  tenantId: string;
  exclude?: string | null;
  value: ComparePerson | null;
  onChange: (p: ComparePerson | null) => void;
  label?: string;
}) {
  const [text, setText] = useState(value ? personLabel(value) : '');
  const term = useDebounced(text);
  const search = value && text === personLabel(value) ? '' : term;
  const q = useQuery({
    queryKey: ['compare-people', tenantId, search, exclude ?? null],
    queryFn: () =>
      api<ComparePerson[]>(`/t/${tenantId}/tenant-discovery/compare/people?q=${encodeURIComponent(search)}${exclude ? `&exclude=${exclude}` : ''}`),
  });
  const options = q.data ?? [];
  return (
    <Field label={label} hint="People in this customer's tenant, from the last Discovery sync. Switched-off accounts are not offered.">
      <Combobox
        value={text}
        placeholder="Type a name or sign-in address"
        onChange={(e) => {
          setText(e.target.value);
          if (value) onChange(null);
        }}
        onOptionSelect={(_, d) => {
          const hit = options.find((o) => o.id === d.optionValue) ?? null;
          onChange(hit);
          setText(hit ? personLabel(hit) : '');
        }}
      >
        {options.map((p) => (
          <Option key={p.id ?? p.upn} value={p.id ?? p.upn} text={personLabel(p)}>
            {personLabel(p)}
          </Option>
        ))}
        {q.isSuccess && options.length === 0 && (
          <Option key="none" value="" text="" disabled>
            Nobody matches
          </Option>
        )}
      </Combobox>
    </Field>
  );
}

/**
 * "Compare with...": one person is known (an affected person on an incident, say); pick the other, then see both side by side in the same
 * dialog Discovery > Users uses (CompareUsersDialog).
 */
export function CompareWithDialog({ tenantId, person, onClose }: { tenantId: string; person: ComparePerson & { id: string }; onClose: () => void }) {
  const s = useStyles();
  const [other, setOther] = useState<ComparePerson | null>(null);
  const [comparing, setComparing] = useState(false);
  if (comparing && other?.id) return <CompareUsersDialog base={`/t/${tenantId}/tenant-discovery`} a={person.id} b={other.id} onClose={onClose} />;
  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface className={s.surface}>
        <DialogBody>
          <DialogTitle>Compare voice setup</DialogTitle>
          <DialogContent>
            <div className={s.body}>
              <Text>
                <strong>{personLabel(person)}</strong>
                {person.accountEnabled === false ? ' - this account is switched off in Teams' : ''}
              </Text>
              <Text size={200} className={s.muted}>
                Pick someone whose calling works as it should (a colleague in the same team, say) to see what is different.
              </Text>
              <ComparePersonPicker tenantId={tenantId} exclude={person.id} value={other} onChange={setOther} />
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" disabled={!other?.id} onClick={() => setComparing(true)}>
              Compare
            </Button>
            <Button onClick={onClose}>Cancel</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
