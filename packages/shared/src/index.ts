export * from './rbac';
export * from './domain';
export * from './dto';
export * from './list-query';
export * from './board-replies';
export * from './email';
export * from './deployment';
export * from './deployment-verify';
export * from './number-handoff';
export * from './deployment-rollback';
export * from './deployment-status';
export * from './deployment-live';
export * from './aa-live-parse';
export * from './call-flow-graph';
export * from './discovery-lookup';
export * from './color';
export * from './site-match';
export * from './wizard';
export * from './handover';
export * from './service-requests';
export * from './service-request-build';
export * from './service-request-design';
export * from './service-request-change';
export * from './service-request-sla';
export * from './incidents';
export * from './incident-major';
export * from './agents';
export * from './diagnostics';
export * from './builtin-agents';
export * from './service-request-agents';
export * from './incident-intake';
export * from './incident-raise';
export * from './inbound-email';
export * from './incident-knowledge';
export * from './msp-notify';
export * from './wizard-convert';
export * from './progress';
export * from './insights';
export * from './reports';
export * from './document-branding';
export * from './release-safety';
export * from './base-url';
export * from './hub-connection';
export * from './sso';
export * from './mail-settings';
export * from './platform-features';
export * from './tenant-deletion';
export * from './coordinates';
export * from './country';
export * from './e911';
export * from './e911-process';
export * from './e911-policies';
export * from './e911-deploy';
export * from './site-contacts';
export * from './trim-char';
export * from './migration-waves';
export * from './validation-issues';
export * from './build-export';
export * from './voicemail-groups';
export * from './voice-app-issues';
export * from './voice-app-needs';
export * from './voice-app-refresh';
export * from './common-area-phone';
export * from './voice-app-summary';
export * from './voice-app-plain';
export * from './voice-app-wizard';

import type { CmdletInvocation } from './deployment';

/** Header the web app sends to select the active tenant for `/t/:tenantId/*`. */
export const TENANT_HEADER = 'x-tenant-id';

/** One page of a paginated Site Data list endpoint. */
export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

/**
 * White-label branding for one customer or MSP - null anywhere this appears
 * means "use default Voxshift branding" (web theme, Logo component,
 * emails). `logo.path` is a storage-relative path, not a URL - fetch the
 * image via `GET /api/public/tenants/:id/logo?v=<version>` (tenants) or
 * `GET /api/public/msps/:id/logo?v=<version>` (MSPs), both unauthenticated
 * by design so they load in a plain `<img>` from an email client too.
 */
export interface Branding {
  accentColor: string;
  /**
   * `width`/`height` are the source image's natural pixel dimensions,
   * captured at upload time. Email HTML (unlike the web app's CSS-based
   * `height + width:auto`) needs an explicit pixel `width` alongside
   * `height` for reliable cross-client sizing - Outlook's rendering engine
   * in particular does not reliably proportionally scale an oversized
   * source image when only one dimension is given.
   */
  logo: { path: string; contentType: string; version: number; width: number; height: number } | null;
}

/** One customer the signed-in user can act in. */
export interface MeTenant {
  id: string;
  slug: string;
  name: string;
  /** true when this membership is limited to specific sites (a "site contact"). */
  siteScoped: boolean;
  /** the site ids this membership is limited to; empty when not site-scoped. */
  siteIds: string[];
  branding: Branding | null;
  /** Managed Services is switched on for this customer (service requests). */
  managedServices: boolean;
  /** Monitoring (Devices, Watch list, Alerts) is switched on for this customer. On unless a Super Admin switched it off. */
  monitoring: boolean;
  /** A test customer: its emails go to whoever triggered them, not the real recipients (badge in the customer switcher). */
  sandbox: boolean;
}

/**
 * A Managed Service Provider - an organization (Voxshift itself, or a
 * partner) whose ENGINEER/PROJECT_MANAGER staff see this branding in the app
 * chrome instead of whichever customer tenant they're currently looking at.
 * Resolved by matching the signed-in user's email domain against `domains`,
 * falling back to a per-user explicit override - see `Me.mspBranding` and
 * `auth.service.ts`'s `resolveMspBranding`.
 */
export interface Msp {
  id: string;
  name: string;
  slug: string;
  domains: string[];
  branding: Branding | null;
}

