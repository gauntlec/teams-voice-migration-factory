import { describe, expect, it } from 'vitest';
import { planIdentityRow, planResourceAccountRow, renderCommand, type BuildIdentityRow } from './deployment';
import { planRollback } from './deployment-rollback';
import { civicAddressLink, planCivicAddress, planEmergencyCallingPolicy, planEmergencyCallRoutingPolicy, planLisLocation, civicAddressVar } from './e911-deploy';
import { liveCivicAddressFrom, splitE911Address } from './e911-process';

const policy = {
  id: '6f1c3c6e-1234-4abc-8def-0123456789ab',
  name: 'E911-US01',
  description: '',
  notification_mode: 'ConferenceMuted',
  notification_group: ['desk@contoso.test', 'guards@contoso.test'],
  dial_out_number: '+12065550100',
  external_location_lookup: false,
  disclaimer: '',
  quiet_test_calls: true,
};

describe('the emergency calling policy', () => {
  it('is created with the 933 setting built in the session first', () => {
    const [call] = planEmergencyCallingPolicy(policy);
    expect(renderCommand(call!)).toBe(
      "$vxEn933_6f1c3c6e1234 = New-CsTeamsEmergencyCallingExtendedNotification -EmergencyDialString '933' -NotificationMode 'NotificationOnly'\n" +
        "New-CsTeamsEmergencyCallingPolicy -Identity 'E911-US01' -NotificationMode 'ConferenceMuted' -NotificationGroup 'desk@contoso.test;guards@contoso.test' -NotificationDialOutNumber '+12065550100' -ExternalLocationLookupMode 'Disabled' -ExtendedNotifications @($vxEn933_6f1c3c6e1234)",
    );
  });
  it('is left alone when Teams has the same, and Set when something differs', () => {
    const live = { NotificationMode: 'ConferenceMuted', NotificationGroup: 'guards@contoso.test;desk@contoso.test', NotificationDialOutNumber: '+12065550100', ExternalLocationLookupMode: 'Disabled', ExtendedNotifications: [{ EmergencyDialString: '933', NotificationGroup: '' }] };
    expect(planEmergencyCallingPolicy(policy, live)).toEqual([]);
    const [set] = planEmergencyCallingPolicy(policy, { ...live, NotificationMode: 'NotificationOnly' });
    expect(set).toMatchObject({ cmdlet: 'Set-CsTeamsEmergencyCallingPolicy', differences: [{ setting: 'Notification mode', design: 'ConferenceMuted', teams: 'NotificationOnly' }] });
  });
});

describe('the emergency call routing policy', () => {
  it('builds each emergency number in the session and passes them all', () => {
    const [call] = planEmergencyCallRoutingPolicy({
      id: policy.id,
      name: 'ECRP-US',
      description: '',
      emergency_numbers: [
        { dial_string: '911', dial_mask: '', pstn_usage: 'Emergency' },
        { dial_string: '933', dial_mask: '', pstn_usage: 'Emergency' },
      ],
      allow_enhanced_emergency_services: true,
    });
    expect(renderCommand(call!).split('\n')).toEqual([
      "$vxEn1_6f1c3c6e1234 = New-CsTeamsEmergencyNumber -EmergencyDialString '911' -OnlinePSTNUsage 'Emergency'",
      "$vxEn2_6f1c3c6e1234 = New-CsTeamsEmergencyNumber -EmergencyDialString '933' -OnlinePSTNUsage 'Emergency'",
      "New-CsTeamsEmergencyCallRoutingPolicy -Identity 'ECRP-US' -EmergencyNumbers @($vxEn1_6f1c3c6e1234, $vxEn2_6f1c3c6e1234) -AllowEnhancedEmergencyServices:$true",
    ]);
  });
});

