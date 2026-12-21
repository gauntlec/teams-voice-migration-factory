# Incident management (design and build plan)

Status: **design approved for build in chunks** - see the [build log](#build-log) at the
bottom for what has shipped. Each chunk below is sized for one usage window, is
shippable on its own, and ends with a deploy and a live check.

Incident management is for a **Teams Voice managed service**: something that worked
has stopped working, or is working badly (calls failing, poor audio, an auto attendant
playing the wrong greeting). It sits beside Service Requests, which are planned
changes. It is built for three kinds of worker: customers raising incidents, MSP
engineers working them, and **AI agents** working them alone or alongside people.

## 1. What the market leaders do (and what we take)

| Product | What it does well | What Voxshift takes |
|---|---|---|
| **ServiceNow** | Priority is calculated from **impact x urgency** (P1-P4/5); SLA timers with pause conditions and breach escalation; a separate **major incident** track with a workbench (comms, bridge link, affected items, child incidents); incidents link to **problem** records so a fix removes the cause, not just the symptom. | Impact x urgency matrix; SLA clocks that pause on "waiting"; major incident with child incidents; problem records. |
| **Jira Service Management / Opsgenie** | Alerts map to **business services**; related alerts group into one incident; **severity** tiers (SEV1/SEV2 are "major"); stakeholders follow progress by notification or a status page; **post-incident review** with corrective actions tracked as work items. | Site/service as the affected "service"; alert grouping by dedup key; stakeholder subscriptions; post-incident review with follow-up actions. |
| **PagerDuty** | A tight lifecycle (**triggered -> acknowledged -> resolved**); a **dedup key** so repeated alerts append to one incident; responders added mid-incident; every lifecycle event is a hook that automation and AI agents subscribe to; agents ack when they start, resolve when a runbook succeeds. | Acknowledge as the "someone owns this" signal; dedup keys for monitoring intake; an events feed and webhooks; agents acknowledge, claim and resolve like people do. |
| **incident.io / Freshservice / Zendesk** | Roles on an incident (lead, comms); a clean public/internal timeline; configurable priority matrix; customer portal with plain status names; collaboration (swarming) on a ticket. | Incident lead and comms roles on major incidents; public vs internal notes (already in Service Requests); customer-friendly status labels; add-a-collaborator. |

Sources: ServiceNow incident management docs and community; Atlassian incident
management handbook and Opsgenie pages; PagerDuty Events API semantics; Freshservice
priority matrix docs; Microsoft Learn Teams voice troubleshooting modules and Direct
Routing monitoring docs.

**What we deliberately don't build:** paging/on-call rotas and phone alerting (the MSP
already has tools for this - we accept alerts in and notify by email/webhook), a full
CMDB, and a public status page for the whole internet. Customers see their own
incidents and customer-wide notices inside Voxshift.

## 2. How it fits Voxshift

Same shape as Service Requests so engineers already know it, and so we reuse rather
than rebuild:

- **Per customer switch**: incidents ride on the existing **Managed Services** switch
  (`platform.tenants.managed_services_enabled`). Settings live in a new
  `platform.tenants.inc_settings` jsonb (targets, matrix, contacts) like `sr_settings`.
- **Tenant schema tables** (per-customer Postgres schema): `incidents`,
  `incident_events` (timeline), `incident_items` (affected sites/users/numbers and
  linked service requests / deployments), `incident_watchers`, `incident_updates`
  (major incident customer updates), `problems`, `incident_actions` (agent proposals).
  Numbered `INC-0001` per customer, as `SR-0001`.
- **Operations-mode sites only**, and **site contacts** only see incidents on their
  own sites, exactly as for service requests.
- **MSP queue**: one queue across all customers of an MSP (`inc:msp`), built the same
  way as `/msp/service-requests`, plus a **Major incident board**.
- **Email**: the existing worker mail queue and branded templates; new `incident_*`
  templates (section 6).
- **Timeline actors** gain a type: `user`, `agent`, `system`. Everything an agent
  does is attributed, labelled "AI" in the UI, and audited.

### Permissions (new, in `packages/shared/src/rbac.ts`)

| Key | Meaning | Roles |
|---|---|---|
| `inc:read` | See this customer's incidents | SUPER_ADMIN, PROJECT_MANAGER, ENGINEER, CUSTOMER |
| `inc:create` | Raise an incident, comment, confirm or reopen your own | same |
| `inc:manage` | Triage, assign, change priority/status, internal notes, link, merge, declare major | SUPER_ADMIN, ENGINEER |
| `inc:msp` | MSP incident queue across an MSP's customers | SUPER_ADMIN, ENGINEER, PROJECT_MANAGER |
| `inc:agent` | Held only by agent principals (section 7), never by a role | agents |

## 3. The incident

### Status

```
New ──▶ In progress ──▶ Restored ──▶ Resolved ──▶ Closed
 │         │  ▲            │  ▲ (customer: "still broken")
 │         ▼  │            ▼  │
 │      On hold ◀──────────┘  │
 └─ Cancelled / Duplicate ◀───┘ reopen (7 days) from Resolved
```

- **New**: raised, nobody has acknowledged it. First-response clock runs.
- **In progress**: acknowledged by an owner (person or agent). Acknowledging stops the
  response clock.
- **On hold** with a required reason: **Waiting on customer**, **Waiting on carrier**,
  **Waiting on Microsoft**, **Waiting on vendor** (SBC/handset). Pauses the resolution
  clock, like Service Requests' "waiting".
- **Restored**: service is working again (workaround or fix) but the cause isn't
  closed. Stops the **restoration** clock; keeps the incident open for monitoring.
- **Resolved**: cause understood and fixed; customer is asked to confirm. Auto-closes
  after 5 days with no reply. The customer can say "still broken" -> back to In progress.
- **Closed**, **Cancelled** (raised in error), **Duplicate** (merged into another).

Customers see plain names: Received, Being worked on, Waiting on you / Waiting on
others, Service restored, Resolved, Closed (`INC_STATUS_CUSTOMER_LABELS`).

### Priority = impact x urgency

The customer picks **impact** and **urgency** in plain words; priority is calculated
(`incidentPriority(impact, urgency)`, pure and unit tested) and staff can override it
with a reason.