/** Shape of the authenticated principal returned by `GET /auth/me`. */
export interface Me {
  id: string;
  email: string;
  displayName: string;
  role: import('./rbac').Role;
  totpEnrolled: boolean;
  /**
   * ENGINEER/PROJECT_MANAGER only - the id of the MSP that resolved (by
   * domain match or explicit override), or null for CUSTOMER, SUPER_ADMIN,
   * or when no MSP resolves. Needed alongside `mspBranding` to build the
   * `/api/public/msps/:id/logo` URL.
   */
  mspId: string | null;
  /** ENGINEER/PROJECT_MANAGER only - null for CUSTOMER and SUPER_ADMIN, or when no MSP resolves. */
  mspBranding: Branding | null;
  tenants: MeTenant[];
  /** Optional areas switched off for this installation (Platform settings > Menus and features): hide their menus and pages. */
  disabledFeatures: import('./platform-features').PlatformFeature[];
  /** How this session was started: with a password and authenticator here, or through a single sign-on provider (docs/SSO.md). */
  signInMethod: 'local' | 'sso';
  /** The provider's name when `signInMethod` is 'sso'. */
  ssoProviderName: string | null;
}

/** A security key or passkey on the person's account (GET /auth/security). */
export interface SecurityKeyInfo {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** The address it was registered at: a key only works there (and, with WEBAUTHN_RP_ID, at other addresses under the same name). */
  registeredAt: string;
  /** Whether it can be used at the address the page is open on. */
  usableHere: boolean;
}

/** Account > Security (GET /auth/security). */
export interface AccountSecurity {
  signInMethod: 'local' | 'sso';
  /** The provider's name when signed in through single sign-on: that provider handles the second step, so nothing here applies. */
  ssoProviderName: string | null;
  totpEnrolled: boolean;
  keys: SecurityKeyInfo[];
  /** Unused recovery codes left, and when the current set was made (null: never). */
  recoveryCodes: { remaining: number; generatedAt: string | null };
  /** Whether a key can be added from the address the page is open on, and if not, why and where to go instead. */
  canAddKeyHere: boolean;
  addKeyProblem: string | null;
  /** The web address keys are registered at (Administration > Web address). */
  keyAddress: string;
}

/** A feature request as returned by `GET /feature-requests` (board card). */
export interface FeatureRequest {
  id: string;
  title: string;
  area: import('./domain').FeatureArea;
  status: import('./domain').FeatureStatus;
  priority: import('./domain').FeaturePriority;
  problem: string;
  proposal: string;
  current_behavior: string | null;
  examples: string | null;
  acceptance: string | null;
  constraints: string | null;
  affected_roles: import('./rbac').Role[];
  decision_note: string | null;
  submitted_by: string | null;
  submitted_by_name: string | null;
  created_at: string;
  updated_at: string;
  status_changed_at: string;
  /** How many files are attached to the card itself (files that came with a reply are listed under the reply). */
  attachment_count: number;
  /** How many replies are on the card (0045), and when and by whom the latest was added, so a new one can be spotted. */
  reply_count: number;
  last_reply_at: string | null;
  last_reply_by: string | null;
}

export interface BugReport {
  id: string;
  title: string;
  area: import('./domain').FeatureArea;
  status: import('./domain').BugStatus;
  severity: import('./domain').BugSeverity;
  steps_to_reproduce: string;
  expected_behavior: string;
  actual_behavior: string;
  affected_customer: string | null;
  environment: string | null;
  resolution_note: string | null;
  reported_by: string | null;
  reported_by_name: string | null;
  created_at: string;
  updated_at: string;
  status_changed_at: string;
  /** How many files are attached to the card itself (files that came with a reply are listed under the reply). */
  attachment_count: number;
  /** How many replies are on the card (0045), and when and by whom the latest was added, so a new one can be spotted. */
  reply_count: number;
  last_reply_at: string | null;
  last_reply_by: string | null;
}

/** A file attached to a bug report. The bytes are fetched separately. */
export interface BugReportAttachment {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  uploaded_by: string | null;
  uploaded_by_name: string | null;
  created_at: string;
}

/** Largest file a bug report takes: the same 10 MB as an incident attachment. */
export const BUG_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

/** A file attached to a feature request: the same shape and the same 10 MB limit as a bug report's. */
export type FeatureRequestAttachment = BugReportAttachment;
export const FEATURE_ATTACHMENT_MAX_BYTES = BUG_ATTACHMENT_MAX_BYTES;