describe('addresses and places', () => {
  const fields = splitE911Address('1 Main St, Springfield, IL 62701', 'US', 'Contoso');
  it('keeps a new address in a variable and makes its places from it', () => {
    const addr = planCivicAddress({ id: policy.id, fields, latitude: 39.8, longitude: -89.6, description: 'US01 Main address' });
    expect(renderCommand(addr)).toBe(
      "$vxAddr_6f1c3c6e1234 = New-CsOnlineLisCivicAddress -CompanyName 'Contoso' -HouseNumber '1' -StreetName 'Main' -StreetSuffix 'St' -City 'Springfield' -StateOrProvince 'IL' -PostalCode '62701' -CountryOrRegion 'US' -Latitude '39.8' -Longitude '-89.6' -Description 'US01 Main address'",
    );
    const place = planLisLocation({ id: 'p1', name: 'Floor 2' }, { $var: civicAddressVar(policy.id), prop: 'CivicAddressId' });
    expect(renderCommand(place)).toBe("$vxLoc_p1 = New-CsOnlineLisLocation -CivicAddressId $vxAddr_6f1c3c6e1234.CivicAddressId -Location 'Floor 2'");
  });
  it('links an address the deployment created, waiting until Discovery reads it', () => {
    const live = [liveCivicAddressFrom({ CivicAddressId: 'ca-1', HouseNumber: '1', StreetName: 'Main St', PostalCode: '62701', CountryOrRegion: 'US', ValidationStatus: 'NotValidated' })];
    expect(civicAddressLink({ split: true, fields, liveLink: 'new', createdId: 'ca-9' }, live).state).toBe('created');
    expect(civicAddressLink({ split: true, fields, liveLink: 'new', createdId: 'ca-1' }, live)).toMatchObject({ state: 'in_teams', live: { id: 'ca-1' } });
    expect(civicAddressLink({ split: true, fields, liveLink: 'auto', createdId: null }, live).state).toBe('in_teams');
  });
});

describe("a number's emergency location", () => {
  const row: BuildIdentityRow = { id: 'u1', upn: 'ann@contoso.test', e164: '+12065550101', number_type: 'CallingPlan', revoke_ev: false, policies: {}, voicemail: null, call_forwarding: null, pickup_group: null, delegates: null };
  const live = { enterpriseVoiceEnabled: true, lineUri: 'tel:+12065550101', policies: {} } as never;
  it('goes with the number when it is assigned', () => {
    const [call] = planIdentityRow({ ...row, emergency_location_id: 'loc-1' }, 'user');
    expect(call!.parameters).toMatchObject({ PhoneNumber: '+12065550101', LocationId: 'loc-1' });
  });
  it('is set on its own when only the location differs, and not at all when it matches', () => {
    const [call] = planIdentityRow({ ...row, emergency_location_id: 'loc-1', live_location_id: 'loc-0' }, 'user', live);
    expect(call).toMatchObject({ cmdlet: 'Set-CsPhoneNumberAssignment', parameters: { TelephoneNumber: '+12065550101', LocationId: 'loc-1' } });
    expect(planIdentityRow({ ...row, emergency_location_id: 'loc-1', live_location_id: 'loc-1' }, 'user', live)).toEqual([]);
  });
  it('replaces the old free-text location on a resource account', () => {
    const [call] = planResourceAccountRow({ id: 'r1', upn: 'aa@contoso.test', display_name: null, kind: 'auto_attendant', location_id: 'old', phone_number: '+12065550199', number_type: 'DirectRouting', voice_routing_policy: null, application_id: 'x', emergency_location_id: 'loc-2' });
    expect(call!.parameters.LocationId).toBe('loc-2');
  });
});

