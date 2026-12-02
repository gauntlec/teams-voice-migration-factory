import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Card, Text, makeStyles, shorthands } from '@fluentui/react-components';
import { EMERGENCY_DIAL_STRINGS, EMERGENCY_NOTIFICATION_MODE_LABEL, EMERGENCY_NOTIFICATION_MODES, type Paginated } from '@tvmf/shared';
import { api } from '../../api';
import { PagedSection, useRecordStyles, type Row } from '../../components/records';
import { useNotify } from '../../hooks/useNotify';

const useStyles = makeStyles({
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', ...shorthands.gap('8px'), marginTop: '8px' },
});

/** "In Teams", "Differs from Teams: ..." or "Will be created", from the list's live status. */
function LiveBadge({ r }: { r: Row }) {
  const live = r.live as string;
  const diffs = (r.differences as string[] | undefined) ?? [];
  if (live === 'in_teams')
    return (
      <Badge appearance="tint" color="success">
        In Teams
      </Badge>
    );
  if (live === 'differs')
    return (
      <Badge appearance="tint" color="warning" title={`Differs in: ${diffs.join(', ')}`}>
        Differs from Teams: {diffs.join(', ')}
      </Badge>
    );
  return (
    <Badge appearance="tint" color="informative">
      Will be created
    </Badge>
  );
}

/**
 * Design & Build > Emergency calling (docs/E911-LOCATIONS.md, C2): the site's emergency calling policy, made from the site's
 * notification requirements, and the emergency call routing policy for each country with a Direct Routing site. Both are
 * matched to Teams by name and given to the site's users and common area phones as planned policies until they exist.
 */
