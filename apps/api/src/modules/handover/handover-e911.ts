import { liveNumberLocations, loadE911Deploy, planE911SiteCalls, e911NumberLocationResolver, type E911DeploySite } from '@tvmf/db';
import {
  countryToIso,
  e911AddressLine,
  EMERGENCY_NOTIFICATION_MODE_LABEL,
  emergencyNumbersToLines,
  type DiscoverySiteOverview,
  type EmergencyNumber,
  type HandoverBlock,
} from '@tvmf/shared';
import type { tenantDb } from '@tvmf/db';

type Scoped = ReturnType<typeof tenantDb>;

/*
 * The handover pack's Emergency Calling (E911) section (docs/E911-LOCATIONS.md, C5): for each site with E911 on, its addresses and
 * places and how they stand in Teams, its policies, where each number's emergency location came from, the network items for
 * dynamic emergency calling, and the checklist for what Voxshift doesn't set up (the SBC and the emergency routing provider).
 */

const isDirectRouting = (overview: unknown) => {
  const m = (overview as DiscoverySiteOverview | null)?.licensingModel;
  return m === 'DirectRouting' || m === 'Mixed';
};

const digits = (v: string | null | undefined) => String(v ?? '').replace(/\D/g, '');

function addressStatus(a: E911DeploySite['addresses'][number]): string {
  switch (a.link.state) {
    case 'in_teams':
      return `In Teams (${a.link.live?.validationStatus ?? 'status unknown'})`;
    case 'created':
      return 'Created by Voxshift, waiting to be validated in Teams';
    case 'will_be_created':
      return 'Not in Teams yet';
    case 'choose':
      return 'Several matches in Teams; none chosen';
    default:
      return 'Not prepared in Design & Build';
  }
}

/** A row's Emergency location in words, and where it came from. */
function placeWords(d: E911DeploySite, place: string | null): { where: string; source: string } {
  const label = (addressId: string | null) => d.addresses.find((a) => a.addressId === addressId)?.label ?? 'Main address';
  if (place == null) return { where: `${label(null)}, whole building`, source: "The site's default" };
  if (place === 'none') return { where: 'None', source: 'None chosen' };
  if (place === 'main') return { where: `${label(null)}, whole building`, source: 'Chosen in Design & Build' };
  if (place.startsWith('address:')) return { where: `${label(place.slice(8))}, whole building`, source: 'Chosen in Design & Build' };
  if (place.startsWith('live:')) return { where: `Teams location ${place.slice(5)}`, source: 'Kept from Teams (set up before Voxshift)' };
  const p = d.places.find((x) => x.id === place);
  return p ? { where: `${p.name} (${label(p.address_id ?? null)})`, source: 'Chosen in Design & Build' } : { where: 'A place since removed', source: 'Chosen in Design & Build' };
}

