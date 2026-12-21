# Design & Build

Version 1.3, 21 December 2026.

Design & Build holds the target design for each site: the users, common area phones, resource accounts, shared calling,
call queues and auto attendants a deployment will set up in Teams. How a design is deployed is in
[DEPLOYMENT.md](DEPLOYMENT.md); the tables behind it are in [DATA-MODEL.md](DATA-MODEL.md). This page covers what the
Design & Build tabs do that those two do not.

## Sorting and filtering lists

The paged lists on Design & Build, Site Data and Discovery are sorted and filtered on the server, so both work on the
whole list, not only on the page on screen. The same headings are used on the Deployment page and on Discovery's
Devices tab and Licences & costs lists, which hold every row already and so sort and filter in the browser.

- **Sort**: click a column heading. The first click sorts A to Z (or smallest first), the second Z to A, the third goes
  back to the list's own order. Text sorts ignoring case and spaces at either end; empty cells always come last. Rows
  that tie keep a fixed order, so paging through a sorted list never shows a row twice or misses one.
- **Filter**: the filter button at the right of a heading. A text column has a box ("contains", any case); a column with
  a short set of values lists them to tick (for policies, waves, models and the like, the values the list actually
  holds, up to the first 100). Every filter can also keep empty or not empty cells. Each filter shows as a chip above
  the list, removed with its cross; **Clear filters** removes them all. Filters on different columns all apply (and);
  values ticked in one column are any of them (or).
- Sorting or filtering goes back to page 1. The search box, ticked rows, Columns and paging work as before; a row ticked
  and then filtered out stays ticked.
- **Export all (N)** on Users and Common area phones exports the rows the list shows - search, filters and sort - and N
  says how many that is.

**Validation (Users and Common area phones).** A row's validation is worked out when the list is read (against the last
Teams check), not stored, so the list cannot be put in order by it: the heading says so and points at the Validation
issues tab. It can be filtered (Has issues, Blocking issues, Not in tenant, Disabled account, No issues): the server
validates the site's rows that match the other filters and search, keeps those that pass, then pages them. That is the
same work the Validation issues tab already does for a whole site, so it stays quick.

**Emergency location** filters by place but does not sort (it is stored as a place id, not a name).

**Discovery.** A customer can have 50,000 users, so every Discovery list a person pages through sorts and filters on the
server: Users, Resource accounts, Phone numbers, Policies, Voice routing, Emergency, Voice apps, M365 groups and Changes.

- **Users**: UPN, name, type, account (enabled or disabled), Enterprise Voice, number, number type (from the numbers
  Teams has), features (tick one or more; an account with any of them is kept), calling policy, voice routing policy,
  dial plan, department, usage location, Site Data (linked or not) and site (from number). The list's own order is
  unchanged when nothing is chosen. The Type and Voice filters replace the old account type drop-down and "Voice-enabled
  only" tick box; disabled accounts are still listed (the Account filter narrows to either), and the search box works
  with every filter. **Features** can be filtered but not sorted (an account has several). **Site (from number)** is
  worked out from the number ranges each time, as the column shows it, so it filters but does not sort: the server works
  out which accounts' numbers point at the ticked sites (only accounts with a number, a short list however big the
  tenant) and keeps those.
- **Object lists** (numbers, resource accounts, voice apps, voice routing, emergency): every column shown, the Site Data
  site a voice app or resource account is on (**Site**: the site it is on, not the suggestion), and **Last seen**.
- **Policies**: type, name and scope (Global or per-user); the Type filter replaces the policy type drop-down.
- **Changes**: type, name, change and the fields that changed (tick a field to see what changed it); the Type filter
  replaces the type drop-down, the run picker stays.
- **M365 groups**: name, mail, object ID and when it was last synced.

The Licences & costs download follows an open list's sort and filters (that finding's sheet has the rows the list
shows); a closed list's sheet has all of them. The Discovery columns are in
`apps/api/src/modules/tenant-discovery/discovery-lists.ts`; the values to tick come from
`GET /t/:tenantId/tenant-discovery/column-values/<list>?column=` (`users`, `objects` with `type`, `policies`, `changes`
with `runId`, `groups`), with the same read permission as the lists. The web side is `useServerList` in
`components/listControls.tsx`. Measured at 50,000 users (embedded Postgres 16 on a laptop): any sort or filter on the
Users list takes 10 to 70 ms a page, so no new index was needed (`tests/db/src/lists/discovery-list-speed.db.test.ts`
with `LIST_SPEED=1` repeats it).

Which columns sort and filter is decided on the server for each list, by a list of allowed columns
(`apps/api/src/common/list-query.ts`, with the columns in `build.service.ts`, `data-collection.telephony.service.ts` and
`data-collection.service.ts`). A sort or filter on any other column is refused (400). The request is the list's usual
query plus `sort=<column>&dir=asc|desc` and one `f.<column>=<value>` for each value (`__blank` and `__notblank` for
empty and not empty); the values to tick come from `GET .../column-values/<list>?column=<column>` with the same
filters. The web side is `components/listControls.tsx`; a column joins in by giving its `ColumnDef` a `list` entry.
Besides text, a column can sort as a number, a yes/no or a date, and a column holding several values (a user's
features, the fields a change touched) filters by any of the ticked ones and is never sorted.

## Export to Excel (Users and Common area phones)

