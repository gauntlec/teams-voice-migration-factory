# Deployment

Version 1.3, 21 December 2026. 1.3: what a live run creates or finds is linked to its design straight away (Linking what a run
creates). 1.2: a number still held by someone else in Teams (warned about, deployed in the right order, or held
back). 1.1: number changes, Accept and Reject, and picking the person's own number back.

How a Design & Build target configuration gets applied to a customer tenant.
Grounded in the real `Teams-Migration-Build.ps1` script and `ATTC MS Teams
Build 5.3.xlsx` workbook, mapped onto this platform's own tables.

## Scope is always one site

Design & Build is organised per site (`docs/DATA-MODEL.md`) - a `build_users`/
`build_caps`/`build_resource_accounts` row always belongs to exactly one
`discovery_sites` row. A deployment run inherits that: `POST
/t/:id/deployments` takes `scope: { siteId, sheets, waves?, rowIds? }`, and the
worker filters every `build_*` query in the run to `site_id = scope.siteId`.
The live tenant sign-in itself (`connections`) is **not** site-scoped - one
sign-in covers every site in the tenant, since it's the same customer admin
account either way.

## Before deploying: the site's steps

A project site goes through five steps: capture in Site Data, accept, Populate Design & Build, check Validation issues, deploy. The Site
Data page of a project site shows them as a strip under the site's numbers, with the step it is on and a link to where it is done
(`SiteNextSteps`, `apps/web/src/pages/site/siteNextSteps.tsx`). The first two come from the site's review; the rest from the Design &
Build rollup (`GET build/summary`, which counts the site's voice apps too), so someone who can't see Design & Build sees only the first
two. Deploy counts as done when the last run was live, completed and had no failures. Operations sites don't show the strip.

The Deployment page of a project site whose Site Data hasn't been accepted shows a warning, and "Deploy the whole site?" repeats it:
deploying now builds from data that may still change, and anything changed later needs Populate and deploying again. It warns only; it
doesn't stop a deployment. `GET deployments/summary` carries `siteMode` and `siteDataReview` for it.

## Modes

- **`dry_run`**: every cmdlet is rendered to text and written to
  `deployment_scripts` (kind `ps1`) instead of being sent to the tenant.
  `deployment_changes.result = 'whatif'`.
- **`execute`**: cmdlets run live via the connection's `PwshTeamsExecutor`,
  wrapped the same way the reference script does (`-EA Stop`, catch, record).
  `deployment_changes.result` is `'applied'` or `'failed'`.

Every cmdlet - dry-run or executed - gets one `deployment_changes` row
(append-only, `docs/SECURITY.md`), so the change history is identical either
way; only whether it actually reached the tenant differs.

A customer flagged **Teams read-only** (`platform.tenants.teams_read_only`,
`docs/SECURITY.md` "Per-customer read-only safeguard") overrides `execute`
the same way the resource-account `deferred` gate below overrides both
modes: every cmdlet is forced to `whatif` before it reaches the executor,
regardless of what mode was requested or who requested it.

## Dependency ordering within a run

`apps/worker/src/main.ts`'s `handleDeploymentRun` always processes sheets in
this fixed order, regardless of the order `scope.sheets`/`scope.rowIds` were
given in: **emergency calling (E911) -> Shared Calling policies -> users/caps ->
resource accounts -> call queues -> auto attendants**. The emergency step
(docs/E911-LOCATIONS.md, C3) creates or changes the site's emergency calling
policy and its country's emergency call routing policy, then the civic
addresses and places that aren't in Teams; Shared Calling policies follow. Both
come before the users so a policy Design & Build planned exists before it is
granted (until E911 C3 the Shared Calling policies ran after the users, so a
new one's grant failed on the first run). Within that:

- **A Call Queue's agents / an Auto Attendant's -Operator or menu-option
  targets, and their own build_users row.** If an operator selects specific
  Call Queue/Auto Attendant rows for a run (via `rowIds`) without separately
  selecting the Build Users row(s) those rows reference, `DeploymentService.
  expandScopeWithDependencies` silently adds those build_users row ids (and
  the `users` sheet, if it wasn't already included) to the run before it's
  queued - so the referenced person's own Enterprise Voice/number/policy
  config deploys first, in the same run, rather than the operator having to
  notice the dependency and select it themselves. A whole-site run (no
  `rowIds` filter) already covers every sheet in full and needs no expansion.
  Purely additive: it never removes or reorders what was already selected.
- **A selected Call Queue or Auto Attendant, and the voice apps and resource
  accounts it needs that aren't in Teams yet.** The same expansion also adds
  every call queue and auto attendant a selected one sends calls to, and every
  resource account linked to it, when that row isn't in Teams yet - and, through
  those, what they need in turn (`siteVoiceAppNeeds` in
  `packages/db/src/voice-app-needs.ts`, `deployRowIds`). A row already in Teams
  is not followed further. Added rows show "included automatically" on Planned
  changes and go out in the order above (resource accounts, then call queues,
  then auto attendants). See "Voice apps: what they need, and Refresh from
  Teams" below.
- **A Call Queue created in this run, targeted by an Auto Attendant deployed
  later in the same run** (a menu option or -Operator transferring to that
  queue). Discovery's `tenant_objects` snapshot - what `AutoAttendantCrossRef`
  normally resolves same-site AA/CQ targets against - only updates on its own
  periodic sync, so a queue this run just created via `New-CsCallQueue` has no
  entry there yet. `refreshCrossRefEntry` closes that gap with one targeted
  live `Get-CsCallQueue -NameFilter <name>` lookup immediately after a queue
  is newly created (never for an existing one being updated - no lookup
  needed, its identity is already known), so it resolves as a valid target for
  the rest of the run.
- **One Auto Attendant created in this run, targeted by another Auto
  Attendant in the same batch** (a nested menu, e.g. "Sales" transferring
  back to "Reception"). `orderAutoAttendantRowsByDependency` topologically
  sorts the batch so a row deploys after any same-batch Auto Attendant it
  targets, and the same `refreshCrossRefEntry` lookup (via
  `Get-CsAutoAttendant -NameFilter`) runs after each newly-created one so a
  later row in the batch can resolve it. A same-batch cycle (A transfers to
  B, B transfers to A) can't be fully ordered either way and is left as
  encountered - exactly as before this ordering existed, just no worse.

- **A number that one row gives up and another row takes.** Users, common
  area phones and resource accounts run as one list. When a row's number is
  still held in Teams by another row of the same run that moves off it, the
  row giving it up runs first (`planNumberHandoffs` in
  `packages/shared/src/number-handoff.ts`). See "A number still held by
  someone else" below.

None of this is needed for a Call Queue's own overflow/timeout/no-agent
targets - those are plain PSTN numbers/SIP addresses
(`normalizePstnTarget`), never a same-site AA/CQ `buildId` reference, so
call_queues has nothing to topologically sort against itself.

Every refresh above is read-only and best-effort: a lookup failure just
leaves that one target unresolved for the rest of the run (flagged by
`autoAttendantRowWarnings`, same as before this existed) rather than failing
the deployment - it's fixed the normal way on the next Discovery sync + a
follow-up run either way.

## Users & Common Area Phones

Planned by `apps/worker/src/planner.ts` `planIdentityRow` (users and CAPs plan
identically - only the `object_type` tag differs):
1. `revoke_ev` set -> `Remove-CsPhoneNumberAssignment -RemoveAll`, nothing else.
2. Otherwise, if a number is assigned (via the `phone_numbers` inventory in
   Design & Build) -> `Set-CsPhoneNumberAssignment -PhoneNumberType
   <CallingPlan|OperatorConnect|DirectRouting>`.
3. Then one `Grant-Cs*Policy` per target policy set in `POLICY_KINDS`
   (`packages/shared/src/domain.ts`) - voice routing, dial out, shared
   calling, dial plan, calling, call hold, call park, caller ID, voice app,
   voicemail, emergency calling, emergency call routing, IP phone. Note
   `voicemail_policy` here is a *policy grant* (tenant-defined behaviour,
   e.g. max message length) - a different thing from item 4 below.
   A target of **Global** (the tenant default) is granted as
   `-PolicyName $null` - Teams won't grant "Global" by name; `$null` removes
   the per-user assignment so the user falls back to it. Get-CsOnlineUser
   reports a user on Global as null, so a null live value counts as already
   matching (`policyMatchesLive`, shared with Validate against tenant).
4. If `voicemail.enabled` is set on the row (not null/undefined - "not
   designed yet" is left alone) -> `Set-CsOnlineVoicemailUserSettings
   -VoicemailEnabled` (+ `-PromptLanguage` when enabling with a language
   set). This is the actual per-user voicemail on/off + language setting -
   what Site Data's `voicemail_enabled`/`voicemail_language` capture
   and Populate copies onto the row as the real deploy target, not just a
   reference.

Call forwarding, delegates and pickup groups (`build_users.call_forwarding`/
`delegates`/`pickup_group` jsonb, the workbook's CF/DEL/CPG columns) are planned
by `planIdentityRow` (Phase A: `Set-CsUserCallingSettings`,
`New-CsUserCallingDelegate`). Discovery doesn't
read calling settings back, so verify leaves them out of its verdict
(`UNVERIFIABLE_CMDLETS`).

Caller ID works differently: Site Data's `caller_id` field ('user' /
'anonymous' / 'main_number') is a customer preference, not a Teams policy
name, so there's no direct value -> cmdlet mapping - it's shown read-only in
Design & Build's "Site Data" column so the engineer can pick or create
the matching `caller_id_policy` (a `POLICY_KINDS` entry, deployed via
`Grant-CsCallingLineIdentity` same as the others in step 3).

## Linking a new call queue or auto attendant to its resource account

`New-CsOnlineApplicationInstanceAssociation` needs the queue's or attendant's own id (`-ConfigurationId`), which exists only once `New-CsCallQueue` / `New-CsAutoAttendant` has run. A run that creates one now links it straight away: the plan adds a step that reads the new object back by exact name (`$created = Get-CsCallQueue -NameFilter '<name>' | Where-Object { $_.Name -eq '<name>' }`) and links `$created.Identity` (`linkNewVoiceApp` in `deployment.ts`). Before this, the number reached nothing until a Discovery sync had read the new object and a second deployment sent the link.

- **Preview, What-If and the script:** show the link step under the create.
- **When the create fails:** the worker records the link as skipped, with the reason, rather than failing it as well.
- **When the read finds nothing:** the link fails on its own. The queue or attendant stays created, and the next deployment, which then sees it live, links it.
- **Already in Teams:** a queue or attendant that already exists is linked by its known id, as before.

## Linking what a run creates

Design & Build keeps auto attendants, call queues and resource accounts apart, and matches each to its live Teams object by its
Teams id or UPN (release 2026.10.38). Before this, a queue or attendant that a live run **created** was only matched to its design
once Discovery had read it and someone used Add to site. Until then the design and Teams looked unrelated: drift, call flow
diagrams and handover with nothing live behind them, and the next preview planning `New-CsCallQueue` a second time.

Now a live run links what it creates, and what it finds, straight away (`apps/worker/src/voice-app-link.ts`, with the rules in
`packages/db/src/voice-app-link.ts`, shared with Populate and Add to site):

1. **Its Teams id from the create itself.** The run keeps what `New-CsCallQueue` / `New-CsAutoAttendant` returns in a session
   variable and reads its `Identity`. If that isn't there, the new object is looked up by its exact name.
2. **Read back as Discovery reads it.** The object is read with the same cmdlet and settings a sync uses (`Get-CsCallQueue
   -Identity`, `Get-CsAutoAttendant -Identity` and the attendant's schedules) and stored in `tenant_objects`, with a history row.
3. **Linked.** The Design & Build row remembers the Teams id (`teams_identity`, only ever filled in), and the Site Data voice app it
   came from, and its Call flow, point at the stored object (`tenant_object_id`), exactly as Add to site links them. An object
   another Site Data voice app already has is never taken.

So the next preview, drift, the call flow diagrams and handover all see the live object, and a later row in the same run can
transfer to it.

When it can't be done safely, nothing is guessed. The create's line in the run says why ("Created in Teams, but ..."), and the
change row's `after.link` records it:

- **The read-back fails, or Teams doesn't return it yet:** the Teams id from the create is still kept on the row. A row that
  remembers a Teams id Discovery has never stored is **held back** from the next preview and run ("was created in Teams by an
  earlier deployment, but Discovery has not read it yet, so it is not created again"), so a second copy is never made. Run
  Discovery and it deploys as normal. If the create returned no id either, the line says to run Discovery before deploying again.
- **Several with that exact name:** all of them are stored, as a sync would store them, and none is linked. The next preview then
  holds the row back as "already exists in Teams", and the engineer links the right one with Add to site.
- **The row already deploys to a different Teams object:** left alone.
- **The run's re-check** (Verifying a deployment, below) reads the new queues and attendants again; one that could not be linked at
  the time is linked then, when exactly one matches.

**Found, not created.** A queue or attendant the run matched to a live object remembers that object, and its Site Data voice app is
linked to it if it wasn't. A resource account the run dealt with (Voxshift never creates one live: `New-CsOnlineApplicationInstance`
waits for licensing) has its Site Data record linked to the discovered account with the same UPN, when exactly one has it. One the
run changed that Discovery hasn't stored is read back first (`Get-CsOnlineApplicationInstance -Identity`).

**What-If runs never link anything**: nothing was created, and the exported script is unchanged. A re-run links nothing twice.

## Resource accounts - a genuine two-phase gate

`New-CsOnlineApplicationInstance` always needs a Phone System / Resource
Account license applied afterward by a **User or Global Administrator** - a
role a Teams Administrator (the only role Voxshift's live sign-in ever uses,
`docs/SECURITY.md`) does not have. This isn't a script limitation to work
around; it's a real permission boundary, and the reference script handles it
by always exporting the creation cmdlets to a script and pausing for the
engineer to run the licensing step manually before proceeding. Voxshift
preserves that exactly:

1. **Not yet created** (`build_resource_accounts.application_id IS NULL`):
   `planResourceAccountRow` emits one `CmdletInvocation` for
   `New-CsOnlineApplicationInstance` with `deferred: true`. A deferred call is
   **never** sent to the tenant, in either mode - it's always rendered into
   the exported script and recorded as `'whatif'`. The two well-known
   Microsoft `ApplicationId` values (`RESOURCE_ACCOUNT_APPLICATION_IDS` in
   `packages/shared/src/domain.ts`) are used directly; they're documented,
   tenant-independent constants, not secrets.
2. The engineer downloads the script (`GET
   /t/:id/deployments/:id/scripts`), runs it, and licenses the new resource
   account(s) - outside Voxshift, the same as today.
3. Back in Design & Build, the engineer ticks **"Created & licensed"** on the
   row (`PATCH .../resource-accounts/:id { created: true }`), which sets
   `application_id` to the same well-known constant - it's used purely as a
   gate flag, not a fetched object ID. There is no way to detect this live;
   it's a manual confirmation, same as the reference script's "Proceed"
   prompt.
4. On the next deployment run, `planResourceAccountRow` sees
   `application_id` set and emits the live-capable phase 2 calls:
   `Set-CsPhoneNumberAssignment` (+ `LocationId` for shared calling) and
   `Grant-CsOnlineVoiceRoutingPolicy`, if a number/policy is set on the row.
   If the account isn't actually licensed yet, the cmdlet fails and the
   executor's error message is recorded as-is on the `deployment_changes` row
   - the same error-driven signal the reference script relies on, rather than
   a separate pre-check call.

Auto attendants and call queues, with their greetings, menus, schedules and
holiday call flows, are designed in Design & Build and deployed (Phase B:
`planAutoAttendantRow`, `planCallQueueRow`; see the call queue and auto
attendant sections below). Resource accounts cover the account, its number,
its voice routing policy and (E911 C2/C3) its number's emergency location;
creating the account itself stays a deferred, manual step.

## Verifying a deployment

Every live (`execute`) run checks itself once it finishes - nobody has to
remember to re-run Discovery.

1. `handleDeploymentRun` (`apps/worker/src/main.ts`) marks the run finished
   and sends its email as before, then calls `verifyDeployment`
   (`apps/worker/src/deployment-verify.ts`). Dry runs are never checked.
2. It collects every user, CAP and resource account the run touched (a change
   that was `applied` or `failed`). A run that applied nothing, or only
   changed Call Queues / Auto Attendants / Shared Calling policies, is
   recorded as **skipped** with that reason - those objects aren't re-read
   automatically; re-run Discovery to see them.
3. It takes the customer's one in-flight Discovery slot
   (`idx_tenant_discovery_runs_one_in_flight`) by inserting a
   `tenant_discovery_runs` row of kind `targeted` - the same narrow check
   Design & Build's *Validate against tenant* uses - so nothing else shares
   the PowerShell session with it. If a sync or Validate check already holds
   the slot, it doesn't wait: the verdict is **skipped** ("a Discovery run was
   already in progress") and the engineer runs Validate later.
4. It waits `DEPLOY_VERIFY_DELAY_SECONDS` (default 60 - Teams can take a
   moment to report a change it just accepted), then re-reads each account
   with `Get-CsOnlineUser -Identity` + `Get-CsOnlineVoicemailUserSettings`
   (`runTargetedUserSync`, shared with Validate), updating Discovery's stored
   snapshot and history exactly like a Validate check. At most 200 accounts
   per run (`VERIFY_MAX_ACCOUNTS`); the rest are counted as "not re-checked".
5. It re-plans those rows with the **same** `planIdentityRows` /
   `planResourceAccountRows` helpers the deployment itself used. A design that
   landed plans zero calls; every call still planned is a difference,
   described in plain English (`describeRemainingCall`,
   `packages/shared/src/deployment-verify.ts`), e.g. "Phone number: designed
   +1555..., live +1555...". An account the check couldn't find counts as
   still different. Call forwarding / call group / delegate settings are
   still left out of this verdict and counted separately (the post-deployment
   check does not read them back yet), although Discovery now reads them and the
   Deployment preview compares them.
6. The verdict is stored on `deployments.verification` (jsonb, migration
   0046; type `DeploymentVerification`): `pending` while it runs, then
   `verified` (`checked`, `matched`, `differing[]` with each row's
   differences, `notChecked`, `unverifiableSettings`, `discoveryRunId`), or
   `skipped` / `failed` with a `reason`. A Teams error during the re-check
   becomes a `failed` verdict - it never changes the deployment's own status.
   A worker restart mid-check marks a `pending` verdict failed.

The stored `verified` status only means the re-check ran. Whether it matched is worked out on the way to the screen
(`verificationOutcome`, `packages/shared/src/deployment-status.ts`), so runs saved before this wording read the same way:

- **Verified** (green): every account or voice app checked matches the design, as in "Verified: 50 of 50 match".
- **Differs** (amber): anything checked differs, or fewer matched than were checked, as in "Differs: 48 of 50 match". A run is
  never called verified when something differs, even "0 of 3".
- **Not verified**: the check was skipped, failed, or had nothing it could re-read.

The Deployment site workspace's **Run history** shows this in a Verification column, with the differing rows and what differs
underneath. Teams can lag; if a difference looks wrong, run Validate against tenant later to re-check. An assistant's deployment
is only marked done when the outcome is Verified.

### How a run's result reads

The banner at the top of the page, the message when a run finishes, and the Run history status all come from
`runMessage` and `runStatusLabel` (`packages/shared/src/deployment-status.ts`):

- Something left out of the run (a `skipped` change) is counted in the headline: **"Completed, 1 not deployed"**. Failures
  stay separate and come first: "Completed, 2 failed, 1 not deployed". A run that sent nothing and held something back
  reads "Nothing deployed: 1 held back". A What-If reads "What-If complete, 1 would not be deployed".
- The banner and the top of the run's change audit list **what was held back and why**, one line each, from the skipped
  changes' reasons (`heldBackItems`), with a link to fix them in Design & Build.
- The message also says how the re-check came out: "Confirmed in Teams: 3 of 3 match." or "Differs in Teams: 0 of 3 match."
  A run with nothing held back whose re-check differs reads "Completed, but 1 differs in Teams".
- The Run history status badge is amber "completed, 1 not deployed" (red when anything failed), never a plain "completed".

### Plain-language preview of voice apps

Each call queue and auto attendant on Planned changes shows, before its PowerShell, what callers will meet once it is
deployed: one line per call flow, built from the design row (`autoAttendantPlainSummary` and `callQueuePlainSummary`,
`packages/shared/src/voice-app-plain.ts`; the preview row's `plain` field). The script is behind **Show PowerShell**.

- Auto attendants: "Every call: hang up", "Every call: forward to +44 20 7946 0001", or with hours,
  "Hours: Mon–Fri 09:00–17:00", "Business hours: menu — 1: transfer to call queue Sales, 0: transfer to the operator (…)",
  "After hours: play the greeting, then voicemail to group Reception". Holidays get a line each. A transfer with no target, an
  announcement with no text, or a menu with nothing in it is described as the hang-up Teams is actually sent.
- Call queues: "Rings 3 agents and 1 group, longest idle first", then a line for each exception that is set: "Too many waiting
  (2): voicemail to group …", "Waits longer than 120 seconds: forward to …", "No agents signed in: hang up". Group names come from
  Discovery's group list; a group not found there is "a Microsoft 365 group".
- **Hang-up check:** when an auto attendant would hang up on every call in business hours (or at every hour, when it has no
  after-hours flow), the preview row sets `hangsUpOnEveryCall` and the line is shown in red. Deploy then asks to confirm,
  naming the attendants: in its own dialog for a selection, and inside the "Deploy the whole site?" and Schedule dialogs.
  Hanging up after hours is a normal design and isn't asked about. An attendant held back by the run isn't asked about either.

Call queues and auto attendants a run changed are re-checked the same way: read back by exact name (`Get-CsCallQueue` / `Get-CsAutoAttendant -NameFilter`), with an auto attendant's schedules (`Get-CsOnlineSchedule -Id`), then re-planned against what Teams now has. Anything still planned is listed as a difference. Up to 100 are re-read per run. Shared Calling policies aren't re-checked: re-run Discovery to see them.

A site's deployment page shows this as it happens, on every tab: a banner with what is running and how the last run ended (and a message when one finishes), and it refreshes the planned changes itself. Until a live run's changes have been read back, the plan still compares them with how Teams was before the run. So those rows are marked **checking Teams** and can't be selected, and the API refuses a second live run that includes them. If the re-check didn't happen, the rows are marked **sent, not confirmed** until Teams is next read, and can still be deployed.

Also still available:

- `GET /t/:id/deployments/:id/changes` - the full per-cmdlet audit trail.
- `GET /t/:id/deployments/:id/scripts` - any exported `.ps1` (What-If output,
  or resource-account creation cmdlets).
- Design & Build's per-row validation badge (`docs/DATA-MODEL.md`
  `build_users.validation`) reflects Discovery's live state.

### Auto attendant menu prompts

Teams refuses `New-CsAutoAttendantMenu` when a menu takes key presses or a name search and has no `-Prompts` ("Menu prompts cannot be null or empty for menus that accept user input"). Microsoft Learn doesn't mark the parameter mandatory, but says it holds the prompts to play when the menu is activated, and every Learn example sets it. A menu with a single `Automatic` option takes no input and needs no prompt.

When a design has keys and no menu prompt, the plan works one out:

- **Teams already has a prompt and the greeting is unchanged:** the live prompt is kept. Attendants read through the wizard used to lose their prompt, and this stops the customer's wording being overwritten.
- **Otherwise:** the greeting becomes the menu prompt and is no longer sent as a greeting, so callers hear it once. Comparison with Teams works on the same result, so the attendant doesn't show as different after deployment.
- **Nothing to say** (no text in either, or only an audio prompt, which can't be sent yet): the preview warns and a live run leaves the attendant out with the reason. An attendant that already matches Teams isn't affected.

The wizard has its own "What should we say to offer the choices?" box, and Design & Build has the Menu prompt field.

### Auto attendant voice commands

A menu option can have a key and a voice command (`New-CsAutoAttendantMenuOption -DtmfResponse Tone1 -VoiceResponses "Sales"`). Microsoft Learn allows one voice command per option, and it can be several words. It works when the attendant has voice inputs on (`-EnableVoiceResponse`), and callers can also say the key number. The command is also spoken back, as in "Transferring your call to sales".

- **Where it is set:** the "Or the caller can say" box in the wizard, and "Voice command" on each option in Design & Build. Voice response is a checkbox on the wizard's first step and a field on the Design & Build attendant.
- **Keeping what is in Teams:** a menu is rebuilt whole on every update, so a command must be sent again or it is deleted. An option with no saved command keeps the live one, as long as its key, action and target are unchanged. Clearing the box saves an empty command, which removes it.
- **Comparison:** ignores case, because Teams keeps what it was given ("SALES", "One").
- **Warnings:** the preview warns when commands are set with voice response off, and when voice response is on for a language with no speech recognition. Learn's language table is `AA_SUPPORTED_LANGUAGES` (`speechInput`).
- **Diagrams:** the edge reads `Press 1 or say "Sales"` only when voice inputs are on. Teams also keeps commands on attendants with them off.

### Auto attendant transfers that aren't ready

A menu option's transfer needs a target Teams can reach (`New-CsAutoAttendantMenuOption -Action TransferCallToTarget -CallTarget`, with a call queue or auto attendant given as `New-CsAutoAttendantCallableEntity -Type ConfigurationEndpoint`). Voxshift never swaps a transfer for `DisconnectCall` on a live run, because a key press would silently drop callers.

- **Preview and What-If:** a queue or attendant of the site not in Teams yet is looked up by its exact name, so the commands show where the call goes. A Shared Voicemail with no group, or a person not found, shows that in the command.
- **Live run:** queues deploy before auto attendants. A target created in the same run counts, and Voxshift asks Teams before deciding one is missing. If a transfer still can't be sent, that auto attendant is left out with the reason on the run, and nothing about it changes in Teams.

### Voice app problems shown before deploying

Some voice app designs deploy without an error but don't work for callers. These used to show only in the deployment preview or the
run result. They are now Validation issues in Design & Build (the tab, the issues email and the handover pack), worked out from the design
alone in `packages/shared/src/voice-app-issues.ts`:

| Code | Label | When |
| --- | --- | --- |
| `auto_attendant_hangs_up` | Every call hangs up | business hours only hang up: an empty menu, or every option is `DisconnectCall` (with no name search) |
| `call_queue_hangs_up` | Callers hung up | a queue with no agents and no agent group whose overflow, time-out or no-agent action is `Disconnect` or `DisconnectWithBusy` |
| `call_queue_no_agents` | No agents | a queue with no agents and no agent group (not listed when `call_queue_hangs_up` already is) |
| `auto_attendant_after_hours_missing` | No after-hours destination | business hours are set but there is no after-hours call flow, or after hours hangs up with no message, or an after-hours key has no target (or goes to the operator when there is none) |
| `outside_number_format` | Number without '+' | an outside number on the operator, a menu key, or a call queue "Forward" that isn't `+`, country code, number (`externalNumberProblem`); the `+` form is offered when it can only be that number (`suggestInternationalNumber`) |

All are **warnings**: the voice app still deploys (a blocking issue means a deployment leaves the row out, and these aren't). Like every
warning, they hold the site back from **Validated** until they are fixed. "No agent group" means `distribution_lists` is an empty
list. When it is null (groups not managed by Voxshift: never read from Teams or chosen here) the groups are unknown, so neither
`call_queue_no_agents` nor `call_queue_hangs_up` is shown.

`autoAttendantIssues` and `callQueueIssues` are the one list for each voice app, with the shared voicemail, language and agent group
issues too. `BuildService.siteIssues` lists what they return and `siteRollup` counts each voice app with any of them once, so the tab and
the site's count can't disagree.

### Number changes: Accept and Reject

When the number a Design & Build row gives a user or common area phone differs from the number they have in Teams, or from the number
Site Data gives them once the site is submitted, Validation issues shows **Number will change** (a warning). The engineer answers it:

- **Accept**: a deployment changes the number to the designed one.
- **Reject**: a deployment leaves the number as it is. The design still holds the other number, so the row says so.

A decision is kept on the row (`number_decision`) and only stands for the numbers it was made against: if any of them changes, the
question is asked again. Once decided, the item is a record, not something to fix:

- it shows under **Decided** on the Validation issues tab (a filter of its own, next to Blocks deployment and Warnings), with Undo;
- the row's Validation column counts only issues that still need someone, so a row with nothing else is green ("matches"); the
  hover text still lists the decided item;
- a row whose only reason to be listed is a rejected change has nothing to send, so it is not listed in Planned changes or the change
  document (it used to be, with an empty Commands cell). With anything else to deploy it is listed, with the note saying the change was
  rejected. The Drift view lists it as a difference kept on purpose.

To make the design match again, pick the person's own number on the row. The number picker offers, besides the free numbers in the
site's ranges:

- **(Site Data)**: the number Site Data gives this person. It isn't free (Site Data holds it), but it is theirs. Picking it puts the
  row on that number and leaves Site Data's hold as it is, exactly as Populate from Site Data imports a number; any number the row
  held itself goes back to the free pool. "(Site Data, in Teams now)" when Teams has it on them too.
- **(in Teams now)**: the number Teams has on this person when nothing here holds it. Picking it takes it over, as for any number
  Teams alone holds.

Another person's Site Data number is still refused. Populate from Site Data only adds rows it hasn't made yet: it doesn't change the
number on a row that is already in Design & Build, so a number changed in Site Data afterwards is picked here (the Validation issue
points to it).

### A number still held by someone else

Teams refuses `Set-CsPhoneNumberAssignment` for a number that another user, common area phone or resource account still has ("Telephone
Number ... has already been assigned to another target"). This happens when the design moves the other holder to a new number but that
change hasn't gone out yet. Before 1.2 the run sent the command anyway, it failed, and the rest of that row was skipped.

Who has each number is worked out from the last Discovery sync (`liveNumberHolders` in `packages/db/src/number-handoff.ts`): each
user's or resource account's own number first (a deployment's re-check and Design & Build's Validate refresh these for the rows they
read), then the number inventory's live holder for anything else Teams has a number on. A holder the sync also read as a user whose
own number is now something else no longer counts. For each user, common area phone or resource account whose planned number is still
held by someone else, Planned changes says so on the row:

| The holder | What happens | What the row says |
|---|---|---|
| Moves to another number (or has its number removed) in this deployment | Deployed: the holder runs first | "+N is still held in Teams by Name (upn). It moves to +M in this deployment, so that runs first." |
| Moves, but is not in this deployment | Not deployed | "... Deploy Name (upn) first, or include it in this deployment." (or "their change is on another site") |
| Is in this deployment but left out for its own problems | Not deployed | "... Its own change is left out of this deployment ..." |
| Keeps the number in the design, or isn't in the design | Not deployed | "... Nothing in the design moves it off this number. Change one of the two designs." (or "Free the number in Teams, or give this row a different number.") |
| Two rows swap numbers | Both not deployed | "... Teams can't swap numbers in one step: give one of them a spare number first and deploy it, then finish the swap." |

A row waiting for one that is held back is held back too. "Not deployed" means the whole row is left out, as for a row with a
blocking problem, and it is listed under "Not deployed: held back, and why": its other commands (policies, voicemail, call forwarding)
usually need the number and the Enterprise Voice it brings, the same reason a failed number assignment stops the rest of a row.

In the run (`apps/worker/src/deployment-identity.ts`):

- Because Discovery can be out of date, a row Planned changes holds back is checked with Teams first (`Get-CsPhoneNumberAssignment
  -TelephoneNumber`). If Teams says the number is free now, or already on this row, the row goes ahead. If Teams says someone else
  still has it, or can't be asked, nothing is sent for the row and it is recorded as Not deployed with the reason above.
- A row waiting for another row's number change is held back if that change failed or didn't run.
- If Teams still refuses a number as "assigned to another target" (someone took it since the sync), the row stops there as before,
  and its Not deployed reason names the number: "+N is still held in Teams by another user or resource account, so Teams refused it.
  ..."

Swaps are not done automatically: it would mean taking a live number off someone part way through a run.

### Voicemail and unanswered calls

Teams leaves a user's unanswered calls set to "Do nothing", even with voicemail on, so callers never reach voicemail. Voxshift's default for a user with voicemail on is Microsoft's documented one: `Set-CsUserCallingSettings -IsUnansweredEnabled $true -UnansweredTargetType Voicemail -UnansweredDelay 00:00:20`.

- **Changing it:** "If a call is unanswered" in the user dialogs in Site Data and Design & Build. Choosing what the default already gives stores nothing, so the row keeps following voicemail being turned on or off. Anything else, including "Do nothing", is that row's own choice and is deployed as designed.
- **What it won't overwrite:** with nothing chosen, an unanswered rule already active in Teams is left alone. The default only replaces "Do nothing", or applies when Discovery hasn't read the user's settings yet.
- **Rows already deployed:** with voicemail on and "Do nothing" in Teams, these show one planned command the next time. It's marked `byDefault`, so it doesn't count as drift.
- **Not covered:** common area phones and resource accounts don't get the default.

## Scheduled runs (cutover in a change window)

A live run can start at a set time instead of now: **Schedule…** on Planned changes (`POST /t/:id/deployments` with `runAt`,
tenant migration `0067` adds `deployments.run_at`). Rules (`packages/shared/src/scheduled-run.ts`, unit-tested): live runs only,
at least a minute and at most 24 hours ahead, and not after a planned Voxshift update (`maintenance_notice`), whose worker restart
would end the sign-in. The job is queued with BullMQ `delay` and `jobId` = the deployment id.

No customer credentials are stored, so the run uses the engineer's live sign-in: while a queued run with a `run_at` waits on a
connection, the worker's session sweeper counts the connection as in use, so the idle timeout does not end it. If the sign-in is
lost anyway (the worker restarted), the run fails closed when it starts and the engineer gets the deployment email, as for any
failed run. **Cancel scheduled run** on Run history (`POST /t/:id/deployments/:id/cancel`, the engineer who scheduled it or a
Super Admin) marks it cancelled and removes the job; a job that still fires sees the status and does nothing. Audited as
`deployment.queued` (with `runAt`) and `deployment.cancelled`. While a scheduled run waits, the connection takes no other live run.

## Watching a run live

While a run is going, the site's Deployment page opens a **Live** window under the run banners, on every tab. It looks like a
PowerShell window: each command as the worker finishes it, with what happened (Done, What-If only, Skipped, or Failed with
Teams' own error text), and the command it is running now with how long it has taken. It follows new lines as they come;
**Pause scrolling** (or scrolling up) stops it jumping, **Follow new lines** starts it again. Close it with the cross; Run history
opens it again for any run (**Watch live** while it runs, **PowerShell transcript** afterwards, which shows every command of the
run).

- The window reads `GET /t/:id/deployments/:id` and `GET /t/:id/deployments/:id/changes?afterSeq=N` every 2 seconds while the run
  is going (only the changes after the last one it has), and once more when it ends. No websockets: the page polls, as the rest
  of it does.
- The command running now is `deployments.current_step` (`{ command, objectType, startedAt }`, tenant migration `0112`): the worker
  writes it just before sending each command and clears it once the command is recorded (`apps/worker/src/deployment-stop.ts`).
- The text is the same PowerShell as Planned changes and the exported script (`liveCommandText`, `liveLine` in
  `packages/shared/src/deployment-live.ts`). Any value whose parameter name looks secret (password, secret, token, credential,
  key) shows as `***`. Deployment commands carry no such values today; this keeps one added later off the screen.
- PowerShell's own output is not shown: the worker sends each command with its output thrown away, so what is shown is the
  result Voxshift records for it (the same as View changes) and the error text when one fails.

## Stopping a run

**Stop** (red, in the Live window) is the emergency brake for a run that is going wrong. It is offered while a run is running, to
the engineer who started it and to a Super Admin (`POST /t/:id/deployments/:id/stop`, permission `deployment:execute`, audited as
`deployment.stop_requested`). It asks first, saying plainly:

- the run stops after the command it is running now: Voxshift never stops a command part way through, so PowerShell is never killed
  mid-command;
- anything already done stays done in Teams; nothing is undone;
- an object may be left half set up, for example a call queue created but its resource account not linked yet, so what Voxshift
  knows about the tenant may be out of date;
- run Discovery and check Planned changes before deploying again.

How it works: Stop sets `deployments.stop_requested_at` / `stop_requested_by` (tenant migration `0112`; only while the run is
`running`; pressing it twice is the same as once). Before each command, and before each audio prompt import, the worker's one
update that writes `current_step` also reads the flag back; if it is set, the command is not sent and the run ends:

- status `cancelled`, with the summary of what it did so far (`finished_at` set, `current_step` cleared). A queued run can't be
  stopped (a scheduled one is cancelled on Run history instead), and a run that reaches its end first just completes: the final
  `completed` update only applies to a run still `running`.
- The re-check in Teams (Verifying a deployment) is **not** run: Stop means "send nothing more", and Discovery reads everything
  back anyway. The site's drift counts are worked out again, so rows the run did apply show as waiting for Discovery.
- Audio prompts imported for a queue command that was then not sent are forgotten, as when the queue command fails.
- The person who ran it gets the deployment email, as for any finished run, saying it was stopped and by whom. A service request's
  run is recorded on the request as not finished.
- The banner and Run history say **Deployment stopped** / `stopped`, "Stopped by <name>", what was done first, and the advice
  above (`runMessage`, `runStatusLabel`, `packages/shared/src/deployment-status.ts`). While the worker finishes the command in
  progress they say **Stopping…**.
- **Download rollback script** is offered for a stopped live run that applied something, as for a failed one.

## Settings that are PowerShell only

Microsoft documents these auto attendant and call queue parameters as available only in PowerShell (not shown in Teams Admin
Center). Voxshift designs, imports (Populate / Refresh from Teams) and deploys all of them.

**Call queue exceptions** (overflow, time-out, no agents), stored in the `overflow` / `timeout` / `no_agent_action` jsonb
(`CallQueueActionSettings`; Design & Build > call queue > Configure…):

- **Call priority** 1-5 when forwarding to another queue or auto attendant: `-<X>ActionCallPriority`.
- **Prompt before the redirect** when forwarding to a person (`-<X>RedirectPerson…`) or a personal voicemail
  (`-<X>RedirectVoicemail…`): text to speech (`…TextToSpeechPrompt`, `.redirectPrompt`) or an **uploaded audio file**
  (`…AudioFilePrompt`, `.redirectAudio {fileId, filename}`).

**Audio files** (tenant migration `0069`, `voice_audio_files`): uploaded with `POST /t/:id/build/audio-files` (WAV, MP3 or WMA,
up to 5 MB) and kept in the database so the worker can read them. Until a file has been imported to Teams the planner sends a
placeholder `<audio:id>`. In a live run the worker (`apps/worker/src/deployment-audio.ts`) imports the file with
`Import-CsOnlineAudioFile -ApplicationId HuntGroup` just before the queue command (Teams deletes an unused import after 48-72
hours), records the import as its own change, stores the Teams id in `teams_audio_file_id` and puts it in the command; if the queue
command then fails, the stored id is cleared so the next run imports again. A What-If keeps the placeholder. Once Teams has that
id on the queue, the plan matches. An audio prompt set in Teams but not designed is left alone (Voxshift cannot copy the sound).

**Access** (tenant migration `0068`, `voice-app-access.ts`; Design & Build > Access…):

- **Authorised users** (`authorized_users`, UPNs) and **hidden authorised users** (`hide_authorized_users`, a subset) on call
  queues and auto attendants: `-AuthorizedUsers`, `-HideAuthorizedUsers` (the hidden list is the PowerShell-only part).
- **Dial-by-name extension** on auto attendants (`user_name_extension`: None, Office, Department): `-UserNameExtension`.
- **Shared voicemail AI triage template** on call queues (`voicemail_triage_template_id`): `-SharedVoicemailTriageSettingsTemplateId`
  (Microsoft private preview).

A null column means not managed: the deployment leaves whatever Teams has, so rows made before these existed never remove anyone.
Only a set value is compared; an empty list clears it. Populate imports the live lists as UPNs, or leaves them null if anyone in
them cannot be named. Auto attendants set them on the `Get-CsAutoAttendant` instance before `Set-CsAutoAttendant`.

**Group agents** (tenant migration `0109`, `build_call_queues.distribution_lists`; Design & Build > call queue > Configure… >
Agent groups, and the Call Queue wizard): the Entra object ids of distribution lists, mail-enabled security groups or Microsoft 365
groups whose members answer, picked from Discovery's group list (`tenant_groups`, filled when Microsoft Graph is connected) and sent as
`-DistributionLists`. Null = not managed (Teams keeps its own groups); an empty list removes the live ones with an explicit `@()`. Compared
with live in any order. Populate / Refresh from Teams imports `DistributionLists`, and takes the queue's people from `Users` rather than
`Agents` when it has groups (`Agents` also lists every group member). A group not in the group list is a warning on the plan and a
`call_queue_group_unknown` validation issue. The diagrams list each group in the queue's agents box as "Group: name" (or its id), with the group's members under it when Discovery has
read them (see DISCOVERY.md, "Microsoft 365 groups"). In portrait the agents box sits beside the queue, on its left, so the queue's own lines
(overflow, time-out, no agents) leave from its bottom without crossing a long list of members; in landscape it stays under the queue. The
Service Handover pack builds the same diagram from what Teams has and names groups on the server, so its picture matches Design & Build's
"View diagram".
Teams channels (`-ChannelId`) are not modelled.

**On the call flow diagrams** (Design & Build and Discovery, `call-flow-graph.ts`): the settings that change what a caller meets are drawn,
both as designed and as read live from Teams. The **call priority** is written on the line to the target ("Overflow (priority 2)"; the live
diagram leaves out Teams' default of 3, which it reports on every forward to another voice app whether or not anyone chose it); the
**prompt before the redirect** is a "Caller hears" box between the queue and the person or voicemail (the spoken text, and/or the audio
file by name, or "Audio file" when only Teams' own id is known); the auto attendant's **dial-by-name extension** is a line on its box
("Dial by name also says: Department"; None adds nothing). Authorised users and hidden authorised users are who may edit a voice app, not
the path of a call, so they are not drawn; the shared voicemail triage template (private preview) is not drawn either.

Tests: `packages/shared/src/call-queue-extras.test.ts`, `voice-app-access.test.ts`; `tests/db/src/deployment/redirect-audio.db.test.ts`,
`voice-app-access.db.test.ts`. Microsoft notes that authorised users cannot edit a queue that uses call priorities.

## Voice apps: what they need, and Refresh from Teams

From a site review where a queue, its auto attendants and the main number went out in three separate runs, and eleven
Refresh from Teams clicks left no record of what changed.

**Needs column** (Design & Build, Auto attendants and Call queues tabs). Each row lists what it needs, each with whether it is
ready, in plain words:

- the call queues and auto attendants it sends calls to (menu options and operator, `collectAutoAttendantVoiceAppRefs`): ready
  when in Teams;
- the Microsoft 365 groups its shared voicemail goes to: ready once a group is chosen. A group Site Data named that is still to
  be made, or none chosen, is not ready (Voxshift never makes groups);
- its resource accounts, and for a queue any resource account of the site it redirects calls to: ready when in Teams.

"In Teams" is decided exactly as the deployment preview decides it: a voice app by its own live object (`resolveLive*State`),
a resource account by its account in Discovery's user list. Rules: `voiceAppNeeds` in `packages/shared/src/voice-app-needs.ts`
(pure, unit-tested); data: `siteVoiceAppNeeds` in `packages/db/src/voice-app-needs.ts`; API:
`GET /t/:id/build/voice-apps/needs?siteId=` (`build:read`). Read again after any change made on the page.

**Deploy with what it needs** (in the Needs list) opens Deployment for the site with the voice app and the rows it needs that are
not in Teams yet already ticked, so What-If or Deploy selected sends them in one run. The link carries the rows as `?select=`; the
Deployment page ticks those that are in its list of changes and selectable now (not still being sent or read back), then drops the
parameter so a reload doesn't tick them again (`apps/web/src/lib/deploySelect.ts`). Ticking only the voice app by hand still
brings in what it needs ("included automatically", above). A new resource account still only goes in the exported script (the
two-phase gate below).

**Refresh from Teams** (one row) and **Refresh all voice apps on this site** (above both tables) re-read auto attendants and call
queues made from a discovered voice app from what the last Discovery sync stored (`populateStructuredFromLive`), replacing their
settings. Both ask first, with the same words, and say to run a Discovery sync first if changes were just made in Teams Admin
Center. Afterwards a dialog shows, for each voice app, every setting that changed with its value before and after, or "No
changes" (`autoAttendantRefreshChanges` / `callQueueRefreshChanges` in `packages/shared/src/voice-app-refresh.ts`). The same list
is kept in the audit entry (`build.voice_app_refreshed`, `detail.changes`, at most 100; `allOnSite` for the site-wide refresh).
The site-wide refresh (`POST /t/:id/build/voice-apps/refresh` `{site_id}`, `build:write`) runs the live pass once for all of
them and skips, with the reason, a row held by a service request or one not made from a voice app found in Teams. A voice app the
last Discovery sync no longer found is left as it is and says so.

## Drift

A **drifted** row is a Design & Build row that was deployed, has not been edited since, and no longer matches Teams: someone
changed it in Teams Admin Center or PowerShell after the deployment. Rules: `packages/shared/src/drift.ts` (`classifyDrift`,
unit-tested); data: `packages/db/src/drift.ts`.

- The plan is `previewSiteChanges` (`packages/db/src/preview.ts`), the same preview Planned changes shows, now shared by the API
  and the worker. A row is drift when it plans commands, its latest live run that touched it applied something and failed
  nothing (`deployment_changes.object_id` is the build row id), `updated_at` is not after that run, and a completed Discovery
  sync finished after it. Deployed but not synced since = `awaiting_sync`. Edited since = a pending design change, not drift.
  Never deployed = a design, not drift (a row imported from Discovery and changed in Teams before it was ever deployed is not
  reported).
- A user's or common area phone's voicemail and calling-settings commands are planned whenever Discovery has not read those
  settings yet (`voicemail_enabled` / `calling_settings` null), so they are not evidence of drift (`driftEvidence`); only
  commands for settings Discovery has read count. `DriftRow.cmdlets` lists the evidence.
- **What differs:** each planned command carries `differences`: the setting, the design's value and Teams' value, written by the comparison that planned it (`CmdletInvocation.differences` in `deployment.ts`), so the report can't disagree with what would be sent. The Drift tab shows them as a table for every kind of row, and Planned changes names them for a call queue or auto attendant. A value of "Not read yet" means Discovery hasn't read that setting. If the planner can't name a setting, the tab says so.
- **Check before acting:** drift means the two differ as Voxshift reads them. It's usually someone changing Teams, but a value Voxshift misreads looks the same (Glasgow's four queues in November 2026 were a misread `NoAgentApplyTo`), and Accept into design would copy a misread value into the design.
- **When it is worked out:** after every completed Discovery sync, for every site with a live run (the worker,
  `discovery/run.ts`), saved in `deployment_drift`; after every live deployment run for its site; and when the Drift tab opens
  (`GET /t/:id/deployments/drift?siteId=`). The Deployment sites list shows the saved count.
- **Email:** the Discovery-complete email lists the sites with drift and how many rows (same opt-out as the email itself).
- **Planned changes** marks a drifted row "changed in Teams".
- **Accept into design** (`POST /t/:id/build/drift/accept`, `build:write`): an auto attendant or call queue is refreshed from its
  discovered object (Refresh from Teams); a user or common area phone takes its live calling settings and voicemail
  (`applyLiveVoiceSettings` with `overwrite`). A number, Enterprise Voice or policy difference is not taken (numbers go through
  the number inventory): the answer lists what still differs. Resource accounts and shared calling policies: put back, or edit in
  Design & Build. Audited as `build.drift_accepted`.
- **Put back** ticks the rows on Planned changes, where the normal What-If and Deploy apply the design again.

## Rolling back

Voxshift never undoes a run by itself. For any finished live run that applied
something (completed, failed part-way, or stopped with Stop), Run history offers **Download
rollback script** (`GET /t/:id/deployments/:id/rollback-script`, audited as
`deployment.rollback_script_downloaded`): a PowerShell script for the engineer
to review and run themselves.

**Where "before" comes from.** The executor doesn't read anything back, so as
each user / CAP / resource-account cmdlet runs, the worker records in
`deployment_changes.before` what that cmdlet is about to change, taken from
the same Discovery snapshot the plan was diffed against
(`identityBeforeState`, `beforeStateResolver`): the previous LineUri +
Enterprise Voice state (and the number's type, from Discovery's phone number
inventory - needed to reassign it), the previous per-user policy (null =
Global), or the previous voicemail on/off + language (only when a Validate
check had read it). It is tagged `source: 'discovery_snapshot'`. Runs from
before this existed have empty `before` and get nothing reversed.

**What the script does** (`planRollback` / `renderRollbackScript`,
`packages/shared/src/deployment-rollback.ts`), newest change first, rendered
with `renderStatement` so values are quoted the same way as a deployment:

- New number -> reassigns the previous number with its type; if the person
  had no number, removes the new one (`-RemoveAll` when Enterprise Voice was
  also off before).
- Enterprise Voice switched on (Shared Calling) -> switches it back off.
- Revoke (`Remove-CsPhoneNumberAssignment -RemoveAll`) -> reassigns the
  previous number, or switches Enterprise Voice back on.
- `Grant-Cs*Policy` -> grants the previous policy; a previous Global is
  `-PolicyName $null` (see `isGlobalPolicyName` above).
- Voicemail -> previous on/off (+ language).
- `New-CsUserCallingDelegate` -> `Remove-CsUserCallingDelegate` (an applied
  one can only have been added by this run - the cmdlet fails on a duplicate).
- E911 (C3): a number's emergency location set on its own
  (`Set-CsPhoneNumberAssignment -TelephoneNumber -LocationId`) -> the location
  it had before (read from Discovery's number inventory when the run planned
  it), or `'null'` when it had none (Teams allows that for Direct Routing and
  Operator Connect numbers only). A civic address or place the run created ->
  `Remove-CsOnlineLisLocation` / `Remove-CsOnlineLisCivicAddress` by the id read
  back when it was created; Teams refuses while a number or user still uses it.

**What it can't reverse** is listed in the script's header comments instead
of guessed at: anything with no recorded before-state, a previous number of
unknown type (with the command to finish by hand), emergency locations,
call forwarding / call group settings, Call Queue / Auto Attendant / Shared
Calling policy creations and changes, and resource accounts created by hand
from the exported `New-CsOnlineApplicationInstance` script. Failed commands
changed nothing and are left out. Like the exported script it stops at the
first error, and every command is safe to repeat.