/* ------------------ Discovery (live customer-tenant inventory) ------------------ */

/** Tally of how many objects changed in a run, by change kind. */
export interface TenantDiscoveryChangeCounts {
  added: number;
  updated: number;
  removed: number;
  readded: number;
}

/** Progress the worker writes as a discovery run advances. */
export interface TenantDiscoveryProgress {
  step: import('./domain').TenantDiscoveryStep | null;
  /** steps completed so far, in order */
  completed: import('./domain').TenantDiscoveryStep[];
  /** objects stored per object type during this run (updated live within a step) */
  counts: Partial<Record<import('./domain').TenantObjectType, number>>;
  /** how many objects were added / updated / removed / re-added this run */
  changed: TenantDiscoveryChangeCounts;
  /**
   * Accounts deliberately left out of the store this run, by reason. Currently
   * `notLicensed` = `AccountType='User'` accounts with no Teams licence (the
   * default filter; off when the engineer opts in or licence data was
   * unavailable). Persisted so a low user count is always explained.
   */
  skipped?: { notLicensed: number };
  /**
   * Disabled `User` accounts this run kept (they are in `counts.user` too): kept only when licensed for Teams or already named in
   * Site Data or Design & Build, so those pages show "Disabled" instead of "not in tenant".
   */
  disabledKept?: number;
  /** set when the run could not read licence data and so did not filter users */
  filterDisabledReason?: string | null;
  /** free-text detail for the current step, e.g. "Fetching users…" / "Storing 3,400 users…" */
  note?: string | null;
  /** non-fatal step errors (the run carries on) */
  errors: { step: import('./domain').TenantDiscoveryStep; message: string }[];
}

export interface TenantDiscoveryRun {
  id: string;
  connection_id: string | null;
  status: import('./domain').TenantDiscoveryRunStatus;
  /** `targeted` = a Design & Build Validate check, not a real sync */
  kind: import('./domain').TenantDiscoveryRunKind;
  started_by: string;
  started_at: string | null;
  finished_at: string | null;
  /** object types this run covered; null = a full discovery */
  scope_types: import('./domain').TenantObjectType[] | null;
  progress: TenantDiscoveryProgress;
  summary: Record<string, unknown>;
  error: string | null;
  created_at: string;
}

/** One recorded change to a discovered object (`tenant_object_versions`). */
export interface TenantObjectVersion {
  id: string;
  object_id: string;
  run_id: string | null;
  object_type: import('./domain').TenantObjectType;
  object_key: string;
  display_name: string | null;
  change_kind: import('./domain').TenantObjectChangeKind;
  /** top-level `data` keys that differ between `before` and `after` */
  changed_fields: string[];
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  changed_at: string;
}

/** A row of the current-snapshot inventory (`tenant_objects`). */
export interface TenantObject {
  id: string;
  object_type: import('./domain').TenantObjectType;
  object_key: string;
  display_name: string | null;
  data: Record<string, unknown>;
  first_seen_run_id: string | null;
  last_seen_run_id: string | null;
  discovered_at: string;
  removed_at: string | null;
  /** In lists: the Site Data site this voice app / resource account is already on (null when it isn't on one). */
  site_id?: string | null;
  site_code?: string | null;
  site_name?: string | null;
  /** In lists: true when Site Data already holds this object (even if that row has no site). */
  in_site_data?: boolean;
}

/** The "hot" projection of a discovered user (`tenant_users`) - what the UI lists and autofill reads. */
export interface TenantUserSummary {
  id: string;
  object_id: string;
  upn: string;
  entra_id: string | null;
  display_name: string | null;
  account_type: string | null;
  account_enabled: boolean | null;
  enterprise_voice_enabled: boolean;
  line_uri: string | null;
  telephone_numbers: { number: string; category?: string }[];
  feature_types: string[];
  assigned_plans: unknown[];
  usage_location: string | null;
  department: string | null;
  job_title: string | null;
  interpreted_user_type: string | null;
  /** policy name per policy type, e.g. { TeamsCallingPolicy: 'Global' } */
  policies: Record<string, string | null>;
  when_changed: string | null;
  last_seen_run_id: string | null;
  removed_at: string | null;
  /** id of the Site Data user linked to this tenant user, when one exists */
  discovery_user_id?: string | null;
  /** Discovery's Users list: the type of the user's number (Direct Routing, Calling Plan...), from the numbers Teams has */
  number_type?: string | null;
}

