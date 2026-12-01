import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Card, Text, makeStyles, shorthands, tokens } from '@fluentui/react-components';
import {
  E911_ASK_LABEL,
  E911_COLLECT_ITEM,
  E911_ITEM_LABEL,
  E911_ITEMS,
  E911_MAIN_PLACE,
  type E911CollectKind,
  type E911Item,
  type SiteE911,
} from '@tvmf/shared';
import { api } from '../../api';
import { PagedSection, useRecordStyles, type Choice, type ColumnDef, type FieldDef } from '../../components/records';

const useStyles = makeStyles({
  asked: { display: 'flex', flexWrap: 'wrap', ...shorthands.gap('6px'), marginTop: '8px' },
  address: {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    ...shorthands.padding('8px', '10px'),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    backgroundColor: tokens.colorNeutralBackground3,
  },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', ...shorthands.gap('8px'), marginTop: '6px' },
  warn: { color: tokens.colorPaletteMarigoldForeground2 },
  good: { color: tokens.colorPaletteGreenForeground2 },
});

/** What each list shows and asks for. Values are kept as typed: Design & Build checks them later. */
function listConfig(kind: E911CollectKind, placeChoices: Choice[], addressChoices: Choice[], switchChoices: Choice[]) {
  const place: FieldDef = { key: 'place', label: 'Where it is', type: 'ref', choices: placeChoices, default: E911_MAIN_PLACE };
  const placeCol: ColumnDef = { key: 'place_label', label: 'Where it is' };
  const description: FieldDef = { key: 'description', label: 'Description (optional)', type: 'textarea', full: true };
  const descCol: ColumnDef = { key: 'description', label: 'Description', render: (r) => (r.description as string | null) || '—' };
  const configs: Record<E911CollectKind, { hint: string; columns: ColumnDef[]; fields: FieldDef[] }> = {
    places: {
      hint: 'Each floor, wing or room emergency services should be sent to. Every address also counts as a whole building, so a small site needs no places of its own.',
      columns: [{ key: 'name', label: 'Place' }, { key: 'address_label', label: 'Address' }, descCol],
      fields: [
        { key: 'name', label: 'Place', required: true, placeholder: 'Floor 2' },
        { key: 'address_id', label: 'Address (leave empty for the main address)', type: 'ref', choices: addressChoices },
        description,
      ],
    },
    wifi_access_points: {
      hint: 'Each Wi-Fi access point, by its BSSID (the radio\'s MAC address). A * at the end covers every radio on one access point.',
      columns: [{ key: 'bssid', label: 'BSSID' }, placeCol, descCol],
      fields: [{ key: 'bssid', label: 'BSSID', required: true, placeholder: '00-1A-2B-3C-4D-5E or 00-1A-2B-3C-4D-*' }, place, description],
    },
    switches: {
      hint: 'Each network switch phones plug into, by its chassis ID (MAC address).',
      columns: [{ key: 'chassis_id', label: 'Chassis ID' }, placeCol, descCol],
      fields: [{ key: 'chassis_id', label: 'Chassis ID (MAC address)', required: true, placeholder: '00-1A-2B-3C-4D-5E' }, place, description],
    },
    switch_ports: {
      hint: 'Ports on a switch that are somewhere different from the switch itself, such as a port wired to another floor.',
      columns: [{ key: 'switch_label', label: 'Switch' }, { key: 'port_id', label: 'Port' }, placeCol, descCol],
      fields: [
        { key: 'switch_id', label: 'Switch', type: 'ref', choices: switchChoices, required: true },
        { key: 'port_id', label: 'Port ID', required: true, placeholder: 'Gi1/0/12' },
        place,
        description,
      ],
    },
    trusted_ips: {
      hint: 'The site\'s external IP addresses as the internet sees them. Teams only works out where a call is from when it comes from one of these.',
      columns: [
        { key: 'ip_address', label: 'IP address' },
        { key: 'mask', label: 'Mask', render: (r) => (r.mask as number | null) ?? '—' },
        descCol,
      ],
      fields: [
        { key: 'ip_address', label: 'IP address', required: true, placeholder: '203.0.113.10' },
        { key: 'mask', label: 'Mask (bits, optional)', type: 'number', placeholder: '32' },
        description,
      ],
    },
    network_sites: {
      hint: 'A name for the site\'s network and the subnets in it, if your engineer asked for one.',
      columns: [{ key: 'name', label: 'Network site' }, { key: 'subnets', label: 'Subnets', render: (r) => (r.subnets as string | null) || '—' }, descCol],
      fields: [
        { key: 'name', label: 'Name', required: true, placeholder: 'Head office network' },
        { key: 'subnets', label: 'Subnets in it (optional)', type: 'textarea', placeholder: '10.20.0.0/24' },
        description,
      ],
    },
  };
  return configs[kind];
}

/** The lists in the order they're shown (internal subnets are on the Network & E911 tab). */
const ORDER: E911CollectKind[] = ['places', 'wifi_access_points', 'switches', 'switch_ports', 'trusted_ips', 'network_sites'];

/**
 * Site Data > Emergency locations (docs/E911-LOCATIONS.md, C1): only what the site is asked for (set on Tenancy > Sites), with the
 * required items marked and what's still needed. Raw information only: Design & Build turns it into Teams settings.
 */
