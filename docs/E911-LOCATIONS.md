# Emergency locations (E911) - design and build plan (Phase C)

Status: **built** (C0 to C5; C3 and C4 not yet tried against a real tenant, which needs a test tenant, see the [build log](#build-log)). Version 1.11, 1 December 2026.
1.1 (2 November): approach checked against Microsoft Learn, see [section 9](#9-checked-against-microsoft-learn).
1.2 (11 November): the feature request "E911 for Site Data, Design & Build, and Deployment" folded in (section 0): a
per-site switch, the site contact confirming the address, the emergency calling policy and its notifications
designed in Design & Build, and planned policies that can be given to users before they exist in Teams. Build
order revised (section 7); questions to settle first in [section 10](#10-questions-to-settle-first).
1.3 (1 December): the answers on the feature request (24 November) folded in. Site Data only collects what the
customer knows, and Design & Build does all the processing. A per-site list of what the site is asked for (section
3a). One emergency calling policy per site. A deployment may take several steps to get an address validated.
Question 3 asked again in plainer words.
1.4 (1 December): the second answers on the feature request folded in. The emergency call routing policy is in
scope, one per country (new section 3b). "What to ask this site for" is set on Tenancy > Sites. No ELIN for now.
1.5 (1 December): approved, and C0 built. One change from section 5: the Network tab stays for every site, because
its subnets are also used for media routing. It is now called "Network & E911", and its E911 card says E911 is off
where it is.
1.6 (1 December): C1 built. Changes from sections 3 and 5: the link columns are `address_id` and `place_id` (not
`location_id`, as `discovery_network` already has a `location` column for the subnet's role); the Emergency locations
tab shows only while E911 is on; internal subnets stay in the Subnets list on Network & E911, with a "Where it is"
column there; and saving a site now keeps its additional addresses by id instead of replacing them, so the places in
them aren't lost.
1.7 (1 December): C1b built. Changes from sections 3 and 4: Design & Build's copy of each address is a new table,
`build_e911_addresses`, rather than columns on the Site Data address; the link to Teams is worked out from the last
Discovery sync each time it's shown, so the table stores only an engineer's choice (`live_link`), and the ids of addresses
and places the deployment creates are stored in C3. "Split this address" uses Voxshift's own reading of the text (US,
Canadian, UK and most European forms); the site's map pin has no structured address kept with it. The Design & Build
tab is called **Emergency locations**; C2 adds the policies to Design & Build.
1.8 (1 December): C2 built. Changes from sections 3 and 5: a row's emergency location is one column, `emergency_place`
(null = the site's default, the main address's whole building; `none`; `main`, `address:<id>` or a place id as in Site
Data; or `live:<LocationId>` for a location only in Teams), not two id columns. A resource account's old free-text
`location_id` is kept as `live:<id>` when Discovery has that location, and otherwise left where it is and flagged, so
nothing is cleared. A policy is given to the rows that have none when it's added (and again with "Give to rows without
one"); a row with a policy chosen is never changed. The separate settings for 933 are one choice: whether 933 test calls
notify anyone. The check that a place's address is in the same country as the number is left to C3, where the numbers'
countries are known; the validation gate (section 4.5) shows as the address's "Not validated in Teams" warning until the
deployment (C3) leaves those location steps out.
1.9 (1 December): C3 built, tested against simulated Teams only. Changes from sections 4 and 6: the ids Teams gives a
new address are read back from a PowerShell variable the address call keeps (`CmdletInvocation.assignTo`,
`TeamsExecutor.readVar`), and the places in a new address use that variable directly, so the exported script works the
same way; places a deployment created are kept in `build_e911_places`. Number locations are only set for an address
Discovery reads as validated, so a number in a new address gets its location on a later run, once it has been validated
in Teams admin center and synced. Shared Calling policies now deploy before users (they used to run after, so a new
one's grant failed the first time). Verify leaves the location-only command out of its verdict (the targeted re-check
doesn't re-read number locations; C4's drift does). Removing a policy is not in rollback: a policy a run created is
listed as created by the run.
1.10 (1 December): C4 built, tested against simulated Teams only. Changes from sections 6 and 7: trusted IPs come from the
site's Trusted IP addresses list (section 3a), not the external subnets; one Teams already has is left as it is, and
Voxshift only adds them (rollback removes what a run added). Internal subnets are mapped only where the site is asked for
them. A switch's chassis ID must be a MAC address (Teams also takes an interface name; that's left for later). Drift now
covers the emergency step too: something deployed that Teams no longer has as designed shows on the Drift view, to put
back by deploying again (it's never taken into the design).
1.11 (1 December): C5 built. The handover pack's new section is "Emergency Calling (E911)", after Network Data.

Phase C of the build and deployment automation plan (Phase A: call forwarding, delegates and pickup groups;
Phase B: call queues and auto attendants - both shipped). The first version of this plan (7 September 2026)
only gave resource accounts a location picker. This version re-checks it against today's code and Microsoft
Learn, and widens it: an emergency location can go on **every** number (required for Calling Plan numbers and Shared
Calling resource accounts), and **every** site that uses dynamic emergency calling (the usual answer for Direct
Routing) needs its network linked to places. Each chunk below is shippable on its own and ends with a deploy and a live check. See the
[build log](#build-log) for what has shipped.

## 0. What the feature request asks for (11 November 2026)

1. **A switch per site.** E911 is on automatically for US sites; any other site can have it switched on under
   Tenancy > Sites.
2. **Site Data** (the existing E911 tab grows):
   - a tick box, with who ticked it and when, for the site contact to confirm that the civic address is correct;
   - the notification requirements: notification only, or a conference (and whether muted), and the people who
     are notified.
3. **Design & Build** creates the emergency calling policy and its settings, the emergency location and the
   subnet data. Giving policies to users already exists.
4. **Deployment** carries out what Design & Build says.
5. **Planned policies**: a policy Design & Build means to create, not yet in Teams, can still be chosen for users.

How this plan takes them: 1, 2 and the notification part of 3 are new (chunk C0 and C2 below). The emergency
location and subnet data in 3 are what this plan already covered (C1, C2, C4); the addresses, places and subnets
are captured in Site Data, where the site contact confirms them, and Design & Build chooses and deploys them
(question 1 in section 10). 5 is a Design & Build change for every policy Voxshift designs, not only E911 (C2).

### Answers on the feature request (24 November 2026)

1. **Site Data collects, Design & Build processes.** Site Data is what the customer sees, so it only collects the
   information as the customer knows it. Design & Build turns it into what Teams needs (splitting addresses into
   their fields, choosing places, matching to Teams, the policy). There also needs to be a setting that says
   **what each site is asked for**: switch ports, switches, Wi-Fi access points, internal subnets, places, the
   network site and trusted IP addresses. Some are always needed, others only sometimes. See section 3a.
2. **One emergency calling policy per site.** Confirmed.
3. **The emergency call routing policy**: the question wasn't clear. Asked again in section 10.
4. **Validating an address may take several steps** during a deployment (for example, waiting for an address to
   be validated before the numbers and network items that use it). That's acceptable.

### Second answers on the feature request (1 December 2026)

1. **The emergency call routing policy is in scope**, and is usually one per country, so there is little to
   collect. See section 3b.
2. **"What to ask this site for" is set on Tenancy > Sites**, next to the E911 switch, with the proposed defaults
   (section 3a). Agreed.
3. **No ELIN for now.** Not collected or deployed in Phase C.

## 1. What Teams needs (checked on Microsoft Learn, 2 November 2026)

| Teams object | Cmdlet | What it holds | Who needs it |
|---|---|---|---|
| Emergency address (civic address) | `New-CsOnlineLisCivicAddress` | Street address of a building. `-CompanyName`, `-CountryOrRegion` (ISO 3166-1 alpha-2), **`-Latitude`/`-Longitude` are now mandatory** (except Australia and Japan), `-HouseNumber`, `-StreetName`, `-StreetSuffix`, `-City`, `-StateOrProvince`, `-PostalCode`, `-Description`, `-Elin`. Returns `CivicAddressId` and a `DefaultLocationId`. | Everyone |
| Place (location) | `New-CsOnlineLisLocation -CivicAddressId -Location [-Elin]` | A floor, wing or room inside an address. The address's default location is used when there is nothing finer. | Everyone |
| Number's emergency location | `Set-CsPhoneNumberAssignment -Identity -TelephoneNumber -NumberType -LocationId` when assigning, or `Set-CsPhoneNumberAssignment -TelephoneNumber -LocationId` to change only the location of a number already assigned. `-LocationId 'null'` removes it (Direct Routing and Operator Connect only). | Static address of a number. | **Required**: Calling Plan numbers (US and Canada: at assignment; elsewhere: already set when the number was acquired or ported), and the resource account number used by a **Shared Calling** policy, whatever its type. **Optional but useful**: Direct Routing and Operator Connect numbers, as the fallback when the client can't find a location; common area phones especially, whose static address is routed straight to the emergency centre. |
| LIS subnet / Wi-Fi access point / switch / port | `Set-CsOnlineLisSubnet -Subnet -LocationId`, `Set-CsOnlineLisWirelessAccessPoint -BSSID`, `Set-CsOnlineLisSwitch -ChassisID`, `Set-CsOnlineLisPort` | Maps the network the Teams client is on to a place, so the client knows where it is (dynamic emergency calling). Matched in the order Wi-Fi AP, switch/port, switch, subnet. The subnet must be the network ID (10.10.10.150/25 is 10.10.10.128). | Direct Routing sites (with an ERS provider or an ELIN gateway), and any site where people move between floors or buildings |
| Trusted IP address | `New-CsTenantTrustedIPAddress` | The site's public internet addresses. A client only asks for a dynamic location by subnet when it is on one of these. | Dynamic emergency calling |
| Network site | `New-CsTenantNetworkSite`, `New-CsTenantNetworkSubnet` | Gives a site its own emergency calling and emergency call routing policy and security-desk notification. | Optional; later chunk |
| Emergency calling policy | `New-`/`Set-CsTeamsEmergencyCallingPolicy`, `Grant-CsTeamsEmergencyCallingPolicy` (checked 11 November 2026) | The security desk notification: `-NotificationMode` (NotificationOnly, ConferenceMuted, ConferenceUnMuted), `-NotificationGroup` (users and groups by UPN or SMTP address, separated by ";": at most 10 addresses and 50 people in all), `-NotificationDialOutNumber` (a PSTN number dialled into the conference; it can't be unmuted), `-ExternalLocationLookupMode` (Enabled lets users set an address when working remotely), `-EnhancedEmergencyServiceDisclaimer` (up to 350 characters, shown in the Calls app), `-ExtendedNotifications` (different settings per emergency dial string, e.g. 911 and the 933 test number, made with `New-CsTeamsEmergencyCallingExtendedNotification`), `-Description`. | Everyone who wants the security desk told of an emergency call |
| Emergency call routing policy | `New-`/`Set-CsTeamsEmergencyCallRoutingPolicy`, `Grant-CsTeamsEmergencyCallRoutingPolicy` | The emergency numbers and the PSTN usage that routes them (`-EmergencyNumbers`, made with `New-CsTeamsEmergencyNumber -EmergencyDialString -EmergencyDialMask -OnlinePSTNUsage`; the PSTN usage must already exist), and `-AllowEnhancedEmergencyServices` for dynamic emergency calling. Direct Routing only. | Direct Routing (one per country, section 3b) |

Rules that shape the design:

- **An address must be validated before it can be given to a number or a network identifier.** Teams admin
  center validates an address automatically when it's found with the map search. One made in PowerShell comes
  back `ValidationStatus: NotValidated`, and the validation parameters on the cmdlet are for Microsoft's own
  use. So Voxshift can't count on validating the addresses it creates. See section 4.5 for how the plan handles
  this.
- **A validated address can't be edited.** To change one, delete it and create it again. `Set-CsOnlineLisCivicAddress`
  only changes addresses that are not validated, and only in some countries (the United States is one).
- An address, or a place, can only be removed when no user or number uses it. The default location goes only
  when its address is removed.
- An address, its users and its numbers must all be in the same country.
- A network identifier can only point at a place whose address has a latitude and longitude. Addresses more
  than a couple of years old can't be given to network identifiers: they must be created again.
- Calling Plan addresses need house number, street, city, postal code, latitude, longitude and company name,
  plus state or province in the US, Canada, Israel and Italy, and a company tax ID in several European countries.
  In Belgium, France, Germany, Ireland, the Netherlands and Spain the address must match the number's area code.
- Changes to network settings can take up to four hours to reach Teams clients.
- Not done by Voxshift (carrier or SBC side): the SBC's PIDF/LO setting (`Set-CsOnlinePSTNGateway -PidfloSupported`),
  the ERS provider contract, and ELIN records on the gateway. They become a checklist on the site and in the
  handover pack.

## 2. What Voxshift has today

- **Discovery** reads `Get-CsOnlineLisLocation` and `Get-CsOnlineLisCivicAddress` into `tenant_objects`
  (`emergency_location`, `civic_address`). It does not read LIS subnets, Wi-Fi access points, switches, ports,
  trusted IPs or network sites.
- **Site Data** has the site's primary address (`discovery_sites.address`, `latitude`, `longitude`), more
  addresses for a campus (`discovery_site_addresses`, migration 0076), and the **Network (E911)** tab
  (`discovery_network`: subnet, mask, scope internal/external, LAN/WLAN, VLAN). All addresses are free text, and
  nothing links a subnet to a place.
- **Design & Build**: resource accounts have a free-text "Emergency location ID (for shared calling)" field
  (`build_resource_accounts.location_id`), which the planner passes as `-LocationId`. Users and common area
  phones have no location at all, so a Calling Plan or Operator Connect user can't be given one.
- **Deployment**: rollback already says "the emergency location set with the number is not restored".
- **Policies**: Design & Build can give a user or common area phone an emergency calling policy and an emergency call
  routing policy (`POLICY_KINDS`), but only one Discovery has found in Teams: the pickers list `tenant_policies`,
  and the user's choice is stored as that row's id. Nothing designs an emergency calling policy, so there's no
  way to choose one that will be created by the deployment. Shared Calling policies are designed in Design & Build
  (`build_shared_calling_policies`), but the same picker rule applies to them.
- **Sites**: no E911 switch. The Network (E911) tab shows for every site.

## 3. Data model

Build on the addresses the site already has, rather than a separate list of addresses next to them.

**Addresses get structured fields** (1.3: on Design & Build's copy of each address, not in Site Data; see section 3a):
`company_name`, `house_number`, `house_number_suffix`, `pre_directional`, `street_name`, `street_suffix`,
`post_directional`, `city`, `state_or_province`, `postal_code`, `country_or_region` (ISO alpha-2),
`live_civic_address_id`, `live_default_location_id`. The existing free-text `address` stays: it's still what the
map pins and the handover shows. A "Split this address" button fills the structured fields from it (from the
map's geocoder result where we have it, otherwise left for the person to check). Latitude and longitude come from
the map pin the site already has.

**New table `discovery_locations`**: the places inside an address.

```sql
CREATE TABLE {{SCHEMA}}.discovery_locations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id           uuid NOT NULL REFERENCES {{SCHEMA}}.discovery_sites(id) ON DELETE CASCADE,
  address_id        uuid REFERENCES {{SCHEMA}}.discovery_site_addresses(id) ON DELETE CASCADE, -- null = the site's primary address
  name              text NOT NULL,          -- "Floor 2", "Warehouse", "Main lobby"
  live_location_id  text,                    -- set when matched to, or created in, Teams
  sort_order        integer NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now()
);
```

Every address also has an implicit **"Whole building"** place, which is Teams' default location for that
address; it needs no row.

**Links to a place** (all nullable `uuid` columns, with the meaning "this address's whole building" when an
address but no place is picked):

- `discovery_network.location_id`, `discovery_network.address_id`: where this subnet is.
- `build_users`, `build_caps`, `build_resource_accounts`: `emergency_address_id` + `emergency_location_id`,
  replacing the free-text `location_id`. Existing values: a value that is the id of a live emergency location in
  Discovery is mapped to it; anything else is cleared and listed on the site's change log so nothing disappears
  silently.
- New table `discovery_wireless_access_points` (BSSID, description, place) and, later, switches and ports, for
  sites that need finer matching than a subnet.

Each site gets a **default place** (the primary address, whole building), so a user doesn't need one picked by
hand unless they sit somewhere else.

**The site's E911 switch and the site contact's confirmation** (on `discovery_sites`, migration in C0):
`e911_enabled boolean` (null = automatic: on when the site's country is the US, off otherwise; true/false = set
on Tenancy > Sites), `e911_address_confirmed_by uuid`, `e911_address_confirmed_at timestamptz` and
`e911_address_confirmed_text text` (the address as it read when confirmed). Changing the address or any of its
structured fields clears the confirmation, and the site's change log says so, so a confirmation always matches
what's there now.

**Notification requirements** (Site Data, C0): `discovery_sites.e911_notification jsonb`: mode (notification
only, conference muted, conference unmuted, or none), the people (site users or typed addresses, at most 50 people
and 10 entries in all, as Teams allows), a dial-out number, and a free-text note. These are the requirement in
the customer's words; Design & Build turns them into the policy.

**New table `build_emergency_calling_policies`** (C2): `site_id`, `name` (default "E911-<site code>"),
`description`, `notification_mode`, `notification_group text[]`, `dial_out_number`, `external_location_lookup
boolean`, `disclaimer`, `extended_notifications jsonb` (per dial string: 911, 933), `discovery_sites` link, and
the usual timestamps; filled from the site's notification requirements with one click, then editable. Matched to
a live `TeamsEmergencyCallingPolicy` by name, like Shared Calling policies.

**Planned policies** (C2): a user's or common area phone's policy choice can name a policy Design & Build will
create, stored as `planned:<kind>:<build row id>` beside the existing tenant policy ids. Deployment creates the
policy before the grants that need it; once Discovery finds it in Teams, the choice is moved to the live policy's
id. The picker lists planned ones with "(planned)". It works for every policy Voxshift designs: emergency calling
policies first, Shared Calling policies with the same change.

## 3a. Collect in Site Data, process in Design & Build (1.3)

**Site Data holds the customer's raw information only.** No structured address fields, no Teams ids and no "In
Teams" column there. What the customer types is kept as typed:

| Item | What Site Data asks for | Table |
|---|---|---|
| Civic address | the address as one block of text, plus the confirmation tick (section 3) | existing `discovery_sites` / `discovery_site_addresses` |
| Places | a name per place ("Floor 2", "Warehouse") and which address it's in | `discovery_locations` (section 3, without `live_location_id`) |
| Internal subnets | network and mask, description, place | existing `discovery_network` |
| Wi-Fi access points | BSSID (a `*` wildcard allowed at the end), description, place | new `discovery_wireless_access_points` |
| Switches | chassis ID (MAC address), description, place | new `discovery_switches` |
| Switch ports | switch, port ID, description, place | new `discovery_switch_ports` |
| Trusted IP addresses | the site's external IP addresses or ranges, as seen from the internet | new `discovery_trusted_ips` |
| Network site | a name for the site's network and the subnets in it | new `discovery_network_sites` |

**What each site is asked for**: a new setting per site, `discovery_sites.e911_requested jsonb`, one entry per item
above: `required`, `optional` or `not_asked`. Site Data shows only the items that aren't `not_asked`, marks the
required ones, and the site's progress counts a required item as missing until it has something in it. The address
and its confirmation are always required when E911 is on for the site.

**Where it's set**: **Tenancy > Sites**, next to the site's E911 switch (agreed 1 December). It has to be set before the
customer starts on Site Data, and Design & Build usually starts later. Design & Build shows it read-only, with
a link to change it. Defaults when E911 is switched on:

| Site's numbers | Required | Optional | Not asked |
|---|---|---|---|
| Calling Plan or Operator Connect only | address, places | internal subnets, Wi-Fi access points, trusted IPs | switches, switch ports, network site |
| Direct Routing (dynamic emergency calling) | address, places, internal subnets, trusted IPs | Wi-Fi access points, switches, switch ports | network site |

Network sites are collected only when someone asks for them. Using them in Teams (per-site emergency policies)
stays later work (section 7).

**Checked with the feature request** (1 December):

- **ELIN** per place, for Direct Routing sites that use an ELIN gateway: not now. The `elin` columns stay out of
  the Phase C migrations; the SBC/ELIN gateway stays on the handover checklist.
- **who is notified** of an emergency call: already in section 3, notification requirements.
- for each user, **where they usually sit** (a place): no answer, and not needed to start. Design & Build already
  gives each user a place (the Emergency location column, section 5), defaulting to the site's default place.
  Site Data doesn't ask for it unless that changes.

**Design & Build** reads the raw items and does the work:

- splits each address into its structured fields (section 3, now on Design & Build rows, not Site Data);
- matches addresses and places to Teams (section 4);
- links subnets, access points, switches, ports and trusted IPs to the places that will be created;
- flags raw values that won't deploy (a mask that isn't valid, a BSSID in the wrong format, a public IP in the
  subnets list) as validation issues, with Site Data left as the customer typed it.

## 3b. Emergency call routing policy, one per country (1.4)

Direct Routing only: Calling Plan and Operator Connect numbers don't use it. It tells Teams which dial strings are
emergency numbers and which PSTN usage (and so which SBC route) carries them. The answer on the feature request:
in scope, and usually one per country, so Site Data asks for nothing new.

- **Design & Build > Emergency calling** gains a **Routing (Direct Routing)** part, per customer rather than per
  site: one row per country that has a Direct Routing site with E911 on. New table
  `build_emergency_call_routing_policies` (customer, country ISO alpha-2, name defaulting to `ECRP-<country>`, the
  emergency numbers, `allow_enhanced_emergency_services`, description).
- **Emergency numbers**: each is a dial string, an optional dial mask and a PSTN usage
  (`New-CsTeamsEmergencyNumber -EmergencyDialString -EmergencyDialMask -OnlinePSTNUsage`). Voxshift fills the dial
  strings from a built-in list by country (US and Canada 911 and the 933 test number; the UK 999 and 112; the EU
  112; others added as needed, each checked before use), editable. The **PSTN usage** is picked from the usages
  Discovery reads (`Get-CsOnlinePstnUsage`); an engineer chooses it, since only they know which SBC route
  emergency calls should take. A usage that isn't in Teams is a blocking validation issue: Voxshift doesn't create
  PSTN usages or voice routes here.
- **Enhanced emergency services** (`-AllowEnhancedEmergencyServices`): on when any site in that country collects
  subnets, access points, switches or ports (dynamic emergency calling).
- **Matched to Teams by name**, like the emergency calling policy: "In Teams", "Will be created", or the
  differences. A policy Voxshift didn't create is never changed without a person choosing to.
- **Given to users**: Direct Routing users and common area phones at a site in that country default to their
  country's policy, through the existing emergency call routing policy picker (`emergency_call_routing_policy`),
  as a planned policy until it exists. Users can still be given another one.
- **Deployment**: `New-`/`Set-CsTeamsEmergencyCallRoutingPolicy` in step 0 of section 6, before any grant that
  names it.

## 4. Matching with Teams (the hard part)

The original plan called this "the trickiest reconciliation in the whole plan". The rules:

1. **Address**: a Site Data address matches a live civic address when country, postal code, house number and
   street name match, ignoring case, spaces and punctuation, and abbreviations (St/Street, Ave/Avenue, N/North).
   One match: it's linked (`live_civic_address_id`), shown as "In Teams" with its validation status. More than
   one: the engineer picks. None: "Will be created".
2. **Place**: within a linked address, a place matches a live location by name, ignoring case and spaces.
3. **Created by Voxshift**: the worker reads `CivicAddressId`, `DefaultLocationId` and `LocationId` from what
   the New- cmdlets return and writes them on the row straight away (as the audio import already does for
   `teams_audio_file_id`), so the steps after it in the same run can use them and a re-run doesn't create a
   second copy.
4. **Never edited behind someone's back**: Voxshift doesn't change or delete an address it didn't create. If the
   Site Data address differs from the linked live one, it's shown as a difference. Teams can't edit a validated
   address, so the choices are "Keep Teams' version" or (for an address Voxshift created that isn't validated
   yet, in a country Teams allows) "Update in Teams". Anything else is an engineer's job in Teams admin center.
5. **Validation is a gate, not a step Voxshift can do.** A place can only be used for a number or a network
   identifier once Discovery reads its address as `Validated`. Until then the rows that need it show "Waiting for
   the address to be validated in Teams admin center", with a link to it, and the deployment leaves those
   location steps out (the rest of the row still deploys). Two ways to get there, decided after the C3 test:
   - Voxshift creates the address in Teams, the engineer opens it in Teams admin center and validates it with
     the map search, and the next Discovery sync opens the gate.
   - Or the engineer creates the address in Teams admin center with the map search (validated straight away) and
     Voxshift only matches it (rule 1) and creates the places, links and number locations.

   The C3 test also checks whether an address Voxshift creates with a latitude and longitude comes back validated
   on its own in the US; if it does, the gate opens without anyone doing anything.

## 5. Screens

- **Tenancy > Sites**: an "E911" column and switch per site: "Automatic (on, US site)", "Automatic (off)", "On",
  "Off". Where it's off, Site Data's E911 card says so and asks for nothing, and Design & Build doesn't check E911 for
  the site. (1.5: the Network tab itself stays, as its subnets are also used for media routing.)
- **Site Data > Network (E911)**, now **E911**: three parts.
  - **Address**: the address (structured, from C1) with **"I confirm this is the site's civic address"**, ticked by
    the site contact (or anyone who can edit the site), showing who confirmed it and when. Cleared if the address
    changes.
  - **Notifications**: tiles for "Notify only", "Conference them in, muted", "Conference them in, able to speak",
    "Don't notify"; the people to notify (picked from the site's users or typed, up to 50); an optional number to
    dial out to.
  - **Subnets**, as today, with the place column from C1.
- **Site Data > Emergency locations** (new tab, next to Network (E911)): each address as typed, with its places
  under it, and the other items the site is asked for (section 3a), required ones marked. Raw information only
  (1.3): the structured fields, validation state and "In Teams" are in Design & Build.
- **Tenancy > Sites**: beside the E911 switch, "What to ask this site for" (section 3a), with the defaults.
- **Site Data > Network (E911)**: a "Place" column on each subnet. A new **Wi-Fi access points** list.
- **Design & Build > Emergency calling** (new tab, C2): the site's emergency calling policy, made from the site's
  notification requirements with one click and editable (mode, who is notified, dial-out number, remote
  address lookup, disclaimer, separate settings for 911 and 933). "In Teams" or "Will be created", and the
  differences when it's in Teams already. Users' and common area phones' emergency calling policy defaults to it.
  Below it, for Direct Routing, the country's emergency call routing policy (section 3b): emergency numbers, PSTN
  usage, enhanced emergency services.
- **Design & Build**: an "Emergency location" column on Users, Common area phones and Resource accounts (a
  dropdown of the site's places, defaulting to the site's default). Validation:
  - a Calling Plan number with no place, or a resource account in a Shared Calling policy with no place (error,
    blocks that row);
  - a common area phone with no place (warning);
  - a place whose address is missing a field its country needs (section 1), or is in a different country from the
    number (error);
  - a Direct Routing site with no internal subnets linked to places (warning: dynamic emergency calling won't
    give a location);
  - an address that's not validated in Teams (warning).
- **Deployment**: new "Emergency locations" section in the plan, before users. What-If shows each address and
  place to create, each subnet/access point to map, and each number getting a location.
- **Handover pack**: an Emergency calling section filled from all of the above, plus the SBC/ERS checklist.

## 6. Deployment order

0. `New-CsTeamsEmergencyCallingPolicy` (or `Set-` when it's in Teams and differs) for the site's policy, and
   `New-CsTeamsEmergencyCallRoutingPolicy` (or `Set-`) for the country's routing policy on Direct Routing (section
   3b), before any grant that names them (C3).
1. `New-CsOnlineLisCivicAddress` for each address that's used and not in Teams (captures `CivicAddressId`,
   `DefaultLocationId`).
2. `New-CsOnlineLisLocation` for each place that's used and not in Teams (captures `LocationId`).
3. `Set-CsOnlineLisSubnet` / `Set-CsOnlineLisWirelessAccessPoint` for each mapped network identifier.
   `New-CsTenantTrustedIPAddress` for each external subnet.
4. The existing user, common area phone and resource account steps, now with `-LocationId` on
   `Set-CsPhoneNumberAssignment` for any number that has a place. When the number is already right in Teams but
   its location isn't, a location-only `Set-CsPhoneNumberAssignment -TelephoneNumber -LocationId` instead of a
   reassignment. Steps 3 and 4 only for places whose address is validated (section 4.5).

**Rollback**: puts each number's previous location back with the location-only form (today rollback says it
can't), or `'null'` where it had none (Direct Routing and Operator Connect). Removes the subnets, access points
and trusted IPs a deployment added, then the places, then the addresses it created, only if no number in Teams
still uses them; otherwise it says what's left. **Verify** after a deploy
and **drift** after each Discovery sync compare the same objects (Discovery starts reading LIS subnets, access
points and trusted IPs in chunk C4).

## 7. Build chunks

Revised in 1.2: C0 is new and comes first; C2 and C3 gain the emergency calling policy and planned policies.
1.4: C2 and C3 also gain the emergency call routing policy per country (section 3b).

| Chunk | What ships | Live check |
|---|---|---|
| **C0 - Site switch, what to ask, confirmation, notifications** | Migration (`e911_enabled`, `e911_requested`, the confirmation columns, `e911_notification`). Tenancy > Sites E911 switch (automatic for US sites) and "What to ask this site for" (section 3a). Site Data E911 tab: address confirmation with who and when, cleared when the address changes; notification requirements. Nothing changes in Teams. | A US site shows E911 without anyone switching it on; a UK site doesn't until switched on; a site contact confirms the address, and editing the address clears it. |
| **C1 - Collect in Site Data** | Migration (`discovery_locations`, place on subnets, the new raw tables in section 3a). Site Data Emergency locations tab showing only what the site is asked for, required items counted in the site's progress. Raw information only. | A site asked for places and subnets shows those and nothing else; leaving a required one empty shows in the site's progress. |
| **C1b - Process in Design & Build** | Structured address fields on Design & Build rows, "Split this address". Discovery matching to live civic addresses/locations (section 4.1-4.2), shown read-only. Validation issues for raw values that won't deploy. | A US site: addresses split correctly, an address that exists in Teams shows "In Teams". |
| **C2 - Design & Build** | Emergency calling tab: `build_emergency_calling_policies`, made from the site's notification requirements, matched to Teams by name; `build_emergency_call_routing_policies`, one per country for Direct Routing, with the PSTN usage picked from Discovery (section 3b). Planned policies selectable for users and common area phones ("(planned)"), for emergency calling and Shared Calling policies. Emergency location column on users, CAPs and resource accounts; default place per site; migration of the old free-text `location_id`; the validation rules in section 5, including the validation gate (section 4.5). No deployment yet. | A site's policy made from its notifications; a US routing policy with 911 and 933 on an existing PSTN usage; a user given them while they're planned; Calling Plan rows and Shared Calling resource accounts without a place show the error; other Direct Routing rows don't. |
| **C3 - Deploy policy, addresses and number locations** | Planner and worker: steps 0, 1, 2 and 4 of section 6 (the policies created or changed before the grants that name them; a planned choice moved to the live policy once Discovery finds it), id capture, the location-only form, What-If, verify, rollback. Simulated executor sample data. | **Real test tenant** (needed from you): dry run; create one address and one place; see whether the address comes back validated (section 4.5) and validate it in Teams admin center if not; give a number the place; re-run shows no changes; rollback puts the old location back and removes them. For a Calling Plan or Operator Connect number in the US, a test call to 933 reads the address back; for Direct Routing, the ERS provider's test service. |
| **C4 - Dynamic emergency calling** | Wi-Fi access points list; step 3 of section 6; Discovery reads `Get-CsOnlineLisSubnet`, `-WirelessAccessPoint`, `-Switch`, `-Port`, `Get-CsTenantTrustedIPAddress`; drift. | Test tenant: a subnet appears under Networks & locations in Teams admin center against the right place. |
| **C5 - Handover and docs** | Handover pack Emergency calling section and SBC/ERS checklist; `docs/DATA-MODEL.md`, `docs/DEPLOYMENT.md` (also fix the out-of-date AA/CQ statement), `docs/DISCOVERY.md`. | Generate a handover for a US site. |
| Later (not in Phase C) | Network sites with per-site emergency policies (`New-CsTenantNetworkSite`), switches and ports, bulk import of access points from CSV. | |

Tests in every chunk: database tests for the migrations and matching (`tests/db`), planner unit tests in
`packages/shared` (exact cmdlet text checked against Microsoft Learn), and the simulated executor for an
end-to-end run.

## 8. Risks

- **Real emergency calls depend on this.** A wrong address sends emergency services to the wrong place. So:
  Voxshift never edits an address it didn't create, every created address is shown for review in What-If, and
  the handover states where each number's location came from.
- **Address validation** (section 4.5) is likely to mean a manual step in Teams admin center for each new address.
  Found out in C3. If it does, Voxshift's job for addresses shrinks to matching and reminding; places, network
  links and number locations are still automated.
- **Shared Calling and network sites**: if a tenant has Shared Calling on Calling Plan or Operator Connect numbers
  as well as Direct Routing, emergency call routing policies can't be given to network sites. Matters for the
  later network-sites work, not for Phase C.
- **Four-hour delay** before clients see network changes: verify checks Teams' configuration, not a client.
- **Old free-text location ids** on resource accounts: mapped where they match, otherwise cleared and listed.

## 9. Checked against Microsoft Learn

Checked 2 November 2026. What changed in the plan as a result (version 1.0 to 1.1):

| Claim in 1.0 | What Learn says | Change |
|---|---|---|
| Number locations aren't used for Direct Routing | A Direct Routing number can have an emergency location (Teams admin center and `Set-CsPhoneNumberAssignment` both allow it). It's the last fallback after a dynamic location. A Shared Calling resource account's number **must** have one, whatever its type. | Location picker allowed on every number; required for Calling Plan and Shared Calling. |
| Calling Plan and Operator Connect both need one | Calling Plan needs one (US and Canada at assignment). For Operator Connect it depends on what the operator allows on the number. | Operator Connect without a place is not an error. |
| "Validation may be needed" (open question) | An address must be validated before a number or network identifier can use it. PowerShell-created addresses come back NotValidated; the validation parameters are Microsoft-internal. | New section 4.5: validation is a gate read from Discovery. |
| "Update in Teams" with `Set-CsOnlineLisCivicAddress` | Only addresses that aren't validated, and only in some countries. A validated address must be deleted and created again. | Update offered only in that case. |
| Rollback can't put a number's location back | `Set-CsPhoneNumberAssignment -TelephoneNumber -LocationId` changes only the location; `'null'` removes it for Direct Routing and Operator Connect. | Rollback restores locations. Planner also uses this form when only the location differs. |
| Address fields | Calling Plan requires house number, street, city, postal code, latitude, longitude, company name; state in the US and Canada; tax ID in some European countries; address must match the area code in six European countries; same country as its numbers. | Added to validation. |
| Network identifiers | Need a validated address with a geo code that isn't more than a couple of years old. Wi-Fi BSSIDs can end in a `*` wildcard (last one or two characters). Client matching order is Wi-Fi, switch/port, switch, subnet. Trusted IPs are only needed for subnet matching. | Added to section 1 and C4. |

Unchanged and confirmed: `New-CsOnlineLisCivicAddress` (latitude and longitude required except Australia and
Japan; returns `CivicAddressId` and `DefaultLocationId`), `New-CsOnlineLisLocation -Location -CivicAddressId
[-Elin]`, `Set-CsOnlineLisSubnet -Subnet -LocationId [-Description]` (network ID, not host address),
`Remove-CsOnlineLisLocation`/`-CivicAddress` (only when unused), the four-hour delay, and that the SBC's PIDF/LO
setting and the ERS provider or ELIN gateway are outside Teams configuration that Voxshift deploys.

Checked again 11 November 2026 for version 1.2: New-CsTeamsEmergencyCallingPolicy (notification mode, group of at
most 10 addresses and 50 people, dial-out number that can't be unmuted, external location lookup, disclaimer up to 350
characters, extended notifications per dial string) and New-CsTeamsEmergencyCallRoutingPolicy / New-CsTeamsEmergencyNumber
(emergency numbers with a dial string, masks and an existing PSTN usage; Direct Routing only).

Sources: Microsoft Learn pages for New-CsTeamsEmergencyCallingPolicy, New-CsTeamsEmergencyCallRoutingPolicy, New-CsTeamsEmergencyNumber, New-CsOnlineLisCivicAddress, New-/Set-/Remove-CsOnlineLisLocation,
Set-/Remove-CsOnlineLisCivicAddress, Set-CsOnlineLisSubnet, Set-CsOnlineLisWirelessAccessPoint,
Set-CsPhoneNumberAssignment; "Plan and configure dynamic emergency calling"; "Manage emergency calling";
"Manage emergency locations for your organization"; "Emergency calling considerations for Microsoft Calling
Plans"; "Considerations for Direct Routing"; "Emergency addresses for remote locations"; "Configure Shared Calling".

## 10. Questions to settle first

Answered on 24 November and 1 December (section 0): Site Data collects and Design & Build processes; one emergency
calling policy per site; several deployment steps for validation are fine; the emergency call routing policy is
in scope, one per country; "what to ask this site for" is set on Tenancy > Sites; no ELIN for now. Still open:

1. **A real test tenant** for C3: needed to find out how address validation behaves and to test a 933 call. C0 to
   C2 change nothing in Teams and can be built without it.

## Build log

**C0 - site switch, what to ask, confirmation, notifications** (1 December 2026). Tenant migration `0104_e911_site_settings`
adds `e911_enabled`, `e911_requested` (only the choices that differ from the defaults, so a site that keeps them follows
a later change of licensing model), the `e911_address_confirmed_*` columns and `e911_notification` to `discovery_sites`.
The rules are in `packages/shared/src/e911.ts`: automatic is on when the site's country reads as the US
(`countryToIso`); the defaults follow the Overview's licensing model (Direct Routing or Mixed get the Direct Routing
list); the confirmed address is the main address plus each additional address, compared ignoring spacing and case.
Tenancy > Sites has an E911 column and, on the edit form, the switch and one select per item. Site Data's tab is now
"Network & E911", with an E911 card: the address with the confirmation tick (who and when; cleared, with an entry
in the site's change list, when a site edit changes the address), and who is notified (mode, at most 10 people or
groups, an optional dial-out number, a note). New routes `PUT sites/:siteId/e911/confirmation` and
`PUT sites/:siteId/e911/notification` (`discovery:write`, a site contact only for their own sites; refused while
E911 is off). Nothing changes in Teams. Not in C0: counting required items in the site's progress (C1, when there
is something to collect) and Design & Build's read-only view of what's asked (C1b). Tests:
`packages/shared/src/e911.test.ts`, `tests/db/src/data-collection/site-e911.db.test.ts`.

**C1 - collect in Site Data** (1 December 2026). Tenant migration `0105_e911_collect` adds `discovery_locations`
(places: name, address, description), `address_id`/`place_id` on `discovery_network`, and the raw lists
`discovery_wireless_access_points`, `discovery_switches`, `discovery_switch_ports`, `discovery_trusted_ips` and
`discovery_network_sites`, all as typed. Where something is, is one picker value (`e911PlaceRef` in
`packages/shared/src/e911.ts`): `main` (the main address, whole building), `address:<id>` (another address, whole
building) or a place's id; a place brings its own address. Routes: `GET/POST e911/:kind`, `PATCH/DELETE
e911/:kind/:id` and `GET sites/:siteId/e911/places` (the picker's choices), in `data-collection.e911.controller.ts`
(`E911CollectService`); a site contact only for their own sites; nothing can be added while E911 is off or for an item
the site isn't asked for (editing and removing stay allowed). Changes after submission go in the site's change list
as "E911: <item>". Site Data's new **Emergency locations** tab lists what the site is asked for with counts and
"Still needed", the address and its confirmation, and one list per asked item. What's still needed (`e911Missing`:
the address, its confirmation, each required item with nothing in it) is on the site summary and in the home-page
progress as a Site Data blocker ("E911 still needs ..."), which also marks a finished Site Data stage as needing
attention. `saveAddresses` now updates additional addresses in place (matched by id, or by the same text). Nothing
changes in Teams. Tests: `packages/shared/src/e911.test.ts`, `tests/db/src/data-collection/site-e911-collect.db.test.ts`.

**C1b - process in Design & Build** (1 December 2026). Tenant migration `0106_e911_build_addresses` adds
`build_e911_addresses`: one row per site address (main or additional) once an engineer splits or saves it, holding the
civic address fields, the Site Data text it was split from, and `live_link`. The rules are in
`packages/shared/src/e911-process.ts`: `splitE911Address` (house number and suffix, directions, street suffix in USPS
spelling, city, state, postal code, a country at the end; unit and suite parts left out, as Teams has places for them),
`e911AddressMissing` (company name, house number, street, city, postal code, a two-letter country, the state in the US,
Canada, Israel and Italy, and the map pin except in Australia and Japan), `sameCivicAddress` (section 4.1: country,
postal code with a US ZIP+4 read as the ZIP, house number, and the street compared as a whole ignoring case, punctuation
and abbreviations), `samePlaceName` (section 4.2), and the checks on collected values (BSSID with a `*` only at the end,
chassis ID, internal subnet: a valid address and mask, not a host address, not a public one; trusted IP: valid, not a
private one; network site subnets written as address/mask). Design & Build > **Emergency locations** (only while E911 is
on) shows what Site Data collected with counts and problems, each address as Site Data has it, its fields (proposed until
split, editable after), the map pin, what Teams would still need, how it stands against Teams ("In Teams" with its
validation status and any differences, "Choose which one" when several match, "Will be created"), and its places ("In
Teams" or "Will be created"). Routes `GET sites/:siteId/e911`, `POST sites/:siteId/e911/addresses/:ref/split`, `PATCH
sites/:siteId/e911/addresses/:ref` (`build:read` / `build:write`; `ref` is `main` or an additional address's id). The
Validation issues tab gains an **Emergency locations** sheet (codes `e911_address` and `e911_value`): an address not
split yet, changed in Site Data since, with several matches, not validated in Teams, or different from Teams (warnings),
an address to be created with fields missing (blocks), and each collected value that won't deploy (blocks) or looks wrong
(warning). They go into the issues email and the handover pack like the others. Nothing changes in Teams. Tests:
`packages/shared/src/e911-process.test.ts`, `tests/db/src/build/build-e911.db.test.ts`.

**C2 - Design & Build policies and locations** (1 December 2026). Tenant migration `0107_e911_policies` adds
`build_emergency_calling_policies` (one per site: name, mode, who is notified, dial-out number, remote address lookup,
disclaimer, `quiet_test_calls`), `build_emergency_call_routing_policies` (one per country: name, `emergency_numbers` as
`[{dial_string, dial_mask, pstn_usage}]`, enhanced emergency services) and `emergency_place` on `build_users`,
`build_caps` and `build_resource_accounts`. The rules are in `packages/shared/src/e911-policies.ts`. Design & Build >
**Emergency calling** (only while E911 is on): the site's policy, made from its notification requirements with one click,
and the countries with a Direct Routing site that need a routing policy ("Add for US" proposes 911 and 933, the UK 999 and
112, the EU 112, and so on), each matched to Teams by name ("In Teams", "Differs from Teams: ...", "Will be created"); the
PSTN usage is picked from the ones Discovery read. **Planned policies**: a policy choice can be
`planned:<emergency_calling|emergency_call_routing|shared_calling>:<row id>`; the pickers list them as "(planned)" until one
of the same name is in Teams; `resolveLivePolicyNames` and row validation read them from their Design & Build row, so a
deployment grants the planned policy under its current name and validation doesn't call it unknown; renaming one renames
it on the rows, and deleting one takes it off them. Users, common area phones and resource accounts get an **Emergency
location** column and picker. Validation issues: a Calling Plan number, or a resource account a Shared Calling policy
uses, with no location (blocks); a common area phone with none, a location that's gone, an old location id Discovery
doesn't know (warnings); no emergency calling policy, a dial-out number with "Notify only", no routing policy for a Direct
Routing site's country, no internal subnets at a Direct Routing site (warnings); a routing policy with no numbers or a PSTN
usage not in Teams (blocks). Routes under `t/:tenantId/build`: `emergency-calling-policies` and
`emergency-call-routing-policies` (list, add, edit, delete, `/:id/give`), `emergency-call-routing-policies/pstn-usages`,
`planned-policies?siteId=`. Nothing changes in Teams. Tests: `packages/shared/src/e911-policies.test.ts`,
`tests/db/src/build/build-e911-policies.db.test.ts`.

**C3 - deploy policies, addresses and number locations** (1 December 2026, simulated Teams only; the live check needs a
test tenant). Tenant migration `0108_e911_deploy` adds `live_civic_address_id`/`live_default_location_id` to
`build_e911_addresses` and the table `build_e911_places`. A new deployment sheet, `emergency`, runs first
(`planE911SiteCalls` in `packages/db/src/e911-deploy.ts`, planners in `packages/shared/src/e911-deploy.ts`):
`New-`/`Set-CsTeamsEmergencyCallingPolicy` (the 933 setting built in the session with
`New-CsTeamsEmergencyCallingExtendedNotification`), `New-`/`Set-CsTeamsEmergencyCallRoutingPolicy` (each number built with
`New-CsTeamsEmergencyNumber`; left out with a reason while its PSTN usage isn't in Teams), `New-CsOnlineLisCivicAddress` for
each split address that isn't in Teams and has every field it needs, and `New-CsOnlineLisLocation` for each place that
isn't. Nothing is changed where Teams already has the same. The worker reads back `CivicAddressId`/`DefaultLocationId`
and `LocationId`, keeps them on the rows and on the change (for rollback), and a re-run doesn't create a second copy.
Users, common area phones and resource accounts: `Set-CsPhoneNumberAssignment` gains `-LocationId` when the number is
assigned, or the location-only form when only the location differs (`e911RowLocations`, with the validation gate from
section 4.5). Before each such call the number's previous location is recorded. Rollback restores it, or removes what the
run created. After each Discovery sync, rows given a planned policy move to the live one of the same name
(`promotePlannedPolicies`). Design & Build shows an address a deployment created as "Created, waiting for validation".
The What-If preview and the change document list the emergency step first. Drift for E911 is C4. Tests:
`packages/shared/src/e911-deploy.test.ts`, `tests/db/src/deployment/e911-deploy.db.test.ts`.

**C4 - dynamic emergency calling** (1 December 2026, simulated Teams only). Discovery reads `Get-CsOnlineLisSubnet`,
`Get-CsOnlineLisWirelessAccessPoint`, `Get-CsOnlineLisSwitch`, `Get-CsOnlineLisPort` and `Get-CsTenantTrustedIPAddress`
into `tenant_objects` (`lis_subnet`, `lis_wireless_access_point`, `lis_switch`, `lis_port` keyed `<chassis>|<port>`,
`trusted_ip`), shown on Discovery's Emergency tab. The deployment's emergency step gains step 3 (`planNetworkSteps` in
`packages/db/src/e911-deploy.ts`, planners `planNetworkIdentifier` / `planTrustedIp`): `Set-CsOnlineLisSubnet` (the subnet's
network ID), `Set-CsOnlineLisWirelessAccessPoint` (BSSID with hyphens, upper case), `Set-CsOnlineLisSwitch`,
`Set-CsOnlineLisPort`, each to its place's LocationId, and `New-CsTenantTrustedIPAddress` for each trusted IP Teams
doesn't have. Only for a place whose address Discovery reads as validated; nothing when Teams already has the identifier at
that place; a value that won't deploy is left out with its reason. What each identifier pointed at before is recorded, and
rollback puts it back (or removes it, and removes a trusted IP the run added). Drift includes the emergency step (each
step's row gives its last edit). Tests: `packages/shared/src/e911-deploy.test.ts`, `tests/db/src/deployment/e911-network.db.test.ts`.

**C5 - handover and docs** (1 December 2026). The handover pack gains an **Emergency Calling (E911)** section
(`apps/api/src/modules/handover/handover-e911.ts`), for each site with E911 on: its addresses as sent to Teams with their
state and places; its emergency calling policy (and, for Direct Routing, its country's routing policy, numbers and PSTN
usage); each number's emergency location, where it came from (the site's default, chosen in Design & Build, kept from
Teams, or none) and whether Teams has it; the dynamic emergency calling items (collected, in Teams as designed, still to
deploy, left out and why); and the checklist of what Voxshift doesn't set up (the SBC's PIDF-LO setting, the ERS provider
or ELIN gateway, validating addresses, a test call, the four-hour delay). `docs/DEPLOYMENT.md` gives the new run order
and rollback, and no longer says call settings and auto attendant menus aren't deployed; `docs/DISCOVERY.md` lists the new
object types; `docs/DATA-MODEL.md` has every new table and column. Test: `tests/db/src/handover/handover-e911.db.test.ts`.

**Still to do:** the live checks for C3 and C4 need a real test tenant (section 10). Later, outside Phase C: network sites
with their own emergency policies, switches identified by interface name, bulk import of access points.