export interface TenantPolicySummary {
  id: string;
  object_id: string;
  policy_type: import('./domain').TenantPolicyType;
  identity: string;
  name: string;
  is_global: boolean;
  data: Record<string, unknown>;
  last_seen_run_id: string | null;
  removed_at: string | null;
}

/**
 * A live customer-tenant sign-in, with the engineer who established it. A
 * connection may only be used by its owner or a SUPER_ADMIN — see docs/SECURITY.md.
 */
export interface TenantConnectionInfo {
  id: string;
  status: 'pending' | 'active' | 'expired' | 'closed';
  /** the customer-tenant admin account the engineer signed in as */
  upn: string | null;
  tenant_domain: string | null;
  started_at: string;
  expires_at: string | null;
  /** the Voxshift user who signed in (null if the account was since removed) */
  owner: { id: string; name: string | null; email: string } | null;
  /** true when the requesting user established this session */
  isMine: boolean;
}

/**
 * A shared phone endpoint derived from the users / resource-account snapshot:
 * a Common Area Phone account, or a phone-enabled resource account. There is no
 * Graph API for the physical device inventory (Microsoft retired it), so this is
 * "which phone endpoints exist", not hardware model / serial / firmware.
 */
export interface TenantEndpoint {
  /** tenant_users.id for a common area phone, tenant_objects.id for a resource account: what "add to site" names */
  id: string;
  kind: 'common_area_phone' | 'resource_account';
  name: string | null;
  upn: string | null;
  /** E.164, or null when no number is assigned */
  number: string | null;
  callingPolicy: string | null;
  ipPhonePolicy: string | null;
  enabled: boolean | null;
}

/**
 * A row of the M365 group cache (`tenant_groups`), synced from Microsoft
 * Graph on the optional second sign-in and kept fresh by discovery runs -
 * drives `GroupAutocomplete`'s Shared Voicemail groupId picker and the
 * Discovery page's "M365 groups" tab.
 */
export interface TenantGroupSummary {
  object_id: string;
  display_name: string;
  mail: string | null;
  synced_at: string;
  /** The people in the group, read only for groups the voice apps use. null = not read. */
  members?: TenantGroupMember[] | null;
}

/** One person in a Microsoft 365 group. */
export interface TenantGroupMember {
  name: string;
  upn: string | null;
}

/** `GET .../tenant-discovery/summary` */
export interface TenantDiscoverySummary {
  /**
   * The customer's own Microsoft tenant: a Teams sign-in to any other is refused. 'recorded' = checked on every sign-in; 'discovered' =
   * not recorded yet, taken from the discovered data (it is recorded by the next sign-in). null = unknown until the first sign-in.
   */
  microsoftTenant: { id: string; name: string | null; source: 'recorded' | 'discovered'; recordedAt: string | null } | null;
  tenant: { id: string | null; displayName: string | null; domains: string[] } | null;
  lastRun: TenantDiscoveryRun | null;
  /** the requesting user's own active session (or null) */
  activeConnection: TenantConnectionInfo | null;
  /** every active session for this customer for a SUPER_ADMIN; just the caller's own otherwise */
  activeConnections: TenantConnectionInfo[];
  /** true when the caller may run a sync on any engineer's session (SUPER_ADMIN) */
  canManageConnections: boolean;
  /** live objects per type; `user` counts enabled accounts only (disabled ones are in `disabledUsers`) */
  counts: Partial<Record<import('./domain').TenantObjectType, number>>;
  linkedDiscoveryUsers: number;
  /** disabled accounts Discovery kept because they are licensed for Teams or named in Site Data or Design & Build */
  disabledUsers: number;
  /** rows in `tenant_groups` - see `TenantGroupSummary` */
  groupsCount: number;
  /** per-customer Discovery settings */
  settings: {
    filterUsers: boolean;
    notifyOnComplete: boolean;
    autoAddByNumberRange: boolean;
    /** what the last automatic add did, null if it has not run */
    autoAddLast: { at: string; added: number; skipped: number; bySite: Record<string, number> } | null;
  };
}

/* ------------------------------ Design & Build ----------------------------- */