export function EmergencyLocationsTab({
  base,
  tid,
  siteId,
  e911,
  readOnly,
  onChanged,
  openNetwork,
}: {
  base: string;
  tid: string;
  siteId: string;
  e911: SiteE911;
  readOnly: boolean;
  onChanged: () => void;
  openNetwork: () => void;
}) {
  const r = useRecordStyles();
  const s = useStyles();
  const qc = useQueryClient();
  const asked = E911_ITEMS.filter((i) => e911.requested[i] !== 'not_asked');
  const askedKind = (k: E911CollectKind) => e911.requested[E911_COLLECT_ITEM[k]] !== 'not_asked';
  const counts = e911.counts;
  const missing = e911.missing ?? [];

  const places = useQuery({
    queryKey: ['e911-place-choices', tid, siteId],
    queryFn: () => api<Choice[]>(`${base}/sites/${siteId}/e911/places`),
  });
  const switches = useQuery({
    queryKey: ['e911', 'switches', tid, siteId, 'choices'],
    enabled: askedKind('switch_ports'),
    queryFn: () => api<{ items: { id: string; chassis_id: string; description: string | null }[] }>(`${base}/e911/switches?siteId=${siteId}`),
  });
  const placeChoices = places.data ?? [];
  const addressChoices = placeChoices.filter((c) => c.value.startsWith('address:')).map((c) => ({ value: c.value.slice('address:'.length), label: c.label.replace(/, whole building$/, '') }));
  const switchChoices = (switches.data?.items ?? []).map((x) => ({ value: x.id, label: x.description ? `${x.chassis_id} (${x.description})` : x.chassis_id }));

  const changed = (kind: E911CollectKind) => () => {
    onChanged();
    if (kind === 'places') {
      void qc.invalidateQueries({ queryKey: ['e911-place-choices', tid, siteId] });
      // Rows show where they are by name, so a renamed or removed place changes them too.
      void qc.invalidateQueries({ queryKey: ['e911'] });
      void qc.invalidateQueries({ queryKey: ['network', tid, siteId] });
    }
    // A switch's name shows on its ports, and the ports' form picks from the switches.
    if (kind === 'switches') void qc.invalidateQueries({ queryKey: ['e911', 'switch_ports', tid, siteId] });
  };

  const level = (i: E911Item) => (
    <Badge key={i} appearance="tint" color={e911.requested[i] === 'required' ? 'brand' : 'informative'}>
      {E911_ITEM_LABEL[i]}: {E911_ASK_LABEL[e911.requested[i]].toLowerCase()}
      {counts ? ` (${counts[i]})` : ''}
    </Badge>
  );

  return (
    <>
      <Card className={r.card}>
        <div>
          <Text weight="semibold">What this site is asked for</Text>
          <Text size={200} className={r.muted} block>
            The civic address is always needed. Your engineer chose the rest under Tenancy &gt; Sites; anything marked required counts
            towards finishing the site's data. Type things as you have them: your engineer checks them before anything goes into Teams.
          </Text>
          <div className={s.asked}>{asked.map(level)}</div>
          <Text size={200} block className={missing.length ? s.warn : s.good} style={{ marginTop: 8 }}>
            {missing.length ? `Still needed: ${missing.join(', ')}.` : 'Everything required is in.'}
          </Text>
        </div>
      </Card>

      <Card className={r.card}>
        <div>
          <Text weight="semibold">Civic address</Text>
          {e911.addressText ? (
            <Text className={s.address} block>
              {e911.addressText}
            </Text>
          ) : (
            <Text size={200} className={r.muted} block>
              The site has no address yet. It's added under Tenancy &gt; Sites.
            </Text>
          )}
          <div className={s.row}>
            <Text size={200} className={e911.confirmation ? r.muted : s.warn}>
              {e911.confirmation ? `Confirmed by ${e911.confirmation.byName ?? 'someone'}.` : 'Not confirmed yet.'}
            </Text>
            <Button size="small" onClick={openNetwork}>
              {e911.confirmation ? 'See it on Network & E911' : 'Confirm it on Network & E911'}
            </Button>
          </div>
        </div>
      </Card>

      {e911.requested.internal_subnets !== 'not_asked' && (
        <Card className={r.card}>
          <div>
            <Text weight="semibold">{E911_ITEM_LABEL.internal_subnets}</Text>{' '}
            <Badge appearance="tint" color={e911.requested.internal_subnets === 'required' ? 'brand' : 'informative'}>
              {E911_ASK_LABEL[e911.requested.internal_subnets]}
            </Badge>
            <Text size={200} className={r.muted} block>
              {counts ? `${counts.internal_subnets} captured. ` : ''}They're in the Subnets list on the Network &amp; E911 tab, with where each one is.
            </Text>
            <div className={s.row}>
              <Button size="small" onClick={openNetwork}>
                Open Network &amp; E911
              </Button>
            </div>
          </div>
        </Card>
      )}

      {ORDER.filter(askedKind).map((kind) => {
        const c = listConfig(kind, placeChoices, addressChoices, switchChoices);
        const item = E911_COLLECT_ITEM[kind];
        return (
          <PagedSection
            key={kind}
            title={`${E911_ITEM_LABEL[item]} · ${E911_ASK_LABEL[e911.requested[item]]}`}
            hint={c.hint}
            endpoint={`${base}/e911/${kind}`}
            queryKey={['e911', kind, tid, siteId]}
            params={{ siteId }}
            fixed={{ site_id: siteId }}
            readOnly={readOnly}
            onChanged={changed(kind)}
            columns={c.columns}
            fields={c.fields}
          />
        );
      })}
    </>
  );
}
