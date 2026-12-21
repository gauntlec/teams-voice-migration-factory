# Discovery — live customer-tenant inventory

**Who:** SUPER_ADMIN and ENGINEER only (`tenantdiscovery:read` / `tenantdiscovery:run`).
**Where:** Migration → **Discovery** (`/discovery`), per customer.
**What:** a point-in-time snapshot of the customer's live Microsoft Teams tenant —
every user with their Teams voice state and licence-derived features, resource
accounts, phone numbers, **every voice policy definition**, PSTN routing,
emergency locations and the network items emergency calling uses, auto attendants, call queues and schedules — stored in
Voxshift so Site Data, Design & Build and Deployment can reference reality.

## How a run works

1. **Connect.** The engineer clicks *Connect to customer tenant*. The API inserts a
   `connections` row (the same table Deployment uses) and queues `connection.start`.
   The worker starts a `pwsh` child running the **MicrosoftTeams PowerShell module**
   and calls `Connect-MicrosoftTeams -UseDeviceAuthentication`. The device code is
   written to the row; the page shows it with the sign-in link.
2. The engineer signs in at `microsoft.com/devicelogin` with a **Teams Administrator**
   account for that customer. No custom Entra app or admin consent is needed — the
   module uses Microsoft's first-party app. The row flips to `active` with the UPN.
3. **Run discovery.** The API inserts a `tenant_discovery_runs` row and queues
   `tenant_discovery.run`. The worker walks the steps below, upserting objects as it
   goes and updating `progress` (`{step, completed[], counts{}, changed{}, errors[]}`),
   which the page polls every 3 s.