/**
 * Live-vs-target comparison for one build_users/build_caps row, computed by
 * joining against Discovery's tenant_users/tenant_policies - the replacement
 * for the build workbook's manually-refreshed `G-*` columns.
 */
/** A designed number that differs from the live one or from Site Data's - see BuildRowValidation.numberChange. */
export interface NumberChange {
  designed: string;
  /** the number the user has live in the tenant now, when it differs from the designed one */
  live: string | null;
  /** the number Site Data assigned, when the site has been submitted and it differs from the designed one */
  dataCollection: string | null;
  decision: 'pending' | 'accepted' | 'rejected';
}

export interface BuildRowValidation {
  /** false if the UPN isn't found in the tenant at all (Discovery hasn't seen it, or it doesn't exist) */
  existsInTenant: boolean;
  /** live state from tenant_users; null when existsInTenant is false or Discovery has never run */
  enterpriseVoiceEnabled: boolean | null;
  liveLineUri: string | null;
  /** true when the row's target e164 is also the target on another build_users/build_caps/build_resource_accounts row in the tenant */
  numberConflict: boolean;
  /**
   * true when the row has a phone number but no `number_type` -
   * Set-CsPhoneNumberAssignment (and therefore Enterprise Voice) needs both
   * and silently skips the row without it. See identityRowWarnings in
   * packages/shared/src/deployment.ts, which is what actually surfaces this
   * on the deployment preview - this flag mirrors it for the Build grid.
   */
  numberTypeMissing: boolean;
  /** the account is disabled in the tenant: it cannot sign in or take calls (found once the user is in the synced data, e.g. after the live check) */
  accountDisabled: boolean;
  /** the account has licence data but no Teams Phone licence, so a number cannot be assigned until it gets one */
  noPhoneLicence: boolean;
  /**
   * The user's usage location in the tenant differs from the country of the site they are being enabled at (or is not set at all).
   * null when it matches, when the user is not in the tenant, or when the site's country is not set or not recognised.
   */
  usageLocationMismatch: { live: string | null; expected: string; country: string } | null;
  /**
   * The customer's requested number (Site Data) differs from the number the design gives the user (`assigned`).
   * null when they match, when nothing was requested, or for rows not linked to a Site Data user.
   * `chosenInDesign`: Design & Build gives a different number from the one Site Data assigned, so the engineer has answered
   * the request; only a record then. Absent on validation stored before this check existed.
   */
  requestedNumberMismatch?: { requested: string; assigned: string | null; chosenInDesign?: boolean } | null;
  /**
   * The designed number differs from the number the user has live in the tenant, or (once the site has been
   * submitted for review) from the one Site Data assigned. The engineer accepts or rejects the change.
   * null when the numbers agree or there is no number. Absent on validation stored before this check existed.
   */
  numberChange?: NumberChange | null;
  /** each target policy whose live effective assignment differs (or is unset) */
  policyMismatches: { key: import('./domain').PolicyKey; label: string; target: string; live: string | null }[];
  /** target policy names that don't exist anywhere in tenant_policies for their type - likely a typo */
  unknownPolicies: { key: import('./domain').PolicyKey; label: string; value: string }[];
  /**
   * Rows with a policy_ids link whose target tenant_policies row still
   * exists but was renamed since - the stored `policies.<key>` name is
   * stale display text, not a broken assignment (deployment always
   * resolves the live name via the id - see worker main.ts).
   */
  renamedPolicies: { key: import('./domain').PolicyKey; label: string; storedName: string; liveName: string }[];
  /** target policy keys Discovery doesn't currently track live (see POLICY_KIND_TO_TENANT_TYPE) */
  untracked: import('./domain').PolicyKey[];
  /**
   * Policies where Site Data asks for one thing and the user has another in Teams, and the design uses Site Data's. Today only the
   * voice routing policy has a Site Data source (the user's calling policy, through the site's calling policy map). Listed only when
   * Teams has a policy of its own for the user (not the Global default). Absent on validation stored before this check existed.
   */
  siteDataPolicyDiffers?: { key: import('./domain').PolicyKey; label: string; siteData: string; live: string }[];
}

