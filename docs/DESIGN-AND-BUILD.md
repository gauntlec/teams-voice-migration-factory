# Design & Build

Version 1.0, 21 December 2026.

Design & Build holds the target design for each site: the users, common area phones, resource accounts, shared calling,
call queues and auto attendants a deployment will set up in Teams. How a design is deployed is in
[DEPLOYMENT.md](DEPLOYMENT.md); the tables behind it are in [DATA-MODEL.md](DATA-MODEL.md). This page covers what the
Design & Build tabs do that those two do not.

## Export to Excel (Users and Common area phones)

Both tabs have an export button in their toolbar for anyone who can open the site in Design & Build (it changes nothing,
so it is there in a read-only view and on a service request's Design tab too).

- **Export selected (N)** when rows are ticked: exactly those rows, whatever the search box says now.
- **Export all** when none are ticked: every row the list holds, across all its pages, with the list's search and filters
  (on Users, the Handset filter). On a service request's Design tab that is the request's rows.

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