export async function e911HandoverBlocks(s: Scoped, sites: { id: string; sitecode: string }[]): Promise<HandoverBlock[]> {
  const out: HandoverBlock[] = [];
  let any = false;
  for (const site of sites) {
    const d = await loadE911Deploy(s, site.id);
    if (!d || !d.on) continue;
    any = true;
    const dr = isDirectRouting(d.site.overview);
    out.push({ kind: 'heading', title: `${site.sitecode}: Emergency Addresses` });
    out.push({
      kind: 'table',
      columns: ['Address', 'As sent to Teams', 'In Teams', 'Places'],
      rows: d.addresses.map((a) => [
        a.label,
        a.buildId ? e911AddressLine(a.fields) : '—',
        addressStatus(a),
        d.places.filter((p) => (p.address_id ?? null) === a.addressId).map((p) => p.name).join(', ') || 'Whole building only',
      ]),
      caption: `${site.sitecode} Emergency Addresses Table`,
    });

    // Policies
    const calling = await s.selectFrom('build_emergency_calling_policies').selectAll().where('site_id', '=', site.id).executeTakeFirst();
    const country = countryToIso(d.site.country);
    const routing = dr && country ? await s.selectFrom('build_emergency_call_routing_policies').selectAll().where('country', '=', country).executeTakeFirst() : undefined;
    const labels: [string, string][] = [];
    if (calling) {
      labels.push(['Emergency calling policy', calling.name]);
      labels.push(['Security desk', EMERGENCY_NOTIFICATION_MODE_LABEL[calling.notification_mode as keyof typeof EMERGENCY_NOTIFICATION_MODE_LABEL] ?? calling.notification_mode]);
      labels.push(['Notified', (calling.notification_group ?? []).join(', ') || 'Nobody']);
      if (calling.dial_out_number) labels.push(['Dial-out number', calling.dial_out_number]);
    } else labels.push(['Emergency calling policy', 'None designed in Voxshift']);
    if (dr) {
      if (routing) {
        const numbers = (routing.emergency_numbers as unknown as EmergencyNumber[]) ?? [];
        labels.push(['Emergency call routing policy', routing.name]);
        labels.push(['Emergency numbers', emergencyNumbersToLines(numbers).join(', ') || 'None']);
        labels.push(['PSTN usage', [...new Set(numbers.map((n) => n.pstn_usage))].filter(Boolean).join(', ') || 'Not chosen']);
      } else labels.push(['Emergency call routing policy', `None designed in Voxshift for ${country ?? 'the country'}`]);
    }
    out.push({ kind: 'labels', title: `${site.sitecode} Emergency Policies`, rows: labels, caption: `${site.sitecode} Emergency Policies Table` });

    // Where each number's location came from, and whether Teams has it
    const [users, caps, ras] = await Promise.all([
      s.selectFrom('build_users').select(['upn', 'e164 as number', 'emergency_place']).where('site_id', '=', site.id).where('hidden', '=', false).where('e164', 'is not', null).execute(),
      s.selectFrom('build_caps').select(['upn', 'display_name', 'e164 as number', 'emergency_place']).where('site_id', '=', site.id).where('hidden', '=', false).where('e164', 'is not', null).execute(),
      s.selectFrom('build_resource_accounts').select(['upn', 'display_name', 'phone_number as number', 'emergency_place']).where('site_id', '=', site.id).where('phone_number', 'is not', null).execute(),
    ]);
    const rows = [
      ...users.map((r) => ({ who: r.upn, number: r.number!, place: r.emergency_place })),
      ...caps.map((r) => ({ who: r.display_name || r.upn, number: r.number!, place: r.emergency_place })),
      ...ras.map((r) => ({ who: r.display_name || r.upn, number: r.number!, place: r.emergency_place })),
    ];
    if (rows.length) {
      const resolve = e911NumberLocationResolver(d);
      const live = await liveNumberLocations(s, rows.map((r) => r.number));
      out.push({ kind: 'heading', title: `${site.sitecode}: Number Emergency Locations` });
      out.push({
        kind: 'table',
        columns: ['Number', 'Assigned to', 'Emergency location', 'Where it came from', 'In Teams'],
        rows: rows.map((r) => {
          const w = placeWords(d, r.place);
          const want = resolve(r.place);
          const has = live.get(digits(r.number)) ?? null;
          const inTeams = !want.locationId ? (want.waiting ? `Waiting: ${want.waiting}` : '—') : has === want.locationId ? 'Yes' : has ? 'No: Teams has another location' : 'No: not set yet';
          return [r.number, r.who, w.where, w.source, inTeams];
        }),
        caption: `${site.sitecode} Number Emergency Locations Table`,
      });
    }

    // Dynamic emergency calling: what's collected, still to deploy, and left out
    const { calls, notDeployed } = await planE911SiteCalls(s, site.id);
    const counts = await Promise.all([
      s.selectFrom('discovery_network').select((eb) => eb.fn.countAll<string>().as('n')).where('site_id', '=', site.id).where('scope', '=', 'internal').executeTakeFirst(),
      s.selectFrom('discovery_wireless_access_points').select((eb) => eb.fn.countAll<string>().as('n')).where('site_id', '=', site.id).executeTakeFirst(),
      s.selectFrom('discovery_switches').select((eb) => eb.fn.countAll<string>().as('n')).where('site_id', '=', site.id).executeTakeFirst(),
      s.selectFrom('discovery_switch_ports').select((eb) => eb.fn.countAll<string>().as('n')).where('site_id', '=', site.id).executeTakeFirst(),
      s.selectFrom('discovery_trusted_ips').select((eb) => eb.fn.countAll<string>().as('n')).where('site_id', '=', site.id).executeTakeFirst(),
    ]);
    const kinds = [
      ['Internal subnets', 'lis_subnet'],
      ['Wi-Fi access points', 'lis_wireless_access_point'],
      ['Switches', 'lis_switch'],
      ['Switch ports', 'lis_port'],
      ['Trusted IP addresses', 'trusted_ip'],
    ] as const;
    const netRows = kinds
      .map(([label, type], i) => {
        const collected = Number(counts[i]?.n ?? 0);
        const pending = calls.filter((c) => c.objectType === type).length;
        const left = notDeployed.filter((n) => n.objectType === type).length;
        return [label, String(collected), String(Math.max(collected - pending - left, 0)), String(pending), String(left)];
      })
      .filter((r) => r[1] !== '0');
    if (netRows.length) {
      out.push({ kind: 'heading', title: `${site.sitecode}: Dynamic Emergency Calling` });
      out.push({ kind: 'table', columns: ['Item', 'Collected', 'In Teams as designed', 'Still to deploy', 'Left out'], rows: netRows, caption: `${site.sitecode} Dynamic Emergency Calling Table` });
    }
    const leftOut = notDeployed.map((n) => `${n.name}: ${n.reason}`);
    if (leftOut.length) {
      out.push({ kind: 'text', text: 'Left out of the deployment, and why:' });
      out.push({ kind: 'bullets', items: leftOut });
    }

    // What Voxshift doesn't set up
    out.push({ kind: 'heading', title: `${site.sitecode}: Emergency Calling Checklist` });
    out.push({
      kind: 'bullets',
      items: dr
        ? [
            'The SBC sends the caller\'s location to the emergency routing provider (PIDF-LO): Set-CsOnlinePSTNGateway -Identity <SBC> -PidfloSupported $true.',
            'An emergency routing service (ERS) provider is contracted, and the SBC routes emergency calls to it; or, where an ELIN gateway is used instead, its ELIN records match these places.',
            'Each address used for numbers or network items is validated in Teams admin center (Locations > Emergency addresses).',
            "A test call through the ERS provider's test service reads back the right address.",
            'Changes to subnets, access points, switches and ports can take up to four hours to reach Teams clients.',
          ]
        : [
            'Each address used for numbers or network items is validated in Teams admin center (Locations > Emergency addresses).',
            ...(country === 'US' ? ['A test call to 933 from a number at this site reads back the right address.'] : []),
            'Changes to subnets, access points, switches and ports can take up to four hours to reach Teams clients.',
          ],
    });
  }
  if (!any) return [{ kind: 'text', text: 'Emergency calling (E911) was not set up through Voxshift for these sites.' }];
  return out;
}
