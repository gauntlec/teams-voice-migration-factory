import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation } from '@tanstack/react-query';
import { Button, Text, tokens } from '@fluentui/react-components';
import { LinkRegular } from '@fluentui/react-icons';
import { type DiscoverySiteOverview } from '@tvmf/shared';
import { api, ApiError } from '../../api';
import { type Row } from '../../components/records';
import { MutedText } from '../../components/ui';

export type { ContactUser } from './siteContacts';

export interface SiteSummary {
  site: {
    id: string;
    sitecode: string;
    name: string | null;
    address: string | null;
    country: string | null;
    region: string | null;
    /** project | operations: in operations, numbers are parked only through a service request */
    mode: 'project' | 'operations';
  };
  review: import('./siteReview').SiteReview;
  /** changes made after the site was submitted that nobody has acknowledged yet */
  pendingChanges: number;
  callingPolicies: (Row & { name: string })[];
  numberSummary: { total: number; available: number; reserved: number; assigned: number; parked: number };
  overview: DiscoverySiteOverview;
  /** the users picked in the site's roles, so they show by name */
  contactUsers: import('./siteContacts').ContactUser[];
  /** E911 for the site: the switch, the confirmed address, who is notified (docs/E911-LOCATIONS.md, C0) */
  e911: import('@tvmf/shared').SiteE911;
}

export const TABS = [
  'overview',
  'ranges',
  'numbers',
  'users',
  'caps',
  'voice-apps',
  'resource-accounts',
  'network',
  'e911',
] as const;

export type TabKey = (typeof TABS)[number];

/** Last 10 significant digits — for loosely matching a requested vs assigned number. */
export const numKey = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-10);

/**
 * A wizard-captured Call flows row is "stale" once it's been edited again
 * after its last import - discovery_flows.updated_at bumps on every PATCH
 * (including the wizard's own "Save changes"), while imported_at only
 * moves when BuildService.importFlowWizard runs, so a strictly-later
 * updated_at means Design & Build hasn't seen the newest answers yet.
 */
export function isFlowStale(r: Row): boolean {
  if (!r.imported_at || !r.updated_at) return false;
  return new Date(r.updated_at as string).getTime() > new Date(r.imported_at as string).getTime();
}

export const TAB_LABEL: Record<TabKey, string> = {
  overview: 'Overview',
  ranges: 'Number ranges',
  numbers: 'Number Assignments',
  users: 'Users',
  caps: 'Common area phones',
  'voice-apps': 'Auto attendants & call queues',
  'resource-accounts': 'Resource accounts',
  network: 'Network & E911',
  e911: 'Emergency locations',
};

/**
 * "Link to tenant" — matches every unlinked Site Data user (or, with kind
 * 'caps', common area phone with a UPN) for this site to the tenant user with
 * the same UPN (from the last Discovery run).
 */
export function RelinkUsersButton({
  kind = 'users',
  base,
  siteId,
  disabled,
  onDone,
}: {
  kind?: 'users' | 'caps';
  base: string;
  siteId: string;
  disabled: boolean;
  onDone: () => void;
}) {
  const [msg, setMsg] = useState<string | null>(null);
  const relink = useMutation({
    mutationFn: () =>
      api<{ linked: number; unmatched: number; noUpn?: number }>(`${base}/${kind}/relink`, {
        method: 'POST',
        body: JSON.stringify({ site_id: siteId }),
      }),
    onSuccess: (r) => {
      setMsg(
        `Linked ${r.linked}` +
          (r.unmatched ? ` · ${r.unmatched} with no match in the last Discovery run` : '') +
          (r.noUpn ? ` · ${r.noUpn} with no UPN` : ''),
      );
      onDone();
      setTimeout(() => setMsg(null), 6000);
    },
    onError: (e) => setMsg(e instanceof ApiError ? e.message : 'Link failed'),
  });
  return (
    <>
      <Button
        size="small"
        icon={<LinkRegular />}
        disabled={disabled || relink.isPending}
        onClick={() => {
          setMsg(null);
          relink.mutate();
        }}
        title={kind === 'caps' ? 'Link common area phones to the matching tenant account by UPN' : 'Link users to the matching tenant user by UPN'}
      >
        {relink.isPending ? 'Linking…' : 'Link to tenant'}
      </Button>
      {msg && (
        <MutedText size={200}>
          {msg}
        </MutedText>
      )}
    </>
  );
}
