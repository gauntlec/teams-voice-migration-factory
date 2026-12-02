import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Button,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Dropdown,
  Field,
  Input,
  Option,
  Text,
  tokens,
  makeStyles,
  shorthands,
} from '@fluentui/react-components';
import { Dialog } from './AppDialog';
import { api, ApiError } from '../api';
import { fetchAvailableNumbers } from '../lib/fetchAllPages';
import { DangerText } from './ui';

const useLocalStyles = makeStyles({
  gridGap12: { display: "grid", ...shorthands.gap('12px') },
});


/**
 * "Set up a new resource account" - a small nested dialog used by the AA/CQ
 * wizards' Review step ("which phone number/identity will answer this?") so
 * a brand-new planned resource account, with a real inventory phone number
 * attached, can be created without leaving the wizard or making a separate
 * trip to the Resource accounts tab. `kind` is fixed by the caller (never
 * user-editable here) - an Auto Attendant wizard always creates an
 * 'auto_attendant' resource account, a Call Queue wizard a 'call_queue' one,
 * matching the Resource accounts tab's own `kind` field.
 *
 * Creates a real discovery_resource_accounts row, then - if a number was
 * picked - attaches it via the same POST .../resource-accounts/:id/numbers
 * route the Resource accounts tab's own "Numbers" button uses (a resource
 * account can hold several numbers, so that's a separate call, not a field
 * on the create body). Invalidates the same query keys SiteWorkspace.tsx
 * uses for the Resource accounts tab (`ras`), the wizard's own lightweight
 * choices list (`site-ras-lite`), and the available-numbers pool
 * (`site-avail-numbers`), so every list reflects the new row immediately
 * without needing an explicit refresh callback threaded through.
 */
export function ResourceAccountCreateDialog({
  open,
  onOpenChange,
  base,
  tenantId,
  siteId,
  kind,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  tenantId: string;
  siteId: string;
  kind: 'auto_attendant' | 'call_queue';
  onCreated: (row?: { id: string; name: string }) => void;
}) {
  const ls = useLocalStyles();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [error, setError] = useState<string | null>(null);
  /** Set as soon as the account exists, so a failure attaching the number can be retried without creating it twice. */
  const [created, setCreated] = useState<{ id: string; name: string } | null>(null);

  const avail = useQuery({
    queryKey: ['site-avail-numbers', tenantId, siteId],
    enabled: open && !!tenantId && !!siteId,
    // every page of them (same query key and shape as Site Data's own pickers), not only the first 200
    queryFn: () => fetchAvailableNumbers(base, siteId),
  });
  const numberChoices = avail.data?.items ?? [];

  const reset = () => {
    setName('');
    setPhoneNumberId('');
    setError(null);
    setCreated(null);
  };

  /** Brings every list that shows resource accounts or free numbers up to date, and waits for the wizard's own list, so the new account can be picked straight away. */
  const refreshLists = async () => {
    qc.invalidateQueries({ queryKey: ['ras', tenantId, siteId] });
    qc.invalidateQueries({ queryKey: ['site-avail-numbers', tenantId, siteId] });
    await qc.refetchQueries({ queryKey: ['site-ras-lite', tenantId, siteId] });
  };

  /** The fields the API names (`site_id`, `phone_number_id`, ...) in the words this form uses. */
  const describe = (e: unknown): string => {
    if (!(e instanceof ApiError)) return 'Save failed';
    const issues = (e.body as { issues?: { path?: string; message?: string }[] } | undefined)?.issues;
    if (!Array.isArray(issues) || !issues.length) return e.message;
    const label: Record<string, string> = { name: 'Name of service', site_id: 'Site', kind: 'Type', phone_number_id: 'Phone number' };
    return `Could not save: ${issues.map((i) => `${label[i.path ?? ''] ?? i.path ?? 'Request'} - ${i.message ?? 'not valid'}`).join('; ')}`;
  };

  const save = useMutation({
    mutationFn: async () => {
      let ra = created;
      if (!ra) {
        ra = await api<{ id: string; name: string }>(`${base}/resource-accounts`, {
          method: 'POST',
          body: JSON.stringify({ site_id: siteId, name: name.trim(), kind }),
        });
        setCreated(ra);
        await refreshLists();
      }
      if (phoneNumberId) {
        try {
          await api(`${base}/resource-accounts/${ra.id}/numbers`, {
            method: 'POST',
            body: JSON.stringify({ phone_number_id: phoneNumberId }),
          });
        } catch (e) {
          // The account exists and can be picked; only the number is missing.
          await refreshLists();
          throw new Error(`"${ra.name}" was created, but its phone number could not be attached: ${describe(e)}. Choose another number and press Create again, or close this and add a number later.`);
        }
      }
      return ra;
    },
    onSuccess: async (ra) => {
      await refreshLists();
      reset();
      onOpenChange(false);
      onCreated(ra);
    },
    onError: (e) => setError(e instanceof ApiError ? describe(e) : e instanceof Error ? e.message : 'Save failed'),
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(_, d) => {
        onOpenChange(d.open);
        if (!d.open) {
          // Closing after the account was made but its number was not: the account is still there, so offer it.
          if (created) onCreated(created);
          reset();
        }
      }}
    >
      <DialogSurface>
        <DialogBody>
          <DialogTitle>New resource account</DialogTitle>
          <DialogContent className={ls.gridGap12}>
            <Field label="Name of service" required>
              <Input value={name} placeholder="Sales Line" disabled={!!created} onChange={(_, d) => setName(d.value)} />
            </Field>
            <Field label="Phone number (optional - can be set later)">
              <Dropdown
                value={numberChoices.find((n) => n.id === phoneNumberId)?.e164 ?? '— none yet —'}
                selectedOptions={phoneNumberId ? [phoneNumberId] : []}
                onOptionSelect={(_, d) => setPhoneNumberId(d.optionValue ?? '')}
              >
                <Option value="">— none yet —</Option>
                {numberChoices.map((n) => (
                  <Option key={n.id} value={n.id}>
                    {n.e164}
                  </Option>
                ))}
              </Dropdown>
            </Field>
            {error && (
              <DangerText block>
                {error}
              </DangerText>
            )}
          </DialogContent>
          <DialogActions>
            <DialogTrigger disableButtonEnhancement>
              <Button appearance="secondary" disabled={save.isPending}>
                Cancel
              </Button>
            </DialogTrigger>
            <Button appearance="primary" disabled={save.isPending || !name.trim()} onClick={() => save.mutate()}>
              {save.isPending ? 'Saving…' : created ? 'Add number' : 'Create'}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