/** What happened to one discovered object an engineer added to a site (see addFromDiscoverySchema). */
export interface AddFromDiscoveryItemResult {
  id: string;
  /** what to show: the display name, or the UPN when there is none */
  label: string;
  /** the unique key it was matched on: the UPN, or the object's own id/GUID */
  key: string;
  /** `disabled`: the account is disabled in Microsoft 365, so it is not added */
  dataCollection: 'added' | 'already_on_site' | 'on_other_site' | 'not_found' | 'ambiguous' | 'disabled';
  /** an account added as a user or as a common area phone: where it was routed */
  as?: 'user' | 'cap';
  /** Design & Build: not attempted when switched off or Site Data did not take it */
  designAndBuild: 'added' | 'already_on_site' | 'not_added' | 'off';
  /** the site code it is on, when that is not the one chosen */
  otherSite?: string | null;
  note?: string;
}

/** Result of a quick add (POST build/users|caps/quick-add): what happened to each UPN that was typed. */
export interface BuildQuickAddResult {
  /** imported from the discovered tenant data and added to the site */
  added: { id: string; upn: string; displayName: string | null; number: string | null }[];
  /** already on this site's grid */
  alreadyThere: string[];
  /** not in the discovered tenant data (or not a valid UPN): nothing was added */
  notFound: string[];
}

/** Result of POST build/validate - see BuildService.validateSite. */
export interface BuildValidateResult {
  rows: number;
  issues: number;
  /**
   * Set when some validated rows had no stored tenant_users match and a
   * live connection was available - a background tenant_discovery_runs job
   * (scope_types: ['user']) is checking just those UPNs. Poll
   * GET tenant-discovery/runs/:id and re-validate (live: false) once it
   * completes. Null when nothing needed a live check, or none was possible.
   */
  liveCheck: { runId: string } | null;
}

/** Per-site rollup shown on the Design & Build landing page. */
export interface BuildSiteRollup {
  id: string;
  sitecode: string;
  name: string | null;
  /** `voiceApps`: the site's auto attendants and call queues in Design & Build. */
  counts: { users: number; caps: number; resourceAccounts: number; voiceApps: number };
  /** rows whose computed BuildRowValidation has any issue (missing/mismatch/unknown/conflict) */
  validationIssues: number;
  /** `failed` mirrors deployments.summary.failed - a `completed` run with failed > 0 finished cleanly but changed nothing for those rows, so callers must check this alongside `status` rather than treating `completed` alone as success (see DeploymentSiteWorkspace's own runStatusBadge). */
  lastDeployment: { id: string; mode: 'dry_run' | 'execute'; status: string; createdAt: string; failed: number } | null;
}

/** Per-site rollup shown on the Deployment landing page. */
export interface DeploymentSiteRollup {
  id: string;
  sitecode: string;
  name: string | null;
  counts: { users: number; caps: number; resourceAccounts: number };
  /** `failed` mirrors deployments.summary.failed - a `completed` run with failed > 0 finished cleanly but changed nothing for those rows, so callers must check this alongside `status` rather than treating `completed` alone as success (see DeploymentSiteWorkspace's own runStatusBadge). */
  lastDeployment: { id: string; mode: 'dry_run' | 'execute'; status: string; createdAt: string; failed: number } | null;
  /** Rows that no longer match live, as worked out after the latest Discovery sync (see drift.ts); null until a check has run. */
  drift: { drifted: number; awaitingSync: number; computedAt: string } | null;
  /** The site's mode: a project site is still being migrated; an operations site is live and changed through service requests. */
  siteMode: 'project' | 'operations';
  /** Where the site's Site Data review is: deploying a project site before it is accepted builds from data that may still change. */
  siteDataReview: { status: 'draft' | 'submitted' | 'accepted'; acceptedAt: string | null };
}

/**
 * One row of a read-only deployment preview - what planIdentityRow/
 * planResourceAccountRow would produce for this row right now, with no
 * connection and no worker/queue involvement. `calls` is the raw cmdlet
 * data; `renderedCommands` is the same calls pre-rendered to PowerShell text
 * via renderCommand(), for display and for the change-recording document.
 */
/** What a live run is doing to a planned row (packages/db/src/deployment-activity.ts). */
export type DeploymentRowActivity = 'deploying' | 'checking' | 'unconfirmed';

