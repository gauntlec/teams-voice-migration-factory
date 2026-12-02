import { useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { Button, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Dropdown, Field, Option, Spinner, Text, makeStyles, shorthands } from '@fluentui/react-components';
import { Dialog } from '../../components/AppDialog';
import { api, ApiError } from '../../api';
import { LoadError } from '../../components/records';

const useLocalStyles = makeStyles({
  gridGap16: { display: "grid", ...shorthands.gap('16px') },
  gridGap12: { display: "grid", ...shorthands.gap('12px') },
});


export function EmbeddedShell({ children }: { title: string; subtitle?: string; actions?: ReactNode; children: ReactNode }) {
  const ls = useLocalStyles();
  return <div className={ls.gridGap16}>{children}</div>;
}

/**
 * "Link discovered resource account" - pulls one specific live resource
 * account straight into this site, without the engineer having to visit
 * Site Data first. Candidates come from the same tenant-wide preview Site
 * Data's own Resource accounts import uses
 * (TenantDiscoveryService.importResourceAccountsPreview), asked with this
 * site's id: besides the accounts not in Site Data at all, it offers ones
 * already in Site Data on this site that have no Design & Build row here
 * (one deleted in Design & Build keeps its Site Data row, and can be linked
 * again). Ones whose auto-suggested site matches this workspace sort first,
 * since the live object may not carry this site's own naming convention at all.
 */
export function LinkDiscoveredResourceAccountDialog({
  tid,
  siteId,
  onClose,
  onDone,
}: {
  tid: string;
  siteId: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const ls = useLocalStyles();
  const [objectId, setObjectId] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const preview = useQuery({
    queryKey: ['tdisc', 'import-resource-accounts-preview', tid, siteId],
    queryFn: () =>
      api<{
        candidates: { id: string; name: string | null; kind: string | null; phone: string | null; suggestedSiteId: string | null; inSiteData?: boolean }[];
      }>(`/t/${tid}/tenant-discovery/import-resource-accounts/preview?siteId=${encodeURIComponent(siteId)}`),
  });
  // already in this site's Site Data first (most likely what is being looked for), then suggested for this site
  const candidates = useMemo(() => {
    const items = preview.data?.candidates ?? [];
    const rank = (c: (typeof items)[number]) => (c.inSiteData ? 2 : 0) + (c.suggestedSiteId === siteId ? 1 : 0);
    return [...items].sort((a, b) => rank(b) - rank(a));
  }, [preview.data, siteId]);
  const link = useMutation({
    mutationFn: () =>
      api(`/t/${tid}/build/resource-accounts/import-and-link`, {
        method: 'POST',
        body: JSON.stringify({ site_id: siteId, object_id: objectId }),
      }),
    onSuccess: onDone,
    onError: (e) => setErr(e instanceof ApiError ? e.message : 'Link failed'),
  });
  const selected = candidates.find((c) => c.id === objectId);

  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Link discovered resource account</DialogTitle>
          <DialogContent>
            <div className={ls.gridGap12}>
              <Text size={200}>
                Pulls one live resource account into this site in one step: its Site Data row is
                made if it hasn't one yet, then its Design &amp; Build row here. Accounts already in
                this site's Site Data without a Design &amp; Build row (for example one deleted here)
                are listed too.
              </Text>
              {preview.isLoading ? (
                <Spinner size="tiny" />
              ) : preview.isError ? (
                <LoadError message={(preview.error as Error).message} />
              ) : candidates.length === 0 ? (
                <Text size={200}>
                  Nothing to link: every discovered resource account is already in Design &amp; Build,
                  or in Site Data for another site.
                </Text>
              ) : (
                <Field label="Resource account">
                  <Dropdown
                    placeholder="Pick a resource account…"
                    selectedOptions={objectId ? [objectId] : []}
                    value={selected ? `${selected.name ?? '(unnamed)'}${selected.phone ? ` · ${selected.phone}` : ''}` : ''}
                    onOptionSelect={(_, d) => setObjectId(d.optionValue ?? '')}
                  >
                    {candidates.map((c) => (
                      <Option key={c.id} value={c.id} text={c.name ?? c.id}>
                        {c.name ?? '(unnamed)'}
                        {c.phone ? ` · ${c.phone}` : ''}
                        {c.inSiteData ? ' · in Site Data for this site' : c.suggestedSiteId === siteId ? ' · suggested for this site' : ''}
                      </Option>
                    ))}
                  </Dropdown>
                </Field>
              )}
              {err && <LoadError message={err} />}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button appearance="primary" disabled={!objectId || link.isPending} onClick={() => link.mutate()}>
              Link
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