export function E911PoliciesTab({ base, tid, siteId, canWrite, onChanged }: { base: string; tid: string; siteId: string; canWrite: boolean; onChanged: () => void }) {
  const r = useRecordStyles();
  const s = useStyles();
  const qc = useQueryClient();
  const notify = useNotify();
  const callingKey = ['emergency-calling-policies', tid, siteId];
  const routingKey = ['emergency-call-routing-policies', tid];
  const changed = () => {
    onChanged();
    void qc.invalidateQueries({ queryKey: ['build-planned-policies', tid, siteId] });
    void qc.invalidateQueries({ queryKey: ['users', tid, siteId] });
    void qc.invalidateQueries({ queryKey: ['caps', tid, siteId] });
  };

  const usages = useQuery({
    queryKey: ['pstn-usages', tid],
    queryFn: () => api<string[]>(`${base}/emergency-call-routing-policies/pstn-usages`),
  });
  const routing = useQuery({
    queryKey: [...routingKey, 'needed'],
    queryFn: () => api<Paginated<Row> & { needed: string[] }>(`${base}/emergency-call-routing-policies`),
  });
  const calling = useQuery({
    queryKey: [...callingKey, 'mine'],
    queryFn: () => api<Paginated<Row>>(`${base}/emergency-calling-policies?siteId=${siteId}`),
  });
  const sitePolicy = calling.data?.items[0];

  const give = useMutation({
    mutationFn: (url: string) => api<{ given: number }>(url, { method: 'POST' }),
    onSuccess: (res) => {
      changed();
      notify(res.given ? `Given to ${res.given} more row${res.given === 1 ? '' : 's'}` : 'Every row already has one');
    },
    onError: (e) => notify('Could not give the policy', { intent: 'error', body: (e as Error).message }),
  });
  const addCountry = useMutation({
    mutationFn: (country: string) => api<{ given: number }>(`${base}/emergency-call-routing-policies`, { method: 'POST', body: JSON.stringify({ country }) }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: routingKey });
      changed();
      notify('Routing policy added', { body: `Given to ${res.given} Direct Routing row${res.given === 1 ? '' : 's'} without one. Choose its PSTN usage next.` });
    },
    onError: (e) => notify('Could not add the routing policy', { intent: 'error', body: (e as Error).message }),
  });
  const usageChoices = (usages.data ?? []).map((u) => ({ value: u, label: u }));

  return (
    <>
      <PagedSection
        title="Emergency calling policy"
        hint="Who is told when someone at this site calls emergency services. One per site; Add fills it from the site's notification requirements in Site Data, and gives it to the site's users and common area phones that have none (as a planned policy until it's in Teams)."
        endpoint={`${base}/emergency-calling-policies`}
        queryKey={callingKey}
        params={{ siteId }}
        fixed={{ site_id: siteId }}
        readOnly={!canWrite}
        noAdd={!!sitePolicy}
        onChanged={() => {
          void qc.invalidateQueries({ queryKey: callingKey });
          changed();
        }}
        emptyText="No emergency calling policy yet. Add makes it from the site's notification requirements."
        headerActions={
          canWrite && sitePolicy ? (
            <Button size="small" disabled={give.isPending} onClick={() => give.mutate(`${base}/emergency-calling-policies/${sitePolicy.id}/give`)}>
              Give to rows without one
            </Button>
          ) : undefined
        }
        columns={[
          { key: 'name', label: 'Name' },
          { key: 'live', label: 'Teams', render: (x) => <LiveBadge r={x} /> },
          { key: 'notification_mode', label: 'Security desk', render: (x) => EMERGENCY_NOTIFICATION_MODE_LABEL[x.notification_mode as keyof typeof EMERGENCY_NOTIFICATION_MODE_LABEL] ?? '—' },
          { key: 'notification_group', label: 'Notified', render: (x) => ((x.notification_group as string[]) ?? []).join(', ') || '—' },
          { key: 'dial_out_number', label: 'Dial-out number', render: (x) => (x.dial_out_number as string) || '—' },
        ]}
        fields={[
          { key: 'from_site', label: "Fill from the site's notification requirements (Site Data)", type: 'boolean', default: 'true', addOnly: true, full: true },
          { key: 'name', label: 'Name (empty = E911-<site code>)' },
          { key: 'notification_mode', label: 'Security desk', type: 'select', options: EMERGENCY_NOTIFICATION_MODES, optionLabels: EMERGENCY_NOTIFICATION_MODE_LABEL },
          { key: 'notification_group', label: 'People or groups notified (one email address per line, at most 10)', type: 'string-array', full: true },
          { key: 'dial_out_number', label: 'Dial-out number (conference modes only)', placeholder: '+12065550100' },
          { key: 'external_location_lookup', label: 'Let people set their own address when working remotely', type: 'boolean' },
          { key: 'quiet_test_calls', label: "Don't notify anyone of 933 test calls (US)", type: 'boolean' },
          { key: 'disclaimer', label: 'Disclaimer shown in the Calls app (up to 350 characters)', type: 'textarea', full: true },
          { key: 'description', label: 'Description', full: true },
        ]}
      />

      {(routing.data?.needed.length ?? 0) > 0 && (
        <Card className={r.card}>
          <div>
            <Text weight="semibold">Countries that need an emergency call routing policy</Text>
            <Text size={200} className={r.muted} block>
              These countries have a Direct Routing site with E911 on. Adding one proposes the usual emergency numbers for the country (
              {(routing.data?.needed ?? []).map((c) => `${c}: ${(EMERGENCY_DIAL_STRINGS[c] ?? ['none known']).join(', ')}`).join('; ')}) and gives it to
              the Direct Routing users and common area phones there that have none.
            </Text>
            <div className={s.row}>
              {(routing.data?.needed ?? []).map((c) => (
                <Button key={c} size="small" disabled={!canWrite || addCountry.isPending} onClick={() => addCountry.mutate(c)}>
                  Add for {c}
                </Button>
              ))}
            </div>
          </div>
        </Card>
      )}

      <PagedSection
        title="Emergency call routing policies (Direct Routing)"
        hint="One per country, for the whole customer. Which numbers are emergency calls, and the PSTN usage whose voice route carries them. Voxshift doesn't create PSTN usages or voice routes: choose one Discovery found in Teams."
        endpoint={`${base}/emergency-call-routing-policies`}
        queryKey={routingKey}
        params={{}}
        readOnly={!canWrite}
        onChanged={() => {
          void qc.invalidateQueries({ queryKey: routingKey });
          changed();
        }}
        emptyText="No emergency call routing policies yet."
        columns={[
          { key: 'country', label: 'Country' },
          { key: 'name', label: 'Name' },
          { key: 'live', label: 'Teams', render: (x) => <LiveBadge r={x} /> },
          { key: 'emergency_numbers', label: 'Emergency numbers', render: (x) => ((x.emergency_numbers as string[]) ?? []).join(', ') || '—' },
          {
            key: 'pstn_usage',
            label: 'PSTN usage',
            render: (x) =>
              x.pstn_usage ? (
                x.pstn_usage_in_teams ? (
                  String(x.pstn_usage)
                ) : (
                  <Badge appearance="tint" color="danger">
                    {String(x.pstn_usage)}: not in Teams
                  </Badge>
                )
              ) : (
                <Badge appearance="tint" color="danger">
                  Choose one
                </Badge>
              ),
          },
          { key: 'allow_enhanced_emergency_services', label: 'Enhanced (dynamic)', render: (x) => (x.allow_enhanced_emergency_services ? 'On' : 'Off') },
          {
            key: 'give',
            label: '',
            sortable: false,
            render: (x) =>
              canWrite ? (
                <Button size="small" appearance="subtle" disabled={give.isPending} onClick={() => give.mutate(`${base}/emergency-call-routing-policies/${x.id}/give`)}>
                  Give to rows without one
                </Button>
              ) : null,
          },
        ]}
        fields={[
          { key: 'country', label: 'Country (two letters)', required: true, placeholder: 'US', addOnly: true },
          { key: 'name', label: 'Name (empty = ECRP-<country>)' },
          { key: 'emergency_numbers', label: 'Emergency numbers, one per line ("911", or "112: 999; 000" with masks after a colon)', type: 'string-array', full: true },
          { key: 'pstn_usage', label: 'PSTN usage', type: 'ref', choices: usageChoices },
          { key: 'allow_enhanced_emergency_services', label: 'Enhanced emergency services (dynamic emergency calling)', type: 'boolean' },
          { key: 'description', label: 'Description', full: true },
        ]}
      />
    </>
  );
}