| Impact (who is affected) | Urgency (what can't they do) |
|---|---|
| Just me / one person | Cannot make or receive calls |
| A team or several people | Calls work but badly (quality, wrong routing) |
| A whole site | A feature is broken (voicemail, forwarding, menus) |
| The whole company | A question or cosmetic problem |

Rules layered on top: anything in **Emergency calling** is raised as **P1** regardless
of the matrix; a whole-company impact with "cannot make or receive calls" is P1.
Default matrix (editable in settings):

| | Cannot call | Badly | Feature broken | Question |
|---|---|---|---|---|
| Whole company | P1 | P2 | P3 | P4 |
| Whole site | P1 | P2 | P3 | P4 |
| Team | P2 | P3 | P3 | P4 |
| One person | P3 | P3 | P4 | P4 |

### Targets (defaults, calendar hours; editable per customer)

| Priority | Respond | Restore | Resolve | Cover |
|---|---|---|---|---|
| P1 | 15 min | 4 h | 8 h | 24x7 |
| P2 | 1 h | 8 h | 24 h | 24x7 or business hours per customer |
| P3 | 4 h | 24 h | 72 h | business hours |
| P4 | 8 h | - | 120 h | business hours |

Business-hours coverage needs a per-customer working calendar (timezone, hours,
holidays) - part of chunk 3. Clocks pause while on hold (except P1 "waiting on
Microsoft/carrier", which keeps running because the customer can't act on it - a
setting).

### Categories (Teams Voice)

Two levels, defined once in `packages/shared/src/incidents.ts` (`INC_CATEGORIES`) like
`SR_TYPE_DEFS`, so the form, validation, routing and bot runbooks all read one list.
Each category carries: label, plain-language help, the diagnostic questions the form
asks, a default priority floor, the skill it routes to, and which agent runbooks may
help.

| Category | Sub-categories | Notes |
|---|---|---|
| **Call failure & routing** | Can't make outbound calls · Can't receive inbound calls · Calls go to the wrong place · Busy / fast-busy / "number not in service" · International or premium blocked · Calls drop mid-call | Asks: direction, calling and called number, time (with timezone), error heard or shown, one or all users. SIP / Microsoft diagnostic codes captured as a field. |
| **Call quality** | Choppy or robotic audio · One-way or no audio · Echo or feedback · High latency · Quality bad on wifi / remote only | Asks: network type, location (site / home / VPN), device, example calls. Links to Call Analytics / CQD. |
| **Emergency calling** | Emergency call failed · Wrong location delivered · Callback number wrong · Notification not received · Location-based routing | Always P1. Form shows "If a life is at risk, use another phone to call emergency services now." |
| **Direct Routing / SBC / carrier** | SBC offline or OPTIONS failing · Certificate expired / expiring · Carrier trunk down · Channel capacity · Media bypass / TLS · SBC firmware or config | Staff-raised or monitoring-raised mostly; customers can still report "all calls failing". |
| **Numbers & porting** | Number not working · Caller ID wrong · Port delayed or failed · Number assigned to the wrong person · Number range / DID issue | Links to the number inventory and number-port records. |
| **Users, licences & policies** | No dial pad / no calling · Licence (Phone System) missing · Calling policy or voice routing policy · Voicemail not working · Call forwarding / simultaneous ring · Delegation / boss-admin | Reads the discovered user. |
| **Call queues & auto attendants** | Queue not ringing agents · Wrong agents or routing · Greeting / menu wrong · Hours or holiday schedule wrong · Overflow / timeout wrong · Resource account problem | Links to the queue / AA and its resource account. |
| **Devices & Teams client** | Desk phone won't sign in or provision · Common area phone issue · Teams client problem · Headset / audio device · Teams Rooms · Firmware | Links to CAP records. |
| **Voicemail & recording** | Voicemail not delivered · Greeting problem · Transcription · Call recording / compliance recording · Analytics | |
| **Microsoft service / platform** | Suspected Microsoft outage · Admin centre issue · Licensing / tenant setting | Staff check the Microsoft service health before working. |
| **Voxshift** | A deployment failed · Tenant connection problem · Wrong data in Voxshift | Routed to the platform team, not the customer's engineers. |
| **Something else** | | Free text. |

## 4. Customer view

Route `/incidents` (shown only when Managed Services is on, like Service Requests).

- **Raise an incident**: a guided form, not a blank box. Pick what's wrong
  (category, then sub-category, in plain words) -> pick the **site** (operations-mode
  sites only) -> who is affected and what they can't do (impact and urgency, with the
  resulting priority shown in words, e.g. "We'll treat this as high priority") ->
  the category's own questions -> **example calls** (repeatable: date/time, from, to,
  what happened) -> description -> attachments -> best contact number. Pickers use
  discovered data (people, queues, auto attendants, numbers) as in Service Requests.
- **Similar incidents banner**: before submitting, "We're already working on a
  problem at your Reading site - subscribe to it instead?" (matches open incidents and
  major incidents on the same site/category; subscribing adds you as a watcher).
- **My incidents / My site's incidents**: list with plain status, priority and "next
  update by" time. Open one: summary, updates from the team, conversation, attach more,
  **Confirm fixed** / **Still broken**, **Add people to keep informed**.
