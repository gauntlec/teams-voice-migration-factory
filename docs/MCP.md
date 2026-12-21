# Voxshift incident tools over MCP

Version 1.1, 21 December 2026. 1.1: `raise_incident`.

`apps/mcp` is an [MCP](https://modelcontextprotocol.io) server that exposes the agent API
([AGENTS.md](AGENTS.md)) as tools, so Claude (Desktop, Code, or any MCP client or agent runtime) can work
incidents natively, as an assistant, with the same limits as any other agent: the token's scopes, the
customer's autonomy for that agent, a held lease for changes, proposals for what it may not do alone, and
everything on the timeline as "Name (AI)". It adds nothing the REST API cannot do.

## Set it up

1. A Super Admin creates an assistant on **Administration -> Assistants**, adds a **token** (scopes `read`,
   `note`, `propose`; add `act` only if it may change incidents directly), and **allows it on a customer**
   with the autonomy you want. New customers start at suggest-only.
2. Build the server once (`npm run build --workspace @tvmf/mcp`, output `apps/mcp/dist/main.js`).
3. Tell your MCP client to run it over stdio with two environment variables:

```json
{
  "mcpServers": {
    "voxshift": {
      "command": "node",
      "args": ["/path/to/teams-voice-migration-factory/apps/mcp/dist/main.js"],
      "env": { "VOXSHIFT_URL": "https://www.voxshift.io", "VOXSHIFT_TOKEN": "vxs_agent_..." }
    }
  }
}
```

`VOXSHIFT_URL` is the Voxshift address (no `/api`); the token is shown once when created. Keep it out of
version control. A token that is revoked, expired or paused stops working at once (the tools say so).

## Which tools an assistant sees

Each assistant is set up for **incidents**, **service requests**, or **both** ([AGENTS.md](AGENTS.md), "Where an assistant works"). When the server
starts it calls `GET /me`, and offers only the tools for those areas:

| Assistant works on | Tools offered |
|---|---|
| Incidents | `whoami`, `get_events`, and every incident tool (`list_incidents` ... `hand_off`); prompt `work_incident` |
| Service requests | `whoami`, `get_events`, and every service request tool (`list_service_requests` ... `hand_off_request`, `deploy_request`); prompt `work_service_request` |
| Both | everything |

If Voxshift cannot be asked at start-up (the network, or an older Voxshift), every tool is offered and the API still refuses anything the
assistant is not set up for (`403 wrong_area`; the tool result says so and what to do). `whoami` says the assistant's name, area, scopes and,
for each customer, the autonomy levels that apply.

## Tools

| Tool | What it does | Needs |
|---|---|---|
| `whoami` | this assistant's name, where it works, its scopes, and its customers with the levels that apply | `read` |
| `list_incidents` | the queue across the customers it may work; `assigned` = `unassigned` or `me` | `read` |
| `get_incident` | record, full timeline, items, known errors, similar incidents, checks run and worth running, **knowledge snippets that match**, claim, proposals, and **your autonomy** | `read` |
| `raise_incident` | raise an incident at a customer; with a `dedupKey`, the same problem again is counted on the open incident (a resolved one is reopened) instead of raising another ([AGENTS.md](AGENTS.md) section 5a) | `act`; triage at "act alone" |
| `claim_incident` / `renew_claim` / `release_incident` | take, keep and give up the lease on an incident | `note`; triage >= Suggest |
| `add_internal_note` | a note only the MSP team sees | `note`; internal notes >= Suggest |
| `change_status` / `set_priority` / `link_item` | change the incident directly | `act`, a held lease, and "act alone" for that class; otherwise `propose_action` |
| `list_runbooks` / `run_diagnostic` / `list_diagnostics` | the read-only checks ([DIAGNOSTICS.md](DIAGNOSTICS.md)) | `note`, a held lease; diagnostics at "act alone", or an approved proposal |
| `propose_action` / `list_proposals` / `report_proposal_result` | put a step in front of a person; after approval of an `external` step, report on it | `propose` |
| `hand_off` | release the lease and give the team what you tried, found, recommend and how sure you are | `note` |
| `list_service_requests` / `get_service_request` | service requests across its customers, with `automatable` and, on one request, the design, `automation`, the current What-If and its fingerprint | `read` |
| `claim_request` / `renew_request_claim` / `release_request` / `add_request_note` / `hand_off_request` | the same lease, note and hand-over for requests | `note` |
| `move_request` / `apply_request` / `what_if_request` | plan it, apply it to the design, sign it off, run the What-If | `act` + "act alone" for the step, or an approved proposal |
| `propose_request_action` / `list_request_proposals` / `report_request_proposal_result` | `comment`, `status`, or an `external` step (change_design / change_whatif / change_deploy) | `propose` |
| `deploy_request` | deploy a change **only as a person approved it** onto their own tenant session; refused if anything changed; the request is Deployed only after a clean live re-check | `act` + "act with approval" |
| `get_events` | what happened since the last event you saw (includes `incident.assist_requested`, a person asking you to look at an incident) | `read` |

Every write sends an `Idempotency-Key` (the one you pass as `idempotencyKey`, or a fresh one), and the
`expectedVersion` options stop a change landing on an incident that has moved. When the API refuses, the
tool result says why and what to do: `propose_instead` (use `propose_action`), `taken_over` (a person has
it: stop), `stale` (read it again), `raise_not_allowed` (it may not raise incidents there: tell a person).

There are two prompts: `work_service_request` (`tenantId`, `requestId`: prepare a change, then propose the deployment for approval) and `work_incident` (arguments: `tenantId`, `incidentId`): a safe order of work for one
incident (read, claim, check, note, propose, hand off; never tell the customer anything directly).

## Asking an assistant from the incident page

On an incident, engineers can **Ask an assistant** and give it a question. For the built-in assistants
([BUILTIN-AGENTS.md](BUILTIN-AGENTS.md)) it is done straight away within their autonomy. For any other
assistant, including one connected through this server, the request arrives as an `incident.assist_requested`
event (`question`, `askedBy`), through the events feed or its webhook, and a note "Asked Name (AI): ..." is left
on the timeline. The assistant answers with an internal note or a proposal.

## Not included

Direct access to the customer's Teams tenant (the only way anything reaches it is `deploy_request`, as approved), and an
HTTP transport (stdio only for now; a remote MCP endpoint would sit behind the same token).