describe('rolling back', () => {
  it('puts the previous location back, removes one the number never had, and removes what the run created', () => {
    const plan = planRollback([
      { seq: 1, object_type: 'civic_address', cmdlet: 'New-CsOnlineLisCivicAddress', parameters: {}, before: {}, after: { CivicAddressId: 'ca-9' }, result: 'applied' },
      { seq: 2, object_type: 'lis_location', cmdlet: 'New-CsOnlineLisLocation', parameters: { Location: 'Floor 2' }, before: {}, after: { LocationId: 'loc-9' }, result: 'applied' },
      { seq: 3, object_type: 'user', cmdlet: 'Set-CsPhoneNumberAssignment', parameters: { TelephoneNumber: '+12065550101', LocationId: 'loc-9' }, before: { source: 'discovery_snapshot', locationId: 'loc-0' }, result: 'applied' },
      { seq: 4, object_type: 'user', cmdlet: 'Set-CsPhoneNumberAssignment', parameters: { TelephoneNumber: '+12065550102', LocationId: 'loc-9' }, before: { source: 'discovery_snapshot', locationId: null }, result: 'applied' },
    ]);
    expect(plan.steps.map((s) => s.command)).toEqual([
      "Set-CsPhoneNumberAssignment -TelephoneNumber '+12065550102' -LocationId 'null'",
      "Set-CsPhoneNumberAssignment -TelephoneNumber '+12065550101' -LocationId 'loc-0'",
      "Remove-CsOnlineLisLocation -LocationId 'loc-9'",
      "Remove-CsOnlineLisCivicAddress -CivicAddressId 'ca-9'",
    ]);
  });
});

describe('dynamic emergency calling (C4)', () => {
  it('maps an identifier to its place, or leaves it when Teams has it there already', async () => {
    const { planNetworkIdentifier, planTrustedIp } = await import('./e911-deploy');
    const [call] = planNetworkIdentifier('lis_port', 'p1', { ChassisID: '00-11-22-33-44-55', PortID: 'Gi1/0/12' }, 'loc-1', 'US01 port', 'loc-0');
    expect(renderCommand(call!)).toBe("Set-CsOnlineLisPort -ChassisID '00-11-22-33-44-55' -PortID 'Gi1/0/12' -LocationId 'loc-1' -Description 'US01 port'");
    expect(call!.differences).toEqual([{ setting: 'Emergency location', design: 'loc-1', teams: 'loc-0' }]);
    expect(planNetworkIdentifier('lis_subnet', 's1', { Subnet: '10.20.0.0' }, 'LOC-1', '', 'loc-1')).toEqual([]);
    expect(renderCommand(planTrustedIp('t1', '203.0.113.10', 32, 'US01 trusted IP', false)[0]!)).toBe("New-CsTenantTrustedIPAddress -IPAddress '203.0.113.10' -MaskBits 32 -Description 'US01 trusted IP'");
    expect(planTrustedIp('t1', '203.0.113.10', 32, '', true)).toEqual([]);
  });

  it('rolls an identifier back to its previous place, removes one the run added, and removes a trusted IP it added', () => {
    const plan = planRollback([
      { seq: 1, object_type: 'lis_subnet', cmdlet: 'Set-CsOnlineLisSubnet', parameters: { Subnet: '10.20.0.0', LocationId: 'loc-1' }, before: { source: 'discovery_snapshot', locationId: 'loc-0' }, result: 'applied' },
      { seq: 2, object_type: 'lis_port', cmdlet: 'Set-CsOnlineLisPort', parameters: { ChassisID: '00-11', PortID: '12', LocationId: 'loc-1' }, before: { source: 'discovery_snapshot', locationId: null }, result: 'applied' },
      { seq: 3, object_type: 'trusted_ip', cmdlet: 'New-CsTenantTrustedIPAddress', parameters: { IPAddress: '203.0.113.10' }, before: { source: 'discovery_snapshot', existed: false }, result: 'applied' },
    ]);
    expect(plan.steps.map((s) => s.command)).toEqual([
      "Remove-CsTenantTrustedIPAddress -Identity '203.0.113.10'",
      "Remove-CsOnlineLisPort -ChassisID '00-11' -PortID '12'",
      "Set-CsOnlineLisSubnet -Subnet '10.20.0.0' -LocationId 'loc-0'",
    ]);
  });
});