Both tabs have an export button in their toolbar for anyone who can open the site in Design & Build (it changes nothing,
so it is there in a read-only view and on a service request's Design tab too).

- **Export selected (N)** when rows are ticked: exactly those rows, whatever the search box says now.
- **Export all (N)** when none are ticked: every row the list shows, across all its pages, with the list's search, column
  filters and sort (and on Users, the Handset filter). On a service request's Design tab that is the request's rows.

The file is one sheet named after the tab, one row per user or phone, every cell text (so a phone number keeps its `+`),
with filters on the headings. It is called `<site code>-design-users-YYYY-MM-DD.xlsx` or
`<site code>-design-common-area-phones-YYYY-MM-DD.xlsx`.

The columns, in order:

| Columns | What is in them |
|---|---|
| UPN, Name | the account and the person's (or phone's) name |
| Common area phones only: Phone model, Function, Device config profile, MAC address, Serial number, Location in office, LAN jack socket ID | the device details from the row |
| Phone number, DID (not yet in inventory), Extension, Number type, Revoke Enterprise Voice, Migration wave | the number design; Number type in words (Direct Routing, Calling Plan, Operator Connect) |
| Emergency location | only while E911 is on for the site: the row's place, or "Site default" |
| One column per policy | every policy in the edit dialog, with the dialog's own names (Voice Routing Policy, Dial Out Policy, ...); empty when no target is set |
| Voicemail, Voicemail language | On / Off, and the language's name |
| Call forwarding, If a call is unanswered, Busy on busy, Call group, Delegates | the calling settings in words, for example "Also ring alex@contoso.test", "Go to voicemail after 20 seconds (the default)", "In order: ..."; each delegate with what they may do, one per line |
| Users only: Handset needed, Handset model, Handset installed | from the Site Data record |
| Linked to Site Data | whether the row came from a Site Data record |
| Users only: Site Data: requested number, caller ID, voicemail, voicemail language | what the customer asked for in Site Data, for comparison |
| Service requests | the requests the row was designed for (SR-0042, ...) |
| Comments | |
| In Teams, Enterprise Voice in Teams, Number in Teams | from the last Validate check; empty when it has not run |
| Policies that will change | each policy whose target differs from Teams: "Voice Routing Policy: (none) → UK-Routing" |
| Validation, Validation issues | "Not checked yet", "No issues" or "1 blocking, 2 warnings"; then each issue with its explanation, one per line (the same list as the Validation issues tab) |

The columns are decided in `packages/shared/src/build-export.ts` (tested in `build-export.test.ts`); the button is
`apps/web/src/pages/build/buildExport.tsx`. It reads the rows through the tab's own list endpoint
(`GET /t/:tenantId/build/users` or `.../caps`), 200 at a time, so the export shows the same data as the screen and
needs no new permission.

### Build log

- 1.0 (21 December 2026): Export to Excel on the Users and Common area phones tabs.
- 1.1 (21 December 2026): sorting and filtering the whole list, on Design & Build, Site Data and Deployment.

## Compare with Teams (Users and Common area phones)

Each user and common area phone row has a **Compare with Teams** button (the compare icon, next to Edit) for anyone who can
read Design & Build and Discovery (engineers and Super Admins). Comparing only reads, so the button is also there when the
rows can't be edited: for someone without `build:write`, and on a service request's Design tab once the request is locked
(designed & built, deployed, cancelled or declined). It opens the designed values next to what Teams has for that sign-in
address now, from the last Discovery sync:

- the account (switched on, switched off, or not in Teams), Enterprise Voice, phone number, number type and emergency
  location;
- every policy in the edit dialog, and where the design and Teams name different policies, the settings inside them that
  differ (the same detail Compare users gives);
- call forwarding, unanswered calls (with the Voxshift default when it applies), when busy, call group and delegates (these
  two only when either side has one);
- voicemail and its prompt language.

Above the table, every difference is listed in plain words, for example "Voice Routing Policy - Design: UK-International -
Teams: UK-National", with any warnings (not in Teams, switched off, settings not read yet, why a deployment would leave the
row out). **Show only what differs** is on by default.

**It never disagrees with Planned changes.** Whether a setting differs is the deployment planner's answer, not a second
comparison: the API plans the row with `planIdentityRows` (`packages/db/src/plan-rows.ts`, the same planner a deployment
run and Planned changes use) and marks a row "deployment changes this" exactly when a planned command changes that setting.
The commands themselves are at the bottom of the dialog. A few rows the planner never changes are shown for information
and say so: an account that is switched off or missing (a deployment does not create or switch on accounts), and the
same number with another number type (the type is only set with the number). A setting left out of the design is never a
difference: a deployment leaves it as it is.

**Another person.** The dialog can also compare the design with another person in the tenant, for example a colleague set
up the way this person should be. The picker offers switched-on accounts only. Values are compared as written (nothing is
planned against another person); the phone number is shown but never counted, and a setting the design leaves out counts
as a difference only when the colleague has something other than the default.

`GET /t/:tenantId/tenant-discovery/compare/design?sheet=users|caps&rowId=&with=` (`tenantdiscovery:read` and
`build:read`; `VoiceCompareService.design`). The comparison is `compareDesignWithProfile` in
`packages/shared/src/design-compare.ts` (tested in `design-compare.test.ts`); the dialog is
`apps/web/src/pages/build/compareWithTeams.tsx`. Database tests: `tests/db/src/discovery/compare-design.db.test.ts` (including
a row on a locked service request: a request's rows are ordinary Design & Build rows, so the same route and permissions
cover them).

The button is a list's `readRowAction` (`PagedSection` in `apps/web/src/components/records.tsx`): a button that only reads
the row, shown on every row whether or not the list can be edited. `extraRowAction` stays for buttons that change
something, which show only beside Edit and Delete. Tested in `apps/web/src/components/recordTableActions.test.tsx`.
