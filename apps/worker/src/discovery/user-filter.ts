/**
 * Which `AccountType = 'User'` accounts a Discovery sync keeps. Pure functions, so the rule can be tested without a tenant or a
 * database (user-filter.test.ts). See docs/DISCOVERY.md, "Which users are kept".
 */

type Rec = Record<string, unknown>;

const LIVE_STATUS = new Set(['Enabled', 'Warning']); // Warning = licence grace period

/** The record carries FeatureTypes / AssignedPlan we can actually judge by. */
export function hasLicenceData(r: Rec): boolean {
  return (
    (Array.isArray(r.FeatureTypes) && r.FeatureTypes.length > 0) ||
    (Array.isArray(r.AssignedPlan) && r.AssignedPlan.length > 0)
  );
}

/** Licensed for Teams: any `FeatureTypes` entry, or an active `MCO*` / `TEAMS*` service plan. False when there is no licence data. */
export function hasTeamsLicence(r: Rec): boolean {
  if (Array.isArray(r.FeatureTypes) && r.FeatureTypes.length > 0) return true;
  const plans = Array.isArray(r.AssignedPlan) ? (r.AssignedPlan as Rec[]) : [];
  return plans.some(
    (p) =>
      /^(MCO|TEAMS)/i.test(String(p?.Capability ?? '')) &&
      LIVE_STATUS.has(String(p?.CapabilityStatus ?? '')),
  );
}

/**
 * A Teams-voice migration candidate: licensed for Teams. Fails OPEN - a record with no licence fields at all is kept, not dropped
 * (the run-level probe in `runSpec` handles the case where `-Filter` returns no licence data for anyone). Never applied to
 * ResourceAccount / SfbOnPremUser.
 */
export function isTeamsCandidate(r: Rec): boolean {
  if (!hasLicenceData(r)) return true;
  return hasTeamsLicence(r);
}

/** The account is switched off in Microsoft 365 (`AccountEnabled` false). Anything else, missing included, counts as enabled. */
export function isDisabledAccount(r: Rec): boolean {
  const v = r.AccountEnabled;
  return v === false || (typeof v === 'string' && /^false$/i.test(v));
}

export interface UserKeepOptions {
  /** the Teams-licence filter is on for enabled users this run */
  filterUsers: boolean;
  /** the engineer ticked "include accounts not licensed for Teams" for this run: keep everyone */
  includeUnlicensed?: boolean;
  /** lower-case UPNs that Site Data or Design & Build already names for this customer */
  named: ReadonlySet<string>;
}

/**
 * Whether a sync keeps one `AccountType = 'User'` account.
 *
 * - Enabled accounts: as before - kept when the licence filter is off, otherwise when licensed for Teams (failing open).
 * - Disabled accounts: kept only when they hold a Teams licence (positive evidence, no failing open: a leaver's licences are usually
 *   gone) or when Site Data or Design & Build names them, so those pages can say "Disabled" instead of "not in tenant". The rest are
 *   skipped, as disabled accounts always were. The engineer's "include accounts not licensed for Teams" keeps them all.
 */
export function keepUserAccount(r: Rec, opts: UserKeepOptions): { keep: boolean; disabled: boolean } {
  const disabled = isDisabledAccount(r);
  if (!disabled) return { keep: !opts.filterUsers || isTeamsCandidate(r), disabled };
  if (opts.includeUnlicensed) return { keep: true, disabled };
  const upn = typeof r.UserPrincipalName === 'string' ? r.UserPrincipalName.trim().toLowerCase() : '';
  return { keep: hasTeamsLicence(r) || (!!upn && opts.named.has(upn)), disabled };
}