- **Customer-wide notices**: a banner for declared major incidents ("We're aware of a
  problem affecting calls at Reading - next update 14:30").
- Customers never see: internal notes, agent reasoning, linked deployments, other
  customers, who internally is assigned beyond a display name, raw diagnostics.

## 5. Admin / engineer view (aligned to the MSP, as Service Requests)

- **Per customer** `/incidents`: same page, staff mode - summary tiles (Open, New and
  unacknowledged, At risk, Overdue, Major, Waiting, Assigned to an agent), filter by
  category, priority, site, assignee (people **and** agents), SLA state.
- **Incident page**: header with priority/status/SLA clocks; Overview (details, example
  calls, affected items); Timeline (public + internal, filter by actor type); Actions
  tab (agent proposals awaiting approval, run results); Linked items (service requests,
  deployments, number ports, problem, parent/child incidents); Diagnostics (chunk 6).
- **MSP queue** `/msp/incidents` (`inc:msp`): every customer of the MSP, most urgent
  first (priority, then SLA), "Assigned to me", assign / reply / note from the queue
  without opening the customer, same scoping rules as `/msp/service-requests`.
- **Major incident board** `/msp/incidents/major`: declared major incidents with
  status, lead, comms owner, next-update clock, child incidents, bridge link, latest
  customer update.
- **Reports**: raised / restored / resolved per month, MTTA (time to acknowledge), MTTR,
  SLA met by priority, by category and by site, repeat incidents, top problems, how
  many were fixed by an agent alone / with a person / by a person.

### Major incidents and problems

- **Declare major** (P1, or engineer's call): sets an incident lead and a comms owner,
  creates a **customer notice**, starts the update cadence (P1: every 30 minutes;
  reminders to the comms owner, escalation if missed). Related incidents are linked as
  **children**; closing the parent offers to resolve the children with the same note.
- **Problem record**: an incident that needs root cause ("SBC certificate renewal
  process keeps slipping") links to a `problems` row with owner, root cause,
  workaround, status (Investigating / Known error / Fix planned / Resolved), and the
  incidents under it. Known errors show on matching new incidents so engineers and
  agents can apply the known workaround.
- **Post-incident review** for major incidents: template (what happened, timeline
  pulled from the incident, cause, what worked, what didn't, corrective actions with
  owners and dates). Actions can be raised as Service Requests. Reviews can be shared
  to the customer once approved.

## 6. Email workflows

All use the customer's branding and link to `/incidents/:id`, through the existing
worker mail queue and `apps/worker/src/mail/templates.ts` (new templates, each with a
text version). Recipient rules mirror Service Requests: customer-side mail goes to the
reporter and watchers; team-side mail goes to the assignee or the whole team when
unassigned. Agents are never emailed; they get events (section 7).

| When | Template | To |
|---|---|---|
| Raised | `incident_created` | Reporter ("we've got it, INC-0042, priority High, we'll update you by 14:30"); team: engineers + Super Admins (+ MSP on-call list) |
| Acknowledged / assigned | `incident_status_changed` / `incident_activity` (`assigned`) | Reporter, new assignee |
| Public update from the team | `incident_message` (`update` / `question` / `reminder`) | Reporter + watchers; question = waiting on customer, reminded every 3 days, max 3 |
| Customer replies | `incident_activity` (`replied`) | Assignee or team |
| Priority changed | `incident_status_changed` (`priority`) | Reporter + watchers (with the reason if public) |
| Service restored | `incident_message` (`restored`) | Reporter + watchers |
| Resolved | `incident_resolved` | Reporter: **Confirm fixed** / **Still broken** (signed links, no login needed to answer, then lands in the app) |
| Auto-closed / reopened | `incident_status_changed` | Reporter / team |
| Major declared | `incident_major` | Customer stakeholders list (setting), watchers, team |
| Major update due / missed | `incident_activity` (`update_due`) | Comms owner, then lead |
| Target at risk / missed | `incident_activity` (`sla_warning` / `sla_breached`) | Assignee or team (P1 also the MSP escalation list) |
| Agent needs a decision | `incident_activity` (`agent_proposal`) | The human the proposal is routed to |
| Post-incident review shared | `incident_review` | Customer stakeholders |
| Customer-wide notice | `incident_notice` | Subscribed customer contacts |

Settings per customer: stakeholder distribution lists (by priority), whether watchers
get internal-priority changes, quiet hours for P3/P4 team mail. Later (chunk 8):
**inbound email** - replying to a notification adds a comment (reply token in the
address), and a dedicated mailbox raises incidents.

## 7. AI agents and engineers working together

### Principles

1. **Agents are first-class workers, not users in disguise.** They have their own
   identity, credentials, permissions and audit trail, and appear in assignee pickers,
   the timeline and reports labelled as agents.
2. **Autonomy is earned and scoped.** Every agent has an autonomy level per action class
   per customer. Default for everything is *suggest*.
3. **Humans can always take over.** One click revokes the agent's claim and pauses its
   automation on that incident.
4. **Nothing an agent does is invisible or irreversible-by-default.** Customer-facing
   words and any change to a live tenant need either approval or a pre-approved
   template/runbook with guardrails.
5. **Same API for all agents.** First-party agents we build and a customer's or the
   MSP's own agents use the same interface.

### Agent principals

New platform table `agents`: id, name, kind (`triage` / `diagnostic` / `resolver` /
`comms` / `monitor` / `general`), owning MSP (or one customer), status (active /
paused / disabled), model/vendor label, created by. `agent_tokens`: hashed secrets
shown once, expiry, last used, scopes (`inc:read`, `inc:note`, `inc:update`,
`inc:propose`, `inc:act`, `sr:read`, `sr:propose`, `sr:act`, `diag:run`), customer
allow-list, IP allow-list (optional). Tokens are sent as `Authorization: Bearer
vxs_agent_...` and handled by a new guard alongside `JwtAuthGuard`; they can never
reach user, tenant or billing endpoints. A Super Admin **kill switch** disables one
agent, all agents on a customer, or all agents.

### Autonomy levels

| Level | Meaning |
|---|---|
| 0 Observe | Reads incidents and the events feed; writes nothing |
| 1 Suggest | Adds internal notes and **proposals** (a structured next action); a human accepts or rejects |
| 2 Act with approval | Performs an approved proposal itself (e.g. runs a read-only diagnostic, sends a drafted update, runs a What-If) |
| 3 Act alone within guardrails | Performs allow-listed runbook actions without waiting (acknowledge, categorise, link duplicates, set on-hold, post a templated update, run read-only diagnostics, close confirmed-fixed incidents) |

Levels are configured per agent, per customer, per **action class**: `triage`,
`internal_note`, `customer_update`, `diagnostic_read`, `change_whatif`, `change_deploy`,
`resolve`. `change_deploy` is capped at level 2 unless a Super Admin explicitly raises
it for a named runbook on a named customer. Customer-visible text from an agent is
level 2 until a template is allow-listed.

### Working an incident together

- **Intake and triage**: a *monitor* or *triage* agent can create or enrich an incident
  (category, impact guess, duplicate detection, known-error match, related deployments
  in the last 7 days, affected users/numbers pulled from discovery). It acknowledges and
  assigns to itself or to the right human skill group.
- **Claims (leases)**: whoever works an incident holds a **claim** (person or agent) with
  a short lease the worker must renew while active (`incident_claims`: holder, started,
  expires, note). A second worker sees "Worked by Resolver-bot, lease ends 14:12" and
  can *join as collaborator* (comment only) or *take over*. A person taking over
  revokes the agent's claim, the agent receives `claim.revoked`, and further writes
  from it are refused (409) until handed back.
- **Handoff packet**: when an agent hands to a human (or back) it writes a structured
  summary: what was tried, what was found, evidence links, confidence, recommended next
  step. Shown at the top of the Actions tab.
- **Proposals**: `incident_actions` rows - kind, parameters, rationale, risk, who must
  approve, state (proposed / approved / rejected / running / done / failed / expired),
  result. UI shows pending proposals with Approve / Reject / Edit; approving by a human
  records who. Two-person rule optional for `change_deploy`.
- **Collaboration**: humans can @-mention an agent in an internal note or assign to it;
  the agent gets the event and replies on the timeline. Agents can ask a human a question
  (internal note with a `question` flag and a notification), and the human answers in the
  same place.
- **Stuck detection**: if a claim lapses or an agent fails twice, the incident returns
  to the unassigned queue and the team is notified; if an agent's confidence is low it
  must hand off rather than guess.
- **Customer-facing guard**: agent-authored public updates are marked "Voxshift
  assistant" until approved; policy can force approval for P1/P2.

### Interfaces for agents

1. **REST** under `/api/agent/v1` (OpenAPI described): `GET /incidents`, `GET
   /incidents/:tenant/:id` (with timeline, linked items, known errors, similar
   incidents), `POST .../ack`, `.../claim` (+ heartbeat), `.../notes`, `.../updates`,
   `.../status`, `.../category`, `.../link`, `.../proposals`, `.../handoff`; plus
   `GET/POST /service-requests...` for chunk 7. Every write takes an **idempotency key**
   and the incident **version** (optimistic concurrency - stale writes get 409 with the
   current state).
2. **Events feed + webhooks**: an append-only `agent_events` outbox (`incident.created`,
   `.updated`, `.message`, `.claim_revoked`, `.proposal_decided`, `sla.at_risk`,
   `sr.created` ...). Agents poll `GET /events?after=<cursor>` or register a signed
   (HMAC) webhook; at-least-once delivery with retries.
3. **MCP server** (chunk 6): the same operations as tools (`list_incidents`,
   `get_incident`, `add_internal_note`, `propose_action`, `run_diagnostic`, `draft_update`,
   `handoff`, ...) so Claude and other agent runtimes can work incidents natively.
4. **Diagnostics runner** (chunk 6): read-only checks the worker already knows how to do
   (user's Enterprise Voice state, number assignment vs Site Data, queue/AA live
   config vs designed, Discovery drift, last deployments touching the object, licence
   check, SBC/pairing health, certificate expiry from discovery) exposed as named
   **runbook steps** with typed inputs/outputs, so a bot can call them and humans see
   the same results.

### Bots completing service requests (chunk 7)

Enhancing the Service Request module so agents can finish changes:

- Request types get an **automation profile** (`SR_TYPE_DEFS`): which steps an agent
  may do (`build-draft`, apply change, What-If, deploy), required checks, and the
  maximum autonomy. Good first candidates: change/remove user (voicemail, number),
  call queue agent add/remove, auto attendant holiday closure and greeting, new user.
- Agents can be **assigned** a service request, claim it, run **Apply the request**,
  edit the design within the request's rows (the existing lock rules still apply),
  run **What-If**, and propose or run **Deploy**.
- **Guardrails**: What-If must have zero warnings/failures; only the request's rows are
  in scope; change window respected; read-only tenants refuse; approval (customer
  approver where the type needs it, and human sign-off for deploy unless allow-listed);
  automatic rollback plan recorded (`deployment-rollback` already exists) and a
  post-deploy **verification** pass (`deployment-verify`) whose failure returns the
  request to Planned and alerts a human.
- **Tenant access for agents** (the one real design decision): today a tenant
  connection is a pwsh session bound to its owner. Options: (a) agent runs deploys on a
  *human engineer's* live session after approval (simple, human stays in the loop);
  (b) a dedicated **service connection** per customer using app-only certificate auth
  for the Teams module, owned by an agent principal (needed for unattended work). Plan:
  ship (a) first, design (b) with a Super Admin opt-in per customer.
- Service requests created from incidents ("fix = change request") and incidents
  raised from a failed service-request deployment link both ways.

## 8. Data sketch

Tenant schema (new migrations 0047+; platform 0016+):

- `incidents`: id, number (INC-0001), title, description, category, subcategory, site_id,
  impact, urgency, priority, priority_override_reason, status, hold_reason, source
  (`customer` / `staff` / `agent` / `monitor` / `email`), dedup_key, reporter_id,
  assigned_user_id / assigned_agent_id, major (bool), lead_id, comms_id, parent_id,
  problem_id, details jsonb (category answers, example calls), contact_phone, version,
  and the clock stamps (acknowledged_at, restored_at, resolved_at, closed_at,
  waiting_*, sla_notified, next_update_due_at, reopened_at).
- `incident_events`: kind (`created`, `status_changed`, `priority_changed`, `assigned`,
  `comment`, `question`, `note`, `update`, `claim`, `proposal`, `deployment`, `link`,
  `merge`, `major_declared`, `handoff` ...), actor_type (`user`/`agent`/`system`),
  actor_id, body, `internal`, links jsonb, `idempotency_key`.
- `incident_items`: incident_id, kind (`site` / `user` / `number` / `call_queue` /
  `auto_attendant` / `cap` / `service_request` / `deployment` / `number_port`), ref.
- `incident_watchers`, `incident_claims`, `incident_actions`, `incident_updates`
  (major incident public updates with approval), `problems`, `incident_reviews`.
- Platform: `agents`, `agent_tokens`, `agent_customer_policy` (autonomy per action
  class), `agent_events` outbox, `agent_webhooks`; `tenants.inc_settings`.

Everything keeps the existing conventions: Kysely, zod DTOs in `packages/shared`, pure
rules in shared with unit tests, DB behaviour in `tests/db`, audit log entries, and
docs updated in the same change.

## 9. Build plan - chunks for separate usage windows

Each chunk: start a fresh session, say "Build chunk N of docs/INCIDENT-MANAGEMENT.md",
tick the build log when done. Order matters from 1 to 5; 6-8 can swap.

### Chunk 1 - Foundations (data, rules, API)
Migrations (tenant `incidents`, `incident_events`, `incident_items`, `incident_watchers`;
platform `inc_settings`), shared module `incidents.ts` (categories, impact/urgency,
priority matrix, status transitions, customer labels, targets, SLA calc with pauses),
DTOs, permissions in `rbac.ts` + docs, `IncidentsModule` in the API: create, list
(site-scope aware), get, status moves (with required reasons), assign, comments,
internal notes, acknowledge, restore/resolve/close/reopen, priority override,
attachments (reusing the files store), audit entries. Unit tests for the pure rules;
`tests/db` for numbering, transitions, scoping, customer visibility. No UI yet beyond
nothing; ship behind the Managed Services switch.
*Done when*: API works end to end via tests, deployed, nothing visible to users.

### Chunk 2 - Customer and engineer UI
`/incidents` list and "Raise an incident" guided form (categories, example calls,
similar-incident banner, plain status), incident page (Overview, timeline,
conversation, attachments, Confirm fixed / Still broken, watchers), staff mode (tiles,
filters, assign, hold with reason, priority override, internal notes), left-nav entry,
empty states and mobile layout. Service-request-style site-contact scoping.
*Done when*: a test customer can raise and a staff user can work an incident in the
browser, verified live.

### Chunk 3 - Email workflows and SLA engine
All `incident_*` email templates (HTML + text, customer branding), recipient rules,
worker sweep (every 5 minutes for incidents) for at-risk/missed targets, waiting
reminders, auto-close of Resolved after 5 days, update-due reminders; per-customer
settings page (targets, matrix, working calendar, stakeholder lists, quiet hours);
signed Confirm / Still-broken links; email docs.
*Done when*: every row of the email table fires in the sandbox and live.

### Chunk 4 - MSP console, major incidents, problems, reports
`/msp/incidents` queue (assign / reply / note in place), major incident declaration
(lead, comms, cadence, customer notice banner), parent/child linking and merge /
duplicate, known errors, `problems` records, post-incident review template, reports
page (MTTA/MTTR/SLA, by category/site, repeat incidents).
*Done when*: a P1 can be declared, communicated, resolved and reviewed end to end.

### Chunk 5 - Agent platform
Platform `agents`, tokens, per-customer autonomy policy, agent guard, `/api/agent/v1`
read + note + ack + claim/heartbeat + proposals + handoff, idempotency and version
checks, `agent_events` outbox + polling + signed webhooks, claims/leases and the
takeover rules, proposals UI (Actions tab, approve / reject), agents as assignees and
filters, "AI" labelling, admin page to create agents / tokens / policies / kill
switch, audit. Includes a tiny reference agent script in `tests` that exercises the
contract.
*Done when*: an external script can triage and annotate an incident, a human can take
over from it, and everything is audited.

### Chunk 6 - First-party agents, diagnostics and MCP
Read-only **diagnostic runbook steps** in the worker (user voice state, number
assignment vs inventory, queue / AA live vs design, drift, recent deployments, licence,
certificate expiry), results stored on the incident; **MCP server** exposing the agent
API as tools; first agents as configuration + prompts: Triage (categorise, dedupe,
known-error match), Diagnose (runs the steps, writes a handoff packet), Comms (drafts
updates for approval). "Ask the assistant" button on the incident page.
*Done when*: a new incident is triaged and diagnosed by an agent with a human only
approving the customer update.

### Chunk 7 - Bots completing service requests
`SR_TYPE_DEFS` automation profiles; agents as SR assignees with claims; agent-callable
SR endpoints (apply request, edit design rows, What-If, deploy proposal); guardrails
(zero-warning What-If, scope, change window, approvals, verification, rollback);
connection model (a) first - agent deploys on an approved engineer session; design
and, if agreed, build (b) service connection; incident <-> service request links both
ways; reporting of agent vs human completed changes.
*Done when*: a "remove voicemail / add queue agent" request is completed by an agent
with one human approval, verified live.

### Chunk 8 - Inbound email, integrations, polish
Inbound email replies (reply tokens) and a mailbox that raises incidents; monitoring
intake endpoint with dedup keys (SBC / Teams service health / CQD alerts); Microsoft
service health link-in; knowledge snippets from resolved incidents suggested on new
ones; Teams channel notification for the MSP; customer-wide notices history;
performance, accessibility, docs and demo data; add an incident segment to the
executive demo deck.

## 10. Decisions (all six confirmed by the owner on 2026-10-14, as recommended)

1. One switch or two? **Reuse Managed Services** so customers get both; add a per-module
   toggle later if needed.
2. Agent access to the customer's Teams tenant: **human-approved session first (a)**,
   service connection (b) later and opt-in.
3. P1/P2 cover: **24x7 for P1, business hours for the rest**, configurable per customer.
4. Emergency calling: **always P1** and the form tells users to use another phone for a
   life-threatening situation (we are not an emergency service).
5. Who may declare a major incident: **engineers and Super Admins; agents may only
   propose it**.
6. Customer-visible agent text: **approval required** for P1/P2 and for any text not
   from an allow-listed template.

## Chunk 1 as built

What exists after chunk 1 (API and rules only - no screens, no emails yet):

- **Rules** (`packages/shared/src/incidents.ts`, 29 unit tests): categories and their
  questions (`INC_CATEGORIES`, reusing the service-request field specs so the chunk 2
  form can reuse that renderer), impact/urgency/priority and the matrix
  (`incPriority`, `incEffectiveMatrix`), status moves (`incMoveKind`), pauses
  (`incHoldPauses`, `incPause`), the three clocks (`incSla`, `incNextClock`),
  settings and all request DTOs. Permissions `inc:read`, `inc:create`, `inc:manage`,
  `inc:msp` in `rbac.ts`.
- **Data**: tenant migration `0047_incidents.sql` (incidents, incident_events,
  incident_items, incident_watchers, `incident_attachment` file category) and platform
  `0016_tenant_inc_settings.sql`. Columns for agents (`assigned_agent_id`,
  `actor_type`, `idempotency_key`, `version`) are in place so chunk 5 needs no
  reshaping.
- **API** (`apps/api/src/modules/incidents/`), under `/t/:tenantId/incidents`:
  `GET /` (filters: status, category, priority, site, assigned, q), `GET /sites`,
  `GET /assignees`, `GET|PUT /settings` (PUT: Super Admin), `POST /`, `GET /:id`,
  `POST /:id/status|assign|priority|comments|watchers|items`,
  `DELETE /:id/watchers|items/:itemId`, `GET|POST /:id/attachments`,
  `GET /:id/attachments/:fileId`.
- **Behaviour worth knowing**
  - Priority is calculated; only staff can set it at raise time or later (customers see
    that it changed, never the reason). Emergency calling is always P1.
  - A staff move, or the first public staff reply, is the acknowledgement the response
    clock stops at (an internal note is not).
  - A question (`waitForReply`) puts the incident **on hold, waiting on the customer**;
    the customer's reply resumes it. Holds on the customer, and on a carrier / Microsoft
    / vendor for P2-P4, pause the clocks; a P1 held on a third party keeps running.
  - A reopen ("still broken", within 7 days) restarts the restoration and resolution
    clocks and resets the pause total.
  - Every change bumps `version` and writes with `WHERE version = :read`, so a racing
    write is refused with 409.
  - Only operations-mode sites take incidents; site contacts only see and raise their
    own sites' incidents and cannot raise customer-wide ones.
  - Nothing is emailed yet (chunk 3), and no page shows incidents yet (chunk 2).
- **Tests**: `tests/db/src/incidents/incidents.db.test.ts` (35 tests against real
  Postgres: numbering, priority, workflow and who may make each move, pauses,
  visibility, site scoping, watchers, items, settings, attachments).

## Chunk 2 as built

Screens for customers and engineers (no emails yet - chunk 3; no MSP queue yet - chunk 4):

- **Left nav**: **Incidents** (`inc:read`, only when Managed Services is on), above Service Requests.
- **`/incidents`** (`pages/Incidents.tsx`): the list. Filters (not closed yet / each status / all,
  category, priority, search by title or INC-number; staff also Assigned to me / Unassigned),
  refreshes every 30 s. Staff get summary tiles (Open, Not acknowledged, Unassigned, On hold,
  At risk, Overdue - click to filter) and a "next target" badge. Customers see plain status
  names and "high / medium" priority wording.
- **`/incidents/new`** (`pages/IncidentNew.tsx`): the guided form - choose what is wrong
  (12 category cards, then sub-category), site (operations-mode sites only), who is
  affected and what they cannot do (with "We'll treat this as high priority" worked out live),
  the category's own questions, title and description, **example calls** (repeatable), optional
  callback number and attachments. The emergency category shows the "use another phone if
  anyone is in danger" warning. Before sending, open incidents of the same category at the
  site (or customer-wide) are offered to **follow instead** (`GET /incidents/similar`). The
  "Still needed before you can send it" list comes from the same `createIncidentSchema`
  the API validates with, so the form cannot drift from the API. Staff can set the priority
  themselves.
- **`/incidents/:id`** (`pages/IncidentPage.tsx`): progress strip, banners (emergency, "the
  team needs your reply", "the team says this is fixed"), facts and the three clocks with their
  targets, what was reported, example calls, affected/linked items, then what you can do:
  - Customer: **Yes, it's fixed**, **Still broken** (with what is wrong), cancel their own New
    incident, follow / stop following, comment, attach files.
  - Engineer: Acknowledge, Put on hold (with reason), Service restored, Mark resolved, Close,
    Reopen, Mark as duplicate (of another incident), Cancel; change priority with a private
    reason; assign; link items; public update, a question that waits on the customer, or an
    internal note. The timeline labels AI actors "(AI)" ready for chunk 5.
- **API addition**: `GET /incidents/similar?category=&siteId=` (36 database tests now).
- **Checked** with the built app against a throwaway mock API (staff and customer roles, the
  full raise flow); and then live on AT&T Voice Consult (list loads, no errors).

## Chunk 3 as built

Email, the SLA engine and the settings screen. Details of every email are in
[EMAIL.md](EMAIL.md#incident-emails).

- **Emails**: five templates (`incident_created`, `incident_status_changed`,
  `incident_message`, `incident_resolved`, `incident_activity`) and `IncidentNotifier`, which
  decides who is told what (customer side vs team, never the person who acted, internal notes
  only to the assignee, priority changes without the reason). The email layout gained a quieter
  secondary link for "still broken".
- **"Is it fixed?" without signing in**: signed links in the resolved email
  (`incident-links.ts`) open `/incident-response`, a public page with two answers; it changes
  nothing until a button is pressed. `GET|POST /api/public/incident-response`
  (`IncidentResponseService` reuses the normal move rules).
- **Business-hours cover** (new, `packages/shared/src/incidents.ts`): a customer can set a working
  week (days, hours, time zone, days off) and choose per priority whether its clocks run around
  the clock or only in working hours. Defaults once a calendar exists: P1 and P2 around the
  clock, P3 and P4 working hours, with working-hour target defaults (P3: respond 4 h, restore 8 h,
  resolve 24 h; P4: 8 h / none / 40 h). Without a calendar nothing changes: every clock is
  calendar time. Pauses count only the working time they covered (`pause_log`, migration
  `0048`). The incident page says "of working time" next to targets on business cover. Tested
  across the clocks going back, weekends and holidays.
- **Sweep** (`apps/worker/src/incidents.ts`, every 5 minutes): reminders while waiting on the
  customer (every 3 days, up to 3, quoting the question); one "at risk" and one "missed" email per
  target (response, restoration, resolution) to the assignee or the whole team, skipping paused
  clocks; a Resolved incident closes itself after 5 days if nobody has written since (a system
  entry on the timeline, the reporter and followers told). Each action claims the row first, so
  two workers never both send.
- **Settings screen** (Incidents -> Settings, or "Our targets" for customers): targets per
  priority with their clock, the working week and days off, the impact x urgency matrix. A Super
  Admin edits; everyone else reads. Only what differs from the defaults is stored.
- **Not done here** (moved): stakeholder distribution lists by priority and quiet hours - they
  belong with major incidents (chunk 4); inbound email replies (chunk 8).
- **Tests**: 12 new rules tests (working hours), 19 notification and signed-link tests, 10 sweep
  tests, 6 template render tests (100 database-backed tests in total).

## Chunk 4 as built

The MSP console, major incidents, problems, post-incident reviews and reports. Migration
`0049_incident_major_problems.sql`; shared rules in `packages/shared/src/incident-major.ts`.

- **MSP console** (`/msp/incidents`, `inc:msp`; nav "Incident console"): one queue across the
  customers of an MSP, built like the service-request admin. Live major incidents first, then
  priority, then longest waiting; tiles (Open, Not acknowledged, Unassigned, On hold, At risk,
  Overdue); filters (status, priority, customer, MSP for Super Admins, assigned to me). Someone on
  a customer's team can **Work it** from the queue (acknowledge, assign, reply, ask and wait, internal
  note); customers you're not on the team for are listed but can't be opened. A second tab is the
  **major incident board**: live majors across customers with lead, comms owner, update clock,
  child counts and the latest update. API: `GET /msp/incidents`, `/msp/incidents/major`,
  `POST /msp/incidents/:tenantId/:id/assign|comments|status`.
- **Major incidents**: an engineer declares one from the incident page (a lead, a comms owner who
  defaults to the lead, a cadence - P1 30 min, P2 60 min unless changed - and the first customer
  update). The customer side (reporter, followers, the customer's **named contacts**, the reporters
  of child incidents) is emailed "we're aware"; the team is told who leads; the lead and comms
  owner are told their role. The lead becomes the assignee if nobody was. **Customer updates**
  (`POST /:id/major/updates`) go to the same audience and reset the clock. When the cadence is
  missed the worker reminds the comms owner (due) then the lead and team (15 minutes late), once
  each. Lead and comms owner can be changed. Resolving, cancelling or merging a major incident
  **ends** it (clock stops, timeline entry); resolving tells the customer side what fixed it and can
  **resolve the open child incidents too**, with the same note (the "Resolve children" box). A
  major incident can be declared again if it is reopened.
- **Child incidents**: link open incidents under a live major incident (not finished, not major
  themselves, not already a parent; moving one between majors is allowed). Their reporters then get
  the parent's updates; each child's page says it is part of the major incident.
- **Customer notice**: a red "We're aware of a problem" banner on the Incidents page (everyone,
  including site contacts - who only get a link to the ones at their own sites) with the latest
  update and when the next is due. `GET /incidents/notices`.
- **Problems** (`/incidents/problems`, engineers): PRB-0001 records with status (Investigating,
  Known error, Fix planned, Resolved), root cause, workaround, owner, the kind of incident they
  cause, and a note for customers. Link an incident to a problem (or create one from it); the
  report shows the problems behind the month's incidents. A **known error** (known error or fix
  planned, with a workaround) is offered on new incidents of its category: engineers see the
  workaround on the raise form and the incident page ("This is it" links it); a customer sees only
  the note written for them, and only if there is one. Customers never see problem records.
- **Post-incident review**: any incident can have one (offered for every major incident): what
  happened, why, what worked, what didn't, and actions with owner and date; the timeline is built
  from the incident's public events so it can't drift. A draft is for the team; **Share** (needs
  what happened and why) makes it visible, adds a timeline entry and emails the customer side and
  named contacts.
- **Report** (Incidents -> Reports, everyone; a site contact sees their sites): per month - raised,
  resolved, reopened, majors, by priority/category/site, typical time to acknowledge, restore and
  resolve (time on hold left out), how often each target was met (a target still running late
  counts as missed), repeat incidents (same kind at the same place, 3 or more), the problems
  behind them (staff only) and today's backlog by age. `GET /incidents/report?from&to`.
- **Named contacts** (Incidents -> Settings): customer users emailed about every major incident
  and shared review. Moved here from chunk 3; quiet hours were dropped (not worth the complexity).
- **Emails**: `incident_major` (declared / update / resolved, customer and team versions) and
  `incident_review`; `incident_activity` gained update due, update late and "you are on a major
  incident". See [EMAIL.md](EMAIL.md#incident-emails).
- **Tests**: 12 new rules tests, 47 new database tests (major incidents 20, problems and reviews
  13, report and MSP console 11, plus templates), 147 database tests in total. A test caught raw
  SQL in a problem subquery ignoring the customer's schema; it is now an ordinary Kysely subquery.

## Chunk 5 as built

The agent platform: AI agents (and any script) work incidents next to engineers, as colleagues
with limits. Migrations `platform/0017_agents.sql` and `tenant/0050_incident_agents.sql`; shared
rules in `packages/shared/src/agents.ts`; the API reference is [AGENTS.md](AGENTS.md).

- **Identity and access**: `platform.agents` with their own tokens (`vxs_agent_<id>_<secret>`,
  hashed, shown once, expiring), scopes (read / note / propose / act), optional IP allow-list, a
  rate limit, and a status (active / paused = reads only / disabled). Created by a Super Admin on
  Administration -> Assistants (`agent:manage`). Nothing is visible to an agent until it is enabled
  for a customer, which also needs Managed Services and the customer's assistants switch on.
- **Autonomy policy** per agent per customer, per action class (triage, internal note, customer
  update, read-only diagnostics, What-If, deploy, resolve) at four levels (observe, suggest, act
  with approval, act alone). Customer-visible text and deployments are capped at "act with
  approval"; a new policy is suggest-only with no changes. A direct write needs level 3 and a held
  claim; otherwise the API says `propose_instead`.
- **Claims** (`incident_claims`): a lease (10 minutes by default, renewed by heartbeat). A person
  can take over at once; the agent is then read-only until the person hands it back. A lapsed
  lease, or two failures in a row, returns the incident to the queue and tells the engineers.
- **Proposals** (`incident_actions`): an agent proposes a step (update the customer, ask a
  question, change status or priority, assign, link, propose a major incident, or an `external`
  step such as a diagnostic or What-If) and a person approves or rejects it on the incident's
  Assistant card. The platform carries out approved platform steps as the agent (declaring a major
  incident and linking a problem are carried out as the approver); `external` steps are carried
  out by the agent, which reports back. Max 5 open per agent; they expire in 24 hours.
- **Safe retries**: `Idempotency-Key` on every write (`platform.agent_requests`), and
  `expectedVersion` so an agent cannot overwrite a change it has not seen.
- **Events**: `platform.agent_events` outbox, polled with `GET /events?after=` or pushed to signed
  webhooks (HMAC-SHA256, at-least-once, retried with backoff, switched off after 12 failures). The
  worker also tells agents about SLA warnings and breaches, and sweeps expired leases and
  proposals every minute.
- **Kill switches**: global (all assistants), per customer, and per agent (paused / disabled).
- **Labelling**: staff see "Name (AI)", customers see "Voxshift assistant"; agents are never an
  email's sender. Agents appear as assignees and in the queue filter ("With an assistant"), in the
  MSP console, and in the report ("Who fixed them", people versus assistants).
- **Emails**: `incident_activity` gained `agent_proposal` (a step awaits a decision), `agent_lapsed`
  and `agent_handoff` for the team. See [EMAIL.md](EMAIL.md#incident-emails).
- **Reference agent**: `docs/agents/reference-triage-agent.mjs`, tested end to end by
  `tests/db/src/incidents/reference-agent.db.test.ts`.
- **Tests**: 18 rules tests, about 55 database tests (agent API and guard, claims, proposals,
  events and webhooks, the worker sweeps, the reference agent). 259 unit and 206 database tests in
  total.
- **Not in this chunk**: agents raising incidents and monitoring intake (chunk 8), first-party
  agents, runbook diagnostics and the MCP server (chunk 6), service-request automation (chunk 7).

## Chunk 6 as built

Diagnostics, the assistants Voxshift ships, and MCP. Migrations tenant `0051_incident_diagnostics.sql` and
platform `0018_builtin_agents.sql`. Detail in [DIAGNOSTICS.md](DIAGNOSTICS.md),
[BUILTIN-AGENTS.md](BUILTIN-AGENTS.md) and [MCP.md](MCP.md).

- **Diagnostic runbooks**: six read-only checks (user voice setup, phone number, call queue or auto attendant,
  routes and gateways, emergency setup, recent changes) over **what Discovery and the design hold**, never the
  live tenant, so they are instant, safe, and each result says how old its data is. Rules in
  `packages/shared/src/diagnostics.ts`; facts gathered by `incident-diagnostics.service.ts`; stored in
  `incident_diagnostics` and noted on the timeline (internal; running one does not change the incident). A
  **Checks** card on the incident page (suggested checks from the category, items and answers; run any check;
  results with who ran them). Assistants run them through `POST /agent/v1/incidents/:t/:id/diagnostics`
  (level 3 directly; level 2 only for an approved `external` proposal).
- **Built-in assistants**: Voxshift **Triage** (note, known-error and duplicate proposals, acknowledge or propose
  it), **Diagnose** (runs the suggested checks, hands over with a packet when it finds a problem) and **Comms**
  (templated P1/P2 customer updates, always approved by a person). Ordinary agents run by the API every 30
  seconds through the same agent API and limits; added on Administration -> Assistants, no tokens, nothing until
  allowed on a customer. Their brain is rules and templates (no outside AI service).
- **MCP server** (`apps/mcp`, stdio): the agent API as 17 tools and a `work_incident` prompt, with advice on
  refusals; tested end to end over an in-memory transport.
- **Ask an assistant**: engineers ask on the incident page; built-ins act straight away within their autonomy,
  others get an `incident.assist_requested` event; the request is on the timeline.
- **Agent API change**: letting go of an incident (`DELETE .../claim`) now clears the assistant as assignee, so a
  released incident is back in the queue. The reference agent remembers what it has handled for that reason.
- **Tests**: 28 + 10 rules tests, 22 diagnostics, 19 built-in assistant, and 9 MCP tests (plus the earlier
  suites). The compiler runs out of memory on the MCP SDK's generic inference with this many tools, so the
  registration helpers in `apps/mcp/src/server.ts` take their schemas loosely (zod checks them at run time).
- **Decisions taken**: no outside AI model yet. First-party assistants work from rules, so they run with no key,
  no cost and no customer data leaving Voxshift, and say why they did what they did; a model-backed brain is a
  later, opt-in step behind the same autonomy limits. Live checks (presence, SBC and trunk health, certificate
  expiry, CQD) are not guessed at: they need a live connection or a feed (chunks 7 and 8).

## Chunk 7 as built

Assistants completing service requests. Tenant migration `0052_sr_agents.sql`; platform `0019_agent_events_requests.sql` and
`0020_builtin_changes.sql`. Full detail in [SERVICE-REQUEST-AGENTS.md](SERVICE-REQUEST-AGENTS.md).

- **Automation profiles** (`srAutomation`, shared): change and removal requests that map completely onto Design & Build (a voicemail
  change, queue agents added or removed, a leaver, a greeting or holiday closure) and leave nothing for a person to decide (no free
  text notes, no timing, no forwarding, permissions, opening hours or menu). Everything else stays with people.
- **Claims, proposals, take-over and hand-back on requests**, mirroring incidents; new action class `change_design`; the agent API under
  `/agent/v1/service-requests` (list, get, claim, note, plan, apply, sign off, What-If, deploy, propose, hand off); events `sr.*`;
  assistants as assignees; "Name (AI)" for staff, "Voxshift assistant" for customers; an **Assistant** card on the request page.
- **One approval, command for command.** The server computes the plan and its SHA-256 fingerprint and refuses unless the What-If is
  clean (zero warnings); a person approves onto **their own** tenant session; at deploy time the approval, the fingerprint, the change
  window (never overridden by an assistant), read-only mode, customer approval and every other guardrail are checked again; it runs as the
  approver. **A deploy is only "Deployed" after the live tenant is re-read and matches the design**; anything else leaves it Designed &
  built, stops the assistant and tells the team. Decision: connection model (a) first (a human's session after approval); a service
  connection for unattended work is not built.
- **Voxshift Changes**: a fourth built-in assistant that does all of the preparation (plan, apply, sign off, What-If, propose the
  deployment) and calls the deploy once a person has approved; hands over anything it cannot do cleanly.
- **Incident <-> service request links** both ways (`POST /service-requests/:id/incident`); a deployment that needs checking also adds a
  note to the linked incident. **Report**: how many completed requests an assistant got over the line.
- **MCP**: 14 more tools (`list_service_requests` ... `deploy_request`) and a `work_service_request` prompt.
- **Tests**: 26 rules tests, 35 database tests (the agent API and every guardrail, the worker's verification gate and sweeps, the Changes
  assistant, links and the report), 1 more MCP test. 282 database tests in total.
- **Not in this chunk**: new things (new user, queue, attendant ...) stay with people; editing arbitrary design rows; a service connection
  for unattended deploys; creating a request from an incident automatically.

## Chunk 8 as built

Intake, inbound email, knowledge, Teams and polish. Platform migrations `0021_intake_sources.sql`, `0022_inbound_email.sql` and
`0023_msp_teams_notify.sql`; tenant `0053_incident_knowledge.sql`. Full detail, setup steps and curl examples in [INTAKE.md](INTAKE.md).

- **Monitoring intake** (`/api/intake/v1/ping`, `/alerts`): per-customer alert sources with hashed bearer tokens (`vxs_intake_...`), dedup
  keys (one open incident per source + key), severity -> impact/urgency map, firing/resolved, worse severity raises priority, optional
  "Restored when it clears", a Microsoft 365 service health mapping, and a system actor on the timeline. Super Admin only (`intake:manage`).
- **Inbound email**: replies carry `Reply-To: incidents+<token>@domain` and become comments; mail to the incidents address can raise an
  incident, per customer, off by default. A forwarder posts messages to `/api/public/inbound-email` with a shared secret and must vouch the
  sender is `authenticated`; auto-replies are dropped, quoted text is cut, every message gets a logged outcome.
- **Knowledge snippets** from resolved incidents, suggested to engineers on matching incidents and as tips to customers raising one; assistants see
  them in `get_incident`. **Past notices** history of major-incident notices.
- **Teams channel for the MSP**: an encrypted Workflows/webhook URL per MSP (Microsoft hosts only), Adaptive Cards for P1/P2 incidents, major
  incidents and SLA breaches through a retrying outbox worked by the worker.
- **Demo incidents** for sandbox customers (six, once), and an incident segment (two slides) in the executive demo deck.
- **Decisions**: no IMAP poller (a forwarder you already trust posts mail; Voxshift never holds mailbox credentials); no live Graph polling for
  service health (it would need tenant-wide consent; a flow pushes issues instead); CQD and SBC alerts arrive as canonical alerts from whatever
  sends them; raise-by-email is opt-in per customer; the intake token is per source, per customer, so it can only ever raise incidents for that customer.
- **Tests**: 14 intake, 12 inbound email, 6 knowledge, 10 Teams database tests plus rules tests for each new shared module.
- **Not in this chunk**: attachments by email (the count is logged, files are dropped), Graph-based mailbox polling, a status page for customers.

## Chunk 8, part 2 as built: assistants and devices raising incidents

The last piece of the plan: "a *monitor* or *triage* agent can create ... an incident" (section 7) and monitoring intake with dedup keys
for Monitoring's own device status. Tenant migration `0113_incident_raise_devices.sql`. Detail in [INTAKE.md](INTAKE.md) section 1a and
[AGENTS.md](AGENTS.md) section 5a.

- **Assistants raise incidents**: `POST /api/agent/v1/incidents` (and MCP `raise_incident`), an incidents-area route, at a customer the
  assistant is allowed on, with an optional `dedupKey`. Same token, scopes, kill switches, rate limit, `Idempotency-Key`, events
  (`incident.created`, `incident.updated` with `change: reported_again`) and audit (`incident.created`, `incident.reported_again`) as the
  rest of the agent API. The reporter is the assistant ("Name (AI)" to staff, "Voxshift assistant" to customers).
- **De-duplication**: the alert-source rules, shared (`IncidentIntakeService.report`): an open incident with the key counts the report
  (shown as "Reported N times" on the incident) and notes it at most every 10 minutes; a resolved one is reopened; a closed one is followed
  by a new incident that names it. The existing unique partial index on `incidents.dedup_key` decides a race.
- **Devices that go down**: Monitoring > Alerts > Incidents, off by default, with a wait (0, 5, 15 or 30 minutes); key
  `device:<monitor id>`, so a flapping device is one incident while it is open; a note when it comes back. Respects both Monitoring switches
  and Managed Services.
- **Hardening**: a Markdown link in text shown on the MSP's Teams channel card is broken up (`cardText`), since titles can now come from an
  assistant as well as a customer.
- **Decisions taken where the plan was silent** (the safe option each time):
  - No new action class: raising uses `triage`, and needs **level 3 (act alone)** plus the `act` scope, because a direct change needs level
    3 everywhere else in the agent API. A new policy is suggest-only, so no assistant gains this without a Super Admin choosing it. Below
    level 3 the refusal is `raise_not_allowed`, not `propose_instead`: there is no incident yet to propose on.
  - Keys are per assistant (`agent:<id>:<key>`), so an assistant cannot add to another's incident or an alert source's.
  - No priority field: impact and urgency go through the customer's matrix; emergency calling is always P1.
  - A resolved incident is reopened by a repeat, as alert sources already did (the fix did not hold); only a closed one gets a new incident.
  - Devices: incidents start from when the setting is switched on (devices already down do not raise one); a device coming back only adds a
    note (no move to Restored and no proposal: a person decides); one incident per device, not one per site; an AudioCodes gateway is a site
    problem (P2 on the default matrix), any other device a team problem (P3).
- **Tests**: 10 database tests for assistants raising (create, naming, plain text, emergency P1, no key, Idempotency-Key, dedup open, race,
  per-assistant keys, resolved reopens and closed is new, scope and level, customer and switches, `wrong_area`, kill switch, paused), 9 for
  devices (setting off by default, permission and Managed Services, the wait, gateway, flapping, blip, already down, closed then down again,
  every switch), 9 rules tests, 1 MCP test and the Teams card test.
- **Not in this part**: grouping several devices at one site into one incident; an assistant raising a service request; one key shared by
  several assistants or sources.

## Assistant areas (after chunk 8)

Each assistant is now set up for **incidents**, **service requests**, or **both**. It separates the roles: an incident assistant reads untrusted
customer text and never reaches the change tools; a change assistant never reads incident text. Enforced in the agent auth guard (`403
wrong_area`), the events feed and webhooks; the MCP server offers only the area's tools (and `whoami`, backed by `GET /agent/v1/me`); the admin
page asks for "Works on" and shows only the relevant autonomy rows. Migration platform `0024_agent_works_on.sql`. See [AGENTS.md](AGENTS.md)
"Where an assistant works" and [AI-BOT-SETUP.md](AI-BOT-SETUP.md).

## Build log

| Chunk | Status | Commit / notes |
|---|---|---|
| 0 Research and design | Done 2026-10-14 | this document |
| 1 Foundations | Built and deployed 2026-10-14 (073e661), verified live (migrations applied to all 5 customer schemas) | See "Chunk 1 as built" |
| 2 Customer and engineer UI | Built and deployed 2026-10-14 (1455aa6), verified live | See "Chunk 2 as built" |
| 3 Email workflows and SLA engine | Built and deployed 2026-10-14 (8a6ad5a), verified live (migration 0048 on all 5 customer schemas) | See "Chunk 3 as built" |
| 4 MSP console, major incidents, problems, reports | Built and deployed 2026-10-14 (a75e4a4), verified live (migration 0049 on all 5 customer schemas) | See "Chunk 4 as built" |
| 5 Agent platform | Built and deployed 2026-10-14 (5cdeda4), verified live (agent API and /api/agents answer 401, web bundle has the Assistants page; migrations platform 0017 + tenant 0050 applied because the api started) | See "Chunk 5 as built" |
| 6 First-party agents, diagnostics, MCP | Built and deployed 2026-10-14 (882d389), verified live (agent, diagnostics and /api/agents routes answer 401 signed out; web bundle has the Checks, Ask an assistant and Built in strings; migrations tenant 0051 + platform 0018 applied because the api started) | See "Chunk 6 as built" |
| 7 Bots completing service requests | Built and deployed 2026-10-14 (15fe11f), verified live (agent SR API and service-requests/agents answer 401 signed out; web bundle has the assistant card, "Done by assistants" and Voxshift Changes strings; migrations tenant 0052 + platform 0019/0020 applied because the api started). Not yet exercised against a real tenant: run one voicemail change on a test customer first | See "Chunk 7 as built" |
| 8 Inbound email, integrations, polish | Built and deployed 2026-10-14 (2abbbd0), verified live (`/api/intake/v1/ping` 401 signed out, `/api/public/inbound-email` 404 because unconfigured; web bundle has Alert sources, Past notices, Teams channel, Add demo incidents; migrations platform 0021-0023 + tenant 0053 applied because the api started). Features are off until set up per customer: alert sources, forwarder + `INBOUND_EMAIL_*`, MSP Teams webhook | See "Chunk 8 as built" and [INTAKE.md](INTAKE.md) |
| 8, part 2: assistants and devices raising incidents | Built 2026-12-21 on a branch (tenant migration 0113), not yet merged or deployed | See "Chunk 8, part 2 as built" |