export interface DeploymentPreviewRow {
  rowId: string;
  /** E911 C3 adds the emergency step's objects (E911_DEPLOY_OBJECT_TYPES). */
  objectType: 'user' | 'cap' | 'resource_account' | 'call_queue' | 'auto_attendant' | 'shared_calling_policy' | 'emergency_calling_policy' | 'emergency_call_routing_policy' | 'civic_address' | 'lis_location' | 'lis_subnet' | 'lis_wireless_access_point' | 'lis_switch' | 'lis_port' | 'trusted_ip';
  upn: string;
  calls: CmdletInvocation[];
  renderedCommands: string[];
  /**
   * Data problems that make this row's plan incomplete without producing an
   * error - e.g. a phone number with no assignment type, so
   * Set-CsPhoneNumberAssignment (and Enterprise Voice) silently never fires.
   * A row can have warnings with an empty `calls` (nothing else to change),
   * so it must never be dropped from the preview just because calls is empty.
   */
  warnings: string[];
  /**
   * Why a deployment leaves this user or common area phone out: its blocking validation issues, fixed in
   * Design & Build. Absent or empty means it deploys.
   */
  skipReasons?: string[];
  /** The migration wave a user or common area phone is in (Design & Build's Wave column); null/absent for anything with no wave. */
  wave?: string | null;
  /** Set when the row was deployed and Teams has changed since (see drift.ts); absent for a design not yet deployed. */
  drift?: import('./drift').DriftState;
  /** A live run has just sent this row and Teams hasn't been read back yet, so its planned changes may already be done. */
  activity?: DeploymentRowActivity;
  /**
   * Call queues and auto attendants: what callers will meet once this is deployed, one plain line each (voice-app-plain.ts), such as
   * "Every call: hang up" or "Business hours: menu — 1: transfer to call queue Sales". Shown above the PowerShell.
   */
  plain?: string[];
  /** Auto attendants: true when it would hang up on every call in business hours. Deploy asks to confirm first. */
  hangsUpOnEveryCall?: boolean;
  /**
   * True when this row wasn't in the caller's own `rowIds` selection but was
   * pulled in by DeploymentService.expandScopeWithDependencies - a Call
   * Queue/Auto Attendant's agent or target UPN that matches one of this
   * site's own build_users rows. Surfaced so the operator can see a
   * dependency was added automatically instead of it being invisible.
   */
  autoIncluded?: boolean;
}

/** A row from the general-purpose per-tenant file store (see FilesTable). */
export interface FileRow {
  id: string;
  category: 'deployment_change_document' | 'number_port_document' | 'resource_account_request' | 'handover_pack' | 'handover_diagram' | 'service_request_attachment' | 'incident_attachment';
  sourceType: string;
  sourceId: string;
  siteId: string | null;
  filename: string;
  contentType: string;
  byteSize: number;
  uploadedBy: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}
export * from './sort';
export * from './calling-settings';
export * from './deployment-groups';
export * from './drift';
export * from './voice-compare';
export * from './design-compare';
export * from './licence-report';
export * from './number-cooloff';
export * from './number-parking';
export * from './number-port-carrier';
export * from './handsets';
export * from './device-status';
export * from './device-inventory';
export * from './device-alerts';
export * from './kuma-branding';
export * from './opening-hours';
export * from './scheduled-run';
export * from './voice-app-access';

/* ----- Site suggestions from number ranges (Discovery; computed in packages/db/src/site-suggestions.ts) ----- */

export type SuggestionKind = 'account' | 'resource_account' | 'auto_attendant' | 'call_queue';

export interface SiteSuggestion {
  kind: SuggestionKind;
  /** tenant_users.id for an account, tenant_objects.id for everything else - what Add to site takes */
  id: string;
  /** an account is a user or a common area phone, from its licence plan */
  as?: 'user' | 'cap';
  label: string;
  /** the UPN, or the object's own key */
  key: string;
  /** the numbers that put it in this site's ranges */
  numbers: string[];
  siteId: string;
  sitecode: string;
  /** suggest: not on any site yet. other_site: already on a different site in Site Data (never moved automatically). */
  state: 'suggest' | 'other_site';
  onSiteId?: string;
  onSitecode?: string;
}

export interface MixedSuggestion {
  kind: SuggestionKind;
  id: string;
  label: string;
  /** its numbers are in the ranges of more than one site, so no site is suggested */
  sitecodes: string[];
}

export interface SiteSuggestions {
  items: SiteSuggestion[];
  mixed: MixedSuggestion[];
}
export * from './call-flows-visual';
export * from './public-holidays';