4. Objects a **fully** successful step no longer returned are tombstoned
   (`removed_at`), kept for history and hidden by default. Each cmdlet in a step
   runs on its own: one that fails (e.g. a policy type the tenant doesn't have)
   is recorded in `progress.errors` and the step's other cmdlets still run, but
   a step with any failed cmdlet - or any failed user bucket - tombstones
   nothing, because part of its data was never seen. Only a lost sign-in fails
   the run; anything else that throws marks the run `failed` rather than
   leaving it `running` (which would block new runs until the worker restarted).
5. Sessions expire after `TEAMS_SESSION_TTL_MINUTES` idle (default 240) or when the
   worker restarts — tokens only ever live inside the pwsh process.

### Who may use a session

A `connections` row belongs to the engineer who signed it in (`started_by`).
Only that engineer, or a `SUPER_ADMIN`, can run a sync on it — any other
engineer gets a 403 and must start their own connection. The Discovery page
reflects this: a normal engineer only ever sees their own live session; a
`SUPER_ADMIN` sees an **Active sessions** list of every connected engineer
(name, signed-in-as UPN, age) and picks which session a run uses. A
`SUPER_ADMIN` running on someone else's session is recorded in the audit log
(`sessionOwnerId`, `ranAs`). See `docs/SECURITY.md`.

### Selective sync

A run can cover **part** of the tenant. The *Sync part of the tenant* control on
the connection card offers the eight steps as checkboxes; a step with more than
one object type (voice routing, emergency, voice apps) expands to tick individual
types (e.g. just call queues). The selection is sent as `scopeTypes` on
`POST runs` and stored as `tenant_discovery_runs.scope_types` (`NULL` = a full
run). The worker filters `STEP_CMDLETS` to the requested types, runs only those
steps, and **only tombstones within the covered types** — a "users only" run
never touches policies. Useful on large tenants to refresh one area quickly.

### Validate checks (targeted runs)

Design & Build's **Validate against tenant** also starts a run
(`TenantDiscoveryService.startTargetedUserRun`): a users-only lookup of up to 50
specific UPNs that had no stored `tenant_users` match. The worker
(`runTargetedUserSync`) upserts just those users, never tombstones anything and
sends no completion email. These rows have `kind = 'targeted'` (real syncs are
`'sync'`, the default) so they don't masquerade as a partial "users" sync:
`GET summary`'s `lastRun` (the **Latest discovery run** card) ignores them, and
the Changes tab labels them **Validate check** and defaults to the newest real
sync. The "a run is already in flight" guards (`POST runs`, purge, the next
Validate check) still count both kinds — a Validate check holds the same pwsh
session. A Validate check that finds a user changed records a version row like
any sync (run id = the check), so the change shows in the user's history and on
the Changes tab rather than being silently absorbed.

### One run at a time

Tenant migration 0045 adds a partial unique index
(`idx_tenant_discovery_runs_one_in_flight`) so only one run - sync or Validate
check - can be `queued`/`running` per customer. The API's "already running"
check alone left a gap between checking and inserting. A second start gets
"A discovery is already running"; a Validate check falls back to its DB-only
result. If the API can't hand a new run to the queue (Redis down), it marks
the run `failed` instead of leaving a `queued` row that would block every
later run, Validate check and purge.

A run that dies unexpectedly (anything past the per-step handling) is marked
`failed` and its starter gets the usual completion email with outcome
"failed" - once, and never for a Validate check. A step that fails part-way
still writes the history rows for the objects it had already stored.

### Version history

`upsertObject` compares each incoming record against the stored one (order-
independent JSON). When the data (or display name) actually changed it writes a
`tenant_object_versions` row: `change_kind` (`added` / `updated` / `removed` /
`readded`), `changed_fields` (the top-level `data` keys that differ) and the full
`before` / `after`. `tenant_objects.content_changed_at` tracks when the data last
changed (vs `discovered_at` = last seen). The run's `progress.changed` /
`summary.changed` tally the four kinds.

Seen in the UI three ways: **counts on the Latest run card** (`+N added · N
changed · N removed`), a **Changes tab** (pick any past run, sort and filter by type, name, change or the
fields that changed, see before/after per item), and a **History** button on every item (users, policies,
numbers, …) showing that item's timeline.

| Step | Cmdlets | Stored as (`object_type`) |
|---|---|---|
| tenant | `Get-CsTenant` | `tenant` |
| users | `Get-CsOnlineUser` (all account types, paged 500) | `user` → also `tenant_users` |
| resource_accounts | `Get-CsOnlineApplicationInstance` | `resource_account` |
| numbers | `Get-CsPhoneNumberAssignment` (paged) | `phone_number` |
| policies | `Get-Cs<Type>` for each of `TENANT_POLICY_TYPES` (calling, voice routing, dial plan, emergency calling / routing, voicemail, caller ID, call park, call hold, IP phone, shared calling, voice apps, meeting, messaging, app setup) | `policy` → also `tenant_policies` |
| voice_routing | `Get-CsOnlinePSTNGateway`, `Get-CsOnlinePstnUsage` (one object per usage), `Get-CsOnlineVoiceRoute` | `pstn_gateway`, `pstn_usage`, `voice_route` |
| emergency | `Get-CsOnlineLisLocation`, `Get-CsOnlineLisCivicAddress`, and (E911 C4) `Get-CsOnlineLisSubnet`, `Get-CsOnlineLisWirelessAccessPoint`, `Get-CsOnlineLisSwitch`, `Get-CsOnlineLisPort`, `Get-CsTenantTrustedIPAddress` | `emergency_location`, `civic_address`, `lis_subnet`, `lis_wireless_access_point`, `lis_switch`, `lis_port` (keyed `<chassis>\|<port>`), `trusted_ip`. Design & Build matches addresses and places to them (docs/E911-LOCATIONS.md section 4); the deployment's emergency step diffs against them, and drift uses them |
| voice_apps | `Get-CsAutoAttendant`, `Get-CsCallQueue` (paged 100), `Get-CsOnlineSchedule` | `auto_attendant`, `call_queue`, `schedule` |

The step → cmdlet → key/name mapping is data in
`apps/worker/src/discovery/cmdlets.ts`; adding an object type is one entry there plus
a label in `packages/shared/src/domain.ts`.

## Sorting and filtering the lists

Every Discovery list a person pages through (Users, Resource accounts, Phone numbers, Policies, Voice routing, Emergency,
Voice apps, M365 groups, Changes) sorts and filters on the server, across every page, through the same helper as Site
Data and Design & Build (`apps/api/src/common/list-query.ts`, columns in `discovery-lists.ts` next to the service). How
the headings, filters and chips behave, and which columns each list offers, is in
[DESIGN-AND-BUILD.md](DESIGN-AND-BUILD.md#sorting-and-filtering-lists). The Devices tab and the Licences & costs lists hold
every row and sort and filter in the browser with the same headings. The column headings stay on screen while the rows
scroll.

The call flow dialog (Voice apps > Call flow) is a lookup, not a list a person pages through: it reads only what the diagram
names, in one request (see "Names for a call flow" below).

## Names for a call flow

The Call flow dialog (Voice apps > Call flow) puts names on every box: the auto attendants and call queues a call goes to, the
people, the schedules and the resource account behind a front door. Teams names each of these by its object id, so the dialog
asks for just those ids in one request instead of reading every page of every list (on a 50,000-user customer that was about 250
requests each time a call flow was opened; it is now one, plus the group names a queue already looked up).

`POST /t/:tenantId/tenant-discovery/lookup` (`tenantdiscovery:read`, like every Discovery route; only this customer's data):

| Field | What it does |
|---|---|
| `ids` | Up to 500 object ids. More is refused (400): send them in parts. Each id is tried as a person's Entra object id, an auto attendant's or call queue's Identity, one of a voice app's resource accounts (its `ApplicationInstances`), a schedule id and a resource account's object id. Case does not matter. |
| `from` | A voice app (`tenant_objects.id` of an auto attendant or call queue, removed or not). Every object id in its settings is looked up too. 404 if it is not in Discovery. |
| `follow` | Keep going: look up the ids in the voice apps found, then in the ones those lead to, until nothing new turns up (at most 25 rounds and 20,000 ids; past that `truncated` is true). |

It answers `{autoAttendants, callQueues, schedules, resourceAccounts, users, truncated}`. Removed objects and people are left out, as
the lists leave them out; disabled people are included, so a call flow that still names one shows their UPN. An id that is not found
is simply missing, and the diagram shows it as it always has: a person as `User (1a2b3c4d…)`, a voice app not at all.

The dialog asks with `from` set to the voice app it shows. An auto attendant also sets `follow`, because its diagram follows every
attendant its menus lead to (and draws the queues they reach, and where those queues send calls). A call queue does not: its diagram
only names the people and voice apps in its own settings. The ids are every object id (GUID) in the settings (`liveObjectIdsIn`),
so the lookup returns everything the diagram reads and the diagram comes out the same as when it read every list
(`buildLiveCallFlowGraph` in `packages/shared/src/discovery-lookup.ts`; tested in `tests/db/src/discovery/call-flow-lookup.db.test.ts`).
People are found through an index on `lower(entra_id)` (migration 0114). With 50,000 people the lookup for an attendant, a queue of
150 agents and a second attendant takes a few milliseconds (`LIST_SPEED=1` speed test in `tests/db/src/lists`).

Design & Build's own call flow uses the same lookup. Its diagram is drawn from the design, and needs Discovery only when a menu option
or operator goes to a voice app that is in Teams but not on the site (kept by its Teams id). It sends those ids
(`designLiveVoiceAppIds`: the attendant's own and those of every site attendant it leads to) with `follow`, and makes no Discovery
request when there are none. If the lookup fails, or Discovery doesn't know the voice app, the rest is still drawn and that box says
"Voice app in Teams (1a2b3c4d…)".

## Microsoft 365 groups

With the optional Microsoft Graph sign-in (read-only `Group.Read.All`), every run refreshes the tenant's group list (`tenant_groups`), so Design &
Build can pick a group by name and every screen and document shows a group's name rather than its id. The same run then reads the **members** of
the groups the voice apps use - call queue agent groups and shared voicemail groups, in the design and in what Teams has - (`syncUsedGroupMembers`,
`apps/worker/src/discovery/run.ts`; at most 300 groups and 500 people each). Only people are kept, by name and sign-in address; a nested group
is left out. The call flow diagrams list a queue's groups with their members, and the Service Handover pack's Voicemail Groups section lists
each group's members. A group that couldn't be read (deleted meanwhile, no permission) keeps no members and the rest carry on.

## Why PowerShell, not Graph

Microsoft Graph now has Teams-admin endpoints (`/admin/teams/userConfigurations`,
number management), but they need **our own Entra app with admin-consented
permissions** (`User.Read.All`, `Organization.Read.All`, …) — something a Teams
Administrator cannot grant — and Graph still has **no endpoint for policy
definitions** (the settings inside a calling or voice-routing policy). The
PowerShell module gives everything with the access the engineer already has. Graph
can be layered in later behind the same `TeamsExecutor` if a customer consents.

**No device hardware inventory.** Phones, Teams Rooms, panels and SIP devices
have no `Get-Cs*` cmdlet, and the Graph `/teamwork/devices` API was **retired by
Microsoft (Nov/Dec 2025)** with no replacement (a short-lived attempt to use it
was reverted — commit `93031b6` then reverted). Instead the **Devices tab** shows
*phone endpoints* derived from the snapshot already collected:
`TenantDiscoveryService.listEndpoints()` returns Common Area Phone accounts
(`tenant_users` with an `MCOCAP` service plan) and phone-enabled resource
accounts, with their number and calling / IP-phone policy. `GET
.../tenant-discovery/endpoints`. No second sign-in, no extra step, no new
storage.

## Storage (tenant schema, migrations 0009 + 0010)

- `tenant_discovery_runs` — one row per run (status, progress, summary, error).
  `scope_types` = the object types a partial run covered (`NULL` = full).
  `kind` = `sync` | `targeted` (a Design & Build Validate check; migration 0044).
- `tenant_objects` — **current snapshot**, one row per object (`object_type`,
  `object_key` unique). Raw record in `data` (JSONB, GIN-indexed) plus a generated
  `search` tsvector; `first/last_seen_run_id`, `content_changed_at`, `removed_at`.
- `tenant_object_versions` — one row per **actual change** to an object on a run:
  `change_kind`, `changed_fields[]`, `before`/`after` (JSONB), `run_id`. Denormalised
  `object_type`/`object_key`/`display_name` so the per-run changelog is one scan.
  Cascades with `tenant_objects` on purge.
- `tenant_users` — hot projection of `Get-CsOnlineUser` for lists, lookups and
  autofill: UPN (unique on lower), EV enabled, `line_uri`, `telephone_numbers`,
  `feature_types` (Teams / PhoneSystem / CallingPlan …), `assigned_plans`, usage
  location, department, title, `policies` (name per policy type),
  `effective_policy_assignments`.
- `tenant_policies` — hot projection of policy definitions (`policy_type`,
  `identity`, `name`, `is_global`, `data`). `data` holds only the settings: the
  module's XML-wrapper keys (`Key`, `SchemaId`, `DefaultXml`, `AuthorityId`,
  `XmlRoot`, …) are stripped by the worker (`POLICY_NOISE_KEYS` in
  `apps/worker/src/discovery/run.ts`); the untouched record stays on `tenant_objects`.
- Phone numbers: `Get-CsPhoneNumberAssignment` only returns the assignee's Entra
  object id (`AssignedPstnTargetId`). The worker resolves it against the users and
  resource accounts stored earlier in the same run and adds
  `AssignedTo {upn, displayName, kind}` to the stored record, so the Phone numbers
  tab shows a name rather than a GUID.
- `discovery_users.tenant_user_id` — the Site Data user's link to the real one.

Postgres was chosen over Elasticsearch on purpose: a tenant is thousands of users
and hundreds of policies, and JSONB + GIN + `tsvector` searches that instantly
without a second datastore to run, sync and back up.

## Site Data link

- **Autofill:** on the site *Users* tab, leaving the UPN field calls
  `GET /t/:id/tenant-discovery/users/lookup?upn=` and prefills the display name,
  showing "Found in tenant: +1913… · Enterprise Voice on · Calling policy X" (or that the account is disabled).
- **Link:** `addUser` / `updateUser` set `tenant_user_id` when the UPN matches a
  live tenant user; the Tenant column shows a **Linked** badge, or **Disabled** when the linked account is disabled in
  Microsoft 365 (the Users and Common area phones lists return `tenant_account_enabled`).
- **Bulk import:** Discovery → Users → *Import into Site Data…* creates a
  Site Data user for every discovered (optionally EV-enabled), enabled tenant user
  not yet captured, under a chosen site, and links unlinked matches. For a site
  that has been submitted for review, the import is recorded in the site's changes
  since submission.

## API

`/t/:tenantId/tenant-discovery/…` (all `TenantGuard`):
`POST|GET connections`, `GET connections/:id`,
`POST runs` (`{connectionId, scopeTypes?}`), `GET runs`, `GET runs/:id`,
`GET runs/:id/changes?type=&q=&page=&limit=` (the per-run changelog),
`GET summary`, `GET objects?type=&q=&page=&limit=`, `GET objects/:id`,
`GET objects/:id/versions` (an object's change timeline),
`GET users?q=` (leaves disabled accounts out unless `includeDisabled=true`: every picker uses the default, Discovery's own Users
tab asks for them), `GET users/lookup?upn=`, `GET policies?policyType=&q=`, `GET groups?q=`.
The lists (users, objects, policies, a run's changes, groups) also take `sort=&dir=` and `f.<column>=` column filters, and
`GET column-values/<list>?column=` lists a choice filter's values (see "Sorting and filtering the lists" below).
Also:
`GET import-users/preview`, `POST import-users`,
`DELETE /t/:tenantId/tenant-discovery` (purge — see below).
Other modules should read `GET policies` (e.g. Design & Build policy pickers) and
`GET users/lookup` rather than querying the tables directly.

### Purge

`DELETE /t/:tenantId/tenant-discovery` (`tenantdiscovery:run`, and the **Delete
discovered data** button on the Overview tab) wipes the whole inventory for one
customer: first the Design & Build calling-policy mappings (`calling_policy_site_map`: its
`tenant_policy_id` is `ON DELETE RESTRICT`, so one left in place made the whole purge fail with a
foreign-key error; the site and the calling policy it joined stay), then `tenant_objects` (which cascades to `tenant_users`, `tenant_policies`
and `tenant_object_versions`), then `tenant_discovery_runs` and the M365 group
cache (`tenant_groups`). Site Data users are kept —
their `discovery_users.tenant_user_id` link is set null by the FK. `connections`
are untouched. Blocked while a run is `queued`/`running`. Not reversible; re-run
discovery to rebuild. Audited as `tenant_discovery.purged` (tenant + platform)
with the deleted row counts (including `callingPolicyMappingsRemoved`).

## Operations

- The worker image is `mcr.microsoft.com/powershell:7.4-debian-12` + Node 26 with the
  MicrosoftTeams module pre-installed (`apps/worker/Dockerfile`). It is larger and
  slower to build than before.
- `TEAMS_EXECUTOR=simulated` runs everything against a small fake dataset (no pwsh)
  — useful for demos and for developing the UI.
- Check the module inside the container:
  `docker exec <worker> pwsh -c "Get-Module -ListAvailable MicrosoftTeams"`.
- Nothing about the sign-in is logged except the device code line the engineer is
  meant to see; `docker logs` shows counts per step only.
- **Large tenants.** A run writes ~one upsert per object, so a tenant with tens of
  thousands of users/policies is a sustained write load on the shared Postgres.
  Guards: the worker reads the current snapshot for a type once (not per row) and
  batches the `tenant_object_versions` inserts; `summary` runs its queries
  sequentially (never holds >1 pooled connection); the Discovery page polls
  `summary` every 12 s while a run is going (the live progress bar uses the cheap
  `GET runs/:id` instead); the API's pool is `PG_POOL_MAX` (default 20), the worker's `WORKER_PG_POOL_MAX` (5) and a sync's own
  `DISCOVERY_PG_POOL_MAX` (3), so the website keeps most of Postgres.
  On a worker restart the startup sweep fails any run left `queued`/`running`.
- **`Get-CsOnlineUser` on a big tenant.** It has no `-Skip`, so instead of one
  opaque multi-minute call the worker fetches it in **disjoint `-Filter`
  buckets** (`userBuckets()` in `cmdlets.ts`): users split by first UPN
  character (`a*`…`9*` + an "other" catch-all), then one call per remaining
  `AccountType` (ResourceAccount, Guest, …). Each call is a small fraction of the
  tenant, so the fetch phase shows real progress ("Fetching users: 8,400 so far
  (users m*, 13/42)…") and no single call can time out. Records are also
  `Select-Object`'d to the ~40 properties `projectUser` stores (depth 6, so the
  nested `AssignedPlan` licence fields always serialise). One bad bucket is
  recorded in `progress.errors` and skipped, not fatal - and the run then leaves
  users it didn't see as they were instead of marking them removed. Per-cmdlet timeout is
  `TEAMS_COMMAND_TIMEOUT_MS` (default 15 min).
- **The user filter (Teams-licensed candidates only).** By default an
  `AccountType='User'` record is stored only if it is licensed for Teams —
  `isTeamsCandidate()` in `user-filter.ts`: any `FeatureTypes` entry, or an active
  (`Enabled`/`Warning`) `MCO*`/`TEAMS*` service plan in `AssignedPlan`. It
  **fails open**: a record with no licence fields at all is kept, and a run-level
  **probe** on the first slice of real `User` records turns the filter off
  entirely (with a visible `progress.filterDisabledReason`) if `Get-CsOnlineUser`
  returned no licence data for anyone — never filter blind. Resource accounts and
  SfB-on-prem users are never filtered. However many `User` accounts were left
  out is recorded in `progress.skipped.notLicensed` and the run `summary`, and
  shown on the run card, so a low user count is always explained.
  The filter is on by default **per customer**
  (`tenant_discovery_config.filter_users`, toggled on the Discovery page /
  `PATCH .../tenant-discovery/settings`) — turn it off once for a small customer
  and every run stores all enabled users. A single run can also be widened with
  the "Include accounts not licensed for Teams" tick. `startRun` resolves the
  customer default and that per-run toggle into one `filterUsers` flag on the job.
- **Disabled accounts (2026-12).** The user slices ask for every `User` account, enabled or not (there used to be an
  `AccountEnabled -eq $true` filter and an "Include disabled accounts" tick; the tick is gone, and an `includeDisabled` sent by an
  older page or job is accepted and ignored). A **disabled** account is kept only when it holds a Teams licence (positive evidence:
  for a disabled account there is no failing open, since a leaver's licences are usually gone) **or** Site Data or Design & Build
  already names its UPN (users or common area phones, any case) - `keepUserAccount()` in `user-filter.ts`, unit-tested. The rest are
  skipped and counted in `skipped.notLicensed` as before; "Include accounts not licensed for Teams" keeps them all. So a person in
  Site Data whose account was switched off shows as **Disabled** (Site Data's Tenant column, Design & Build's Validation column and
  the `account_disabled` issue) instead of "not in tenant". The run records how many it kept (`progress.disabledKept`, shown as
  "N disabled accounts kept" on the run card); the Overview's **Users** tile counts enabled accounts and a **Disabled accounts** tile
  the rest (`summary.disabledUsers`). Disabled accounts are listed on Discovery's Users tab with a **Disabled** badge but are never
  offered in pickers (`GET users` default), imported into Site Data, suggested for a site, added by **Add to site** (the result says
  "account disabled - not added") or resolved as a call queue agent. Typing one in Design & Build's quick add is allowed; the row then
  shows the Disabled warning. A service request that names a disabled person says so in its checks.
- **A slow cmdlet no longer kills the run.** The runner only aborts with
  "lost the tenant sign-in" when the pwsh session is genuinely gone
  (`executor.alive` is false, or the error names a dropped connection). A plain
  command timeout while the child is still up is recorded as a step error and the
  run carries on to the next step; re-run just that step with a selective sync.
- **Completion email.** When a run reaches a terminal state the worker emails the
  person in `started_by` (`notifyRunComplete()` in `run.ts`) with the outcome,
  scope, duration, change counts and per-type breakdown, via the standard `mail`
  queue and the branded layout. On by default per customer
  (`tenant_discovery_config.notify_on_complete`, toggle on the Discovery page).
  Best-effort — a mail failure is logged and never fails the run; with `SMTP_HOST`
  unset the message is logged like any other.

### How the worker drives pwsh (hard-won details — keep them)

- The session is `pwsh -NoLogo -NoProfile` with **plain piped stdin**. Do not use
  `-Command -` / `-File -`: on pwsh 7 those read stdin to EOF before running
  anything, so a long-lived session never executes.
- Every script is sent as **one line**: `iex ([Text.Encoding]::Unicode.GetString(
  [Convert]::FromBase64String('…')))` followed by a `__END__<uuid>` marker. The
  stdin host echoes each input line back; the parser only reacts to marker lines
  and `__JSON__` / `__ERR__` / `__SIGNIN__` prefixed output.
- `Connect-MicrosoftTeams -UseDeviceAuthentication` writes
  `To sign in, use a web browser to open the page https://login.microsoft.com/device
  and enter the code XXXXXXXXX to authenticate.` to **stderr**, **without a trailing
  newline** (the cursor parks there until sign-in completes). The executor therefore
  matches the prompt against the partial stdout *and* stderr buffers, not just
  complete lines. A stuck "Requesting a device code…" almost always means this
  parsing broke.
- The pwsh child holds the session; if the worker restarts, every `pending`/`active`
  connection row is expired on start-up (`expireOrphanedConnections`) and the UI
  asks for a fresh sign-in. BullMQ may re-deliver an interrupted `connection.start`
  job to the new worker, which simply produces a new code.

## Voice apps and resource accounts (2026.10.38)

Teams keeps these apart, and so do Site Data and Design & Build:

- A **voice app** (auto attendant or call queue) has its own name and Id and lists its resource accounts (`ApplicationInstances`). A
  voice app that is only reached from another voice app (nested) has none.
- A **resource account** has its own UPN, name and phone number and answers for one voice app.

**Add to site** (and the Populate buttons) follow that:

| You add | You get |
|---|---|
| A voice app | the Voice apps record named as in Teams, its Call flow, a Design & Build attendant/queue with the same name, and one resource account row (Site Data and Design & Build) for each resource account it lists. None listed, none made |
| A voice app that sends calls to others | the same for every auto attendant and call queue it routes to (menu options, operator, a queue's overflow, timeout or no-agent target, named directly or through a resource account), and what those route to, each with its own line in the result ("Reached from ..."). One already on another site stays there and is reported. Adding the voice app again, when it is already on the site, brings any it routes to that are still missing (2026.10.79) |
| A resource account on its own | only the resource account (never a voice app named after it). If the voice app it answers for is already on the site it joins it; if not, the result says which voice app to add. Adding that voice app later links the resource account that is already there |

Everything is matched on the Teams Id / UPN (`tenant_object_id`), never on a name, so two voice apps or two resource accounts with the same name stay
two. A voice app designed first (same kind and exact name, exactly one on the site) is linked to the live one instead of copied; several
with that name are reported as ambiguous and left alone. A voice app that a live deployment creates is linked the same way as soon as
it is created, without Add to site (DEPLOYMENT.md, Linking what a run creates). Numbers belong to the resource account: every number Teams has on it (its own
PhoneNumber, and each phone number assignment whose AssignedPstnTargetId is the account's object id; unassigned ones are left out) is attached
to it, also when the account is already on the site (so adding it again brings in a number assigned since). A number in none of the site's ranges
is added to the site's ranges first, as a single-number range, and so is one a Discovery sync had put in a "Found in Teams" range with no site
(it is moved out, and what is left of that range is split so each range's start and end match its numbers); one in another site's range, or
already held in Site Data, is left alone and reported.

## Teams voice settings per user (2026.10.44)

The sync reads Teams voice settings for **voice-enabled users only** (Enterprise Voice on, or a phone number), as part of the Users step,
after `Get-CsOnlineUser`:

- `Get-CsUserCallingSettings` - call forwarding and simultaneous ring, unanswered-call routing (for example "after 20 seconds go to voicemail"),
  busy on busy, call group, delegates. Stored on `tenant_users.calling_settings` in the shape Design & Build designs it
  (`call_forwarding`, `pickup_group`, `delegates`), read by `parseLiveCallingSettings` (`packages/shared/src/calling-settings.ts`).
- `Get-CsOnlineVoicemailUserSettings` - stored as `tenant_users.voicemail_settings` (the enabled flag and language also in their own columns).

Neither cmdlet has a bulk form, so users are read 20 at a time in one session round trip (`TeamsExecutor.queryMany`). Users read in the last 12
hours are skipped; the oldest are read first, and a pass stops after 90 minutes on a huge tenant and carries on at the next sync. A targeted
check ("Validate against tenant") reads the same for the UPNs it checks.

Since 2026.10.76 a sync reads only the users in **Site Data or Design & Build** (users and common area phones, matched on UPN) during the
Users step: drift and the completion email depend on theirs. Every other voice-enabled user is read **after the run has finished** (status,
summary and email already done), and `summary.voiceSettings` (`due`, `read`, `failed`, `unfinished`, the first errors) records how far it got.
A new sync of the same customer stops that pass between batches. On a big tenant this used to add up to 90 minutes to every run.

## How a sync stores what it reads (2026.10.76)

A sync used to rewrite every object it read, every time: for a 50,000-user tenant that was 100,000+ single-row writes per run, each one
recomputing the full-text `search` column and updating every index on `tenant_objects`, which also slowed the web app on the same Postgres.
Now (`runSpec` in `apps/worker/src/discovery/run.ts`, migration 0080):

- What is stored for the type is loaded once as ids and `content_hash` (sha1 of the canonical JSON of `data`), not the data itself.
- Records are stored 500 at a time. Only new, re-added and changed objects are written; an unchanged one only has `last_seen_run_id`,
  `discovered_at` (and its hash) moved on in one bulk update. Stored data is read back only for a change's history row, or to compare an
  object stored before hashes existed (the first sync after the upgrade fills them in).
- `tenant_users` is projected in one statement per batch that rewrites a row only when a column differs. If the batch is refused (two
  accounts with one UPN), each user is tried on its own so the others are kept, and the step is not counted complete.
- The next `Get-CsOnlineUser` slice is asked for before the current one is stored, so Teams and the database work at the same time.
- The worker reads a query's JSON (one very long line) without re-searching the whole buffer for every 64 KB chunk.
- The unused `jsonb_path_ops` index on `tenant_objects.data` is dropped, M365 groups are stored 500 at a time, and `tenant_objects` and
  `tenant_users` keep 15% free space per page so the "seen again" update can stay on its page.

What is unchanged: what Teams is asked for, and how long Microsoft takes to answer, which is now most of a big run.

**Since 2026.10.77 nothing at all is written for what has not changed** (migration 0081). On a slow disk (the dev host's virtual HDD,
~250 ms per I/O) even the small "seen again" update of 50,000 rows was the main cost, and it locked the web app out of Postgres.

- The run keeps the ids it saw per type in memory; a successful step tombstones what is live of its type and not in that list.
  `tenant_objects.last_seen_run_id` / `discovered_at` now say which run last *wrote* the row.
- `tenant_object_sweeps` records when each type was last read in full. Discovery's **Last seen** (objects list and object view,
  `withLastSeen` in the API) is the later of the row's `discovered_at` and that.
- `tenant_users.projection_hash` is the hash of the columns a user row is built from; a user whose hash is unchanged is not rewritten,
  and a change to the projection itself changes every hash, so it still reaches every user. A targeted check always writes (deployment
  verification reads `tenant_users.last_seen_run_id`).
- **Timings**: each cmdlet logs how long it took, how much of that was waiting for Teams and how much storing, and the run's summary has
  `timings` (`totalSeconds`, and per step `seconds`, `waitingOnTeams`, `storing`; `voice_settings` and `reconcile` too).
- **A run is never run twice at once**: it only starts while still `queued` (a second delivery of the job leaves it alone), the worker
  holds a job's lock for 5 minutes and fails a stalled job instead of re-running it (`maxStalledCount: 0`). On the dev host a stall made
  BullMQ start the same run a second time, which doubled the load, wrote history twice and broke the number reconcile.
- A database restart no longer crashes the worker (the pool's `error` event is handled in `createDb`).

**The website comes first while a sync runs (2026.10.78).** Postgres has no per-client priority, so:

- A sync writes through its own small pool (`DISCOVERY_PG_POOL_MAX`, default 3) with `synchronous_commit = off`: its commits do not
  wait for the disk, so pages are not queued behind every flush on a slow disk. If Postgres or the host crashes mid-sync the last fraction
  of a second of its writes can be lost (never half-written); the startup sweep fails the run and it is run again. Deployments, mail and
  everything else the worker does keep full durability on the worker's main pool (`WORKER_PG_POOL_MAX`, default 5).
- Site suggestions (Discovery's "Site (from number)" column, the site page's suggestions and auto-add by number range) read only the
  users that have a number, not every user with their licences: 3-10 s on the dev host's 50,000 users during a sync.

**Design & Build** starts from this: Quick add, Populate and the **Import voice settings** button (Users and Common area phones tabs) fill a row's
call forwarding, delegates, call group and voicemail from what the tenant has, but only where the row is still empty - a designed setting is never
replaced. **Deployment** compares a designed setting with what Teams has and plans a command only when it differs; a user whose settings have
never been read still always plans the designed setting.

## Compare two users

Discovery > Users: tick two users and choose **Compare**. `GET /t/:id/discovery/users/compare?a=&b=` (`tenantdiscovery:read`,
`TenantDiscoveryService.compareUsers`) builds a `VoiceProfile` for each from `tenant_users` (account, Enterprise Voice, number,
usage location, licensed features, calling settings, voicemail) and attaches, for every policy type in `TENANT_POLICY_TYPES`, the
policy the user has (no direct assignment = `Global`) with the settings `tenant_policies.data` holds for it.
`compareVoiceProfiles` (`packages/shared/src/voice-compare.ts`, unit-tested) lines them up by section; where the two have
different policies of one type it lists the settings inside those policies that differ (`policySettingDifferences`, identity
fields ignored) - the usual answer to "why can one person call international numbers and the other not". The dialog shows the
age of the data (last completed sync) and can hide identical rows.

The profiles are read by `loadVoiceProfiles` (`packages/db/src/voice-profiles.ts`), which the comparisons below share.

**From an incident.** On an incident, engineers and Super Admins who can read Discovery see **Compare voice setup** under
the affected items: each affected person linked to the incident (items of kind Person), and whoever reported it when their
sign-in address is a person in the tenant. **Compare with...** opens a picker for the other side (people in this customer's
tenant; switched-off accounts are never offered, as in every person picker) and then the same comparison. An affected
person Discovery does not know is listed without the button.
`GET /t/:id/tenant-discovery/compare/incident/:incidentId` (`tenantdiscovery:read` and `inc:read`, Managed Services on,
and a site contact's site rule, as for opening the incident) and the picker
`GET /t/:id/tenant-discovery/compare/people?q=&exclude=` (`tenantdiscovery:read`, switched-on people only, 20 at most),
both in `VoiceCompareService` (`apps/api/src/modules/tenant-discovery/voice-compare.service.ts`). The web side is
`components/IncidentCompare.tsx` and `pages/discovery/compareWith.tsx`.

**Against the design.** A Design & Build user or common area phone can be compared with what Teams has for it now, or with
another person: see [DESIGN-AND-BUILD.md](DESIGN-AND-BUILD.md), "Compare with Teams". Compared with Teams, what differs is
the deployment planner's answer, so it always agrees with Planned changes.

## Licences & costs

Discovery > **Licences & costs** (`GET /t/:id/tenant-discovery/licence-report`, `tenantdiscovery:read`,
`TenantDiscoveryService.licenceReport`). Rules in `packages/shared/src/licence-report.ts` (unit-tested), from the last sync:

| Finding | Rule |
|---|---|
| Switched-off accounts with a Teams Phone licence | not a resource account, `account_enabled` false, a live MCOEV / TEAMSPHONE / MCOPSTN plan (not MCOEV_VIRTUALUSER) |
| Teams Phone licence, but not set up for calling | enabled, that licence, Enterprise Voice off and no line URI |
| Numbers assigned to nobody | `phone_number` objects with `PstnAssignmentStatus` Unassigned (type shown) |
| Resource accounts no voice app uses | `ResourceAccount` whose Entra id is in no auto attendant's or call queue's `ApplicationInstances` |
| Resource accounts with a number but no resource account licence | a line URI and no live MCOEV_VIRTUALUSER plan |

Each item carries the Site Data site its UPN is captured on (users, common area phones, resource accounts), and each
finding counts per site. The page shows the data's age and downloads an Excel workbook (a summary sheet and one per finding).
Counts only: Voxshift holds no prices.

## Number cool-off

A number released in Teams is held back from reassignment so its new holder does not get calls meant for the previous one
(`packages/db/src/number-cooloff.ts`, tenant migration `0066`). A Discovery sync that sees a `phone_number` go from assigned to
`Unassigned` (`numberReleasedInTeams`) sets that inventory number's `cooling_until` to now + the customer's period
(`number_policy.cooloff_days`, default 90, 0 = off; the site's Numbers tab shows and changes it) - this covers numbers released
by a Voxshift deployment as well as outside it, from the next sync. Assigning a cooling number (Site Data and Design &
Build `claimNumber`) is refused with the date. **End cool-off** on the Numbers tab clears it, with a reason, audited as
`discovery.number_cooloff_ended`. Design-time moves (taking a number from one design row to another) do not start a cool-off:
nothing was released in Teams.

## Parked numbers

A **parked** number is a spare the customer keeps with the carrier for a small retention fee instead of the full fee of a working
number (`phone_numbers.status = 'parked'`, `parked_at`, `parked_by`; tenant migration `0082`; rules in
`packages/shared/src/number-parking.ts` and `packages/db/src/number-parking.ts`). A parked number cannot be given to a user,
common area phone or resource account (Site Data and Design & Build `claimNumber` refuse it), is not offered as a number to keep
on a service request, and a range holding one cannot be deleted. Only a spare number can be parked: not one in use here or in
Teams, and not a reserved one (release the reservation first). Bringing it back into use makes it available again.

- **Project mode:** project managers and engineers (`discovery:review`) park and unpark on the site's Numbers tab
  (`PATCH .../numbers/:id/park` `{parked}`), audited as `discovery.number_parked` / `discovery.number_unparked`. Park the spares
  the customer is keeping before the site is handed over: **Service Requests → Site modes** asks first when a site moving to
  operations still has spare numbers that are not parked.
- **Operations mode:** the Numbers tab refuses, and a **Park or unpark phone numbers** service request does it when an engineer
  marks it Deployed ([SERVICE-REQUESTS.md](SERVICE-REQUESTS.md)).

A Discovery sync that finds a parked number assigned in Teams keeps it parked and flags a conflict (the customer may be paying
only the retention fee for a number in use), as it does for a reserved one. The handover pack lists parked numbers as Parked.

## Monitoring (Devices, Watch list, Alerts)

**Monitoring** shows whether each site's phones, paging units and gateways are answering, by **reading** an Uptime
Kuma status page on the customer's network (tenant migration `0070`; design and test results in
[DEVICE-MONITORING.md](DEVICE-MONITORING.md)). Voxshift never creates or changes anything in Kuma.

- **Set up automatically** (`discovery:sites:manage`, `POST /t/:id/device-status/auto-setup`): Voxshift looks after Kuma ("managed"). It points device status at the compose stack's own Kuma (`http://kuma:3001`) and this customer's **own status page** (`voxshift-<first 12 hex digits of the customer id>`, `kumaSlugForTenant`; titled "Voxshift Device Status", with the Voxshift logo and look), makes Kuma's administrator on the first start (`voxshift` + a generated password kept encrypted ONCE for the whole installation in `platform.monitoring_admin`, platform migration `0037`, never shown; a module has one administrator however many customers use it), and keeps Kuma in step with the customer's **device list**: **Devices to watch** on the same tab (name, site, type, Ping or TCP port, address). Each device becomes a Kuma monitor tagged `site` and `device`, put on the customer's own status page in a group per site (`device_inventory`, tenant migration `0071`; the worker's `kuma-manager.ts` runs every 15 s and acts on a change within seconds, a failed sync retries each minute, a healthy one is re-checked hourly so a monitor deleted by hand comes back). Voxshift owns the monitors it made, the tags `site` and `device` and the status page `voxshift` (its title, tags and theme are set on every sync; the Voxshift logo, CSS, description and footer are set when the page has none, the CSS is kept current while it is still Voxshift's own, and a logo, CSS, description or footer a person set is left alone); monitors and other tags added in Kuma by hand are left alone and do not appear on that page. If Kuma already has an administrator Voxshift did not create, the tab asks for that sign-in (encrypted; Kuma accounts with 2FA cannot be used). `DELETE .../auto-setup` ("Stop managing Kuma") hands Kuma back and leaves it as it is; "Let Voxshift look after Kuma" takes it on again. Devices: `POST/PUT/DELETE /t/:id/device-status/devices[/:id]`, audited. Kuma's Socket.IO API is not a supported contract: only `apps/worker/src/kuma-client.ts` speaks it, written against the pinned Kuma 2.5.7 and checked by `tests/db/src/devices/kuma-contract.db.test.ts` (run with `KUMA_CONTRACT_URL=http://127.0.0.1:3011` against a throwaway Kuma with no administrator; a Kuma upgrade must pass it before the pin in `install.sh` and the Dockge compose moves).
- **Set up by hand** ("I run Kuma myself", `discovery:sites:manage`): Kuma's address (`http://kuma:3001`, address only) and the status page name. Saved with
  `PUT /t/:id/device-status/settings`, audited as `discovery.device_status_settings_updated`. Changing the address drops what was read from
  the old one. Kuma itself is an optional compose service (profile `kuma`, `deploy/dockge/compose.yaml`).
- **In Kuma**: put the monitors on that status page and tag each one `site` (the site code) and `device` (algo, poly, dect, audiocodes,
  teams-room, other). Tags are matched to Voxshift sites ignoring case; a code Voxshift does not know is still shown, and a monitor with no
  site tag appears under "No site tag". Turn **Show Tags** on for the status page or Kuma leaves the tags out.
- **Reading** (`apps/worker/src/device-status.ts`, `pollDeviceStatus` in `packages/db/src/device-status.ts`): every 15 seconds, for each
  customer that has it on, `GET /api/status-page/<slug>` and `/api/status-page/heartbeat/<slug>` (no login; the parser is
  `parseKumaStatus` in `packages/shared/src/device-status.ts`, tested against recorded Kuma 2.5.7 samples; the tag shape `{name, value}` was checked live on 2026-10-27). Kuma holds only the last 100 beats,
  so Voxshift keeps its own `device_monitors` (current state, `since`) and `device_status_changes` (90 days). A device first seen already
  down is recorded from its first down beat; one that has been up or down for the whole window shows "at least" the time it can see.
- **When Kuma cannot be read** the last known states stay, the page says why (`last_error`) and, after two minutes without a good read, that
  the colours are old. It is never shown as all-green.
- **Read**: `GET /t/:id/device-status` (`discovery:read`): settings, every device, a tile per site (colour = worst device) and the last 50 changes.
- **Not yet**: raising an incident from a down device, emailing, SIP and Teams Rooms sign-in checks, an inventory that flags devices that
  should be monitored but are not (phases 2 and 3 in DEVICE-MONITORING.md); Kuma is added to a Linux install with `--with-kuma` or `voxshift kuma on` (INSTALL-LINUX.md), and to a
  Dockge stack with `COMPOSE_PROFILES=kuma`.

The screens, who may use them (`monitoring:read` / `monitoring:manage`) and the email alerts are described in [DEVICE-MONITORING.md](DEVICE-MONITORING.md) "Menu, roles and email alerts".

Customers sharing one monitoring module are kept apart by their own status pages, a shared administrator, and a refusal to read another customer's page: see [DEVICE-MONITORING.md](DEVICE-MONITORING.md) "Customer isolation".
