import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Spinner } from '@fluentui/react-components';
import {
  E911_ASK_LABEL,
  E911_ASK_LEVELS,
  E911_ITEMS,
  E911_ITEM_LABEL,
  E911_SETTINGS,
  e911AskField,
  e911EnabledOf,
  e911IsOn,
  type E911Setting,
  SITE_REGIONS,
} from '@tvmf/shared';
import { api } from '../../api';
import { useAuth } from '../../auth';
import { Page } from '../../components/Page';
import { CrudSection, LoadError, NoTenant, type Row } from '../../components/records';

interface SiteRollup extends Row {
  sitecode: string;
  name: string | null;
  e911_label?: string;
  e911_on?: boolean;
  e911_confirmed?: boolean;
  counts?: { users: number; caps: number; resourceAccounts: number };
  additionalAddresses?: { id: string; label: string | null; address: string; latitude: number | null; longitude: number | null }[];
}
interface DiscoveryLanding {
  sites: SiteRollup[];
}

const E911_SETTING_LABEL: Record<E911Setting, string> = {
  automatic: 'Automatic (on for a US site)',
  on: 'On',
  off: 'Off',
};

/** E911 is off for this form's values: switched off, or automatic for a site outside the US. */
const e911OffIn = (v: Record<string, string>) => !e911IsOn(e911EnabledOf((v.e911 || 'automatic') as E911Setting), v.country);

export function AdminSites() {
  const qc = useQueryClient();
  const { activeTenantId } = useAuth();

  const discovery = useQuery({
    queryKey: ['discovery', activeTenantId],
    enabled: !!activeTenantId,
    queryFn: () => api<DiscoveryLanding>(`/t/${activeTenantId}/discovery`),
  });

  const base = `/t/${activeTenantId}/discovery`;

  if (!activeTenantId) return <NoTenant />;

  return (
    <Page
      title="Sites"
      subtitle="Add and maintain each customer's physical locations. Number ranges, users, CAPs and E911 subnets all attach to a site."
    >
      {discovery.isLoading ? (
        <Spinner size="tiny" />
      ) : discovery.isError ? (
        <LoadError message={(discovery.error as Error).message} />
      ) : (
        <CrudSection
          title="Site"
          hint="The Sitecode is the site's unique key. E911 is on automatically for a site in the United States; switch it on for any other site that needs it, and choose what the site is asked for in Site Data. Enter the address, then use the button to look up latitude / longitude for the map. A campus with several buildings is one site: add each other civic address under Additional addresses and every one is pinned on the map under the same site code."
          basePath={`${base}/sites`}
          readOnly={false}
          onChanged={() => qc.invalidateQueries({ queryKey: ['discovery', activeTenantId] })}
          rows={discovery.data?.sites ?? []}
          geocode={{
            addressField: 'address',
            latField: 'latitude',
            lonField: 'longitude',
            run: (address) =>
              api<{ latitude: number; longitude: number; label?: string; approximate?: boolean } | null>(
                `${base}/geocode?q=${encodeURIComponent(address)}`,
              ),
          }}
          columns={[
            { key: 'sitecode', label: 'Sitecode' },
            { key: 'name', label: 'Name' },
            { key: 'address', label: 'Address' },
            { key: 'country', label: 'Country' },
            {
              key: 'placed',
              label: 'On map',
              render: (r) => {
                const extra = (r as SiteRollup).additionalAddresses ?? [];
                const pins = (r.latitude != null && r.longitude != null ? 1 : 0) + extra.filter((a) => a.latitude != null && a.longitude != null).length;
                return pins ? `${pins} ${pins === 1 ? 'pin' : 'pins'}` : '—';
              },
            },
            {
              key: 'additionalAddresses',
              label: 'Addresses',
              sortValue: (r) => 1 + ((r as SiteRollup).additionalAddresses?.length ?? 0),
              render: (r) => String(1 + ((r as SiteRollup).additionalAddresses?.length ?? 0)),
            },
            {
              key: 'users',
              label: 'Users',
              render: (r) => String((r as SiteRollup).counts?.users ?? 0),
            },
            {
              key: 'e911_label',
              label: 'E911',
              render: (r) => {
                const x = r as SiteRollup;
                if (!x.e911_on) return x.e911_label ?? '—';
                return `${x.e911_label} · ${x.e911_confirmed ? 'address confirmed' : 'address not confirmed'}`;
              },
            },
          ]}
          fields={[
            { key: 'sitecode', label: 'Sitecode', required: true, placeholder: 'OVP012' },
            { key: 'name', label: 'Site name' },
            { key: 'address', label: 'Address', type: 'textarea', full: true },
            { key: 'country', label: 'Country' },
            { key: 'region', label: 'Region', type: 'select', options: SITE_REGIONS },
            { key: 'latitude', label: 'Latitude', type: 'number', placeholder: '38.9201' },
            { key: 'longitude', label: 'Longitude', type: 'number', placeholder: '-94.6559' },
            { key: 'additionalAddresses', label: 'Additional addresses', type: 'addresses', full: true },
            {
              key: 'e911',
              label: 'E911',
              type: 'select',
              options: E911_SETTINGS,
              optionLabels: E911_SETTING_LABEL,
              default: 'automatic',
              section: 'E911',
            },
            // What Site Data asks the site for. The defaults follow how the site gets its numbers (the Overview's licensing model).
            ...E911_ITEMS.map((item) => ({
              key: e911AskField(item),
              label: E911_ITEM_LABEL[item],
              type: 'select' as const,
              options: E911_ASK_LEVELS,
              optionLabels: E911_ASK_LABEL,
              editOnly: true,
              section: 'E911: what to ask this site for (the address is always required)',
              disabledWhen: e911OffIn,
            })),
          ]}
        />
      )}
    </Page>
  );
}
