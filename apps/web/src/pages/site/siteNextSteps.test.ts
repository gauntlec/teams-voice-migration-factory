import { describe, expect, it } from 'vitest';
import type { BuildSiteRollup } from '@tvmf/shared';
import { siteSteps } from './siteNextSteps';

// The "next step" strip on a project site: the step a site is on is the first one not done.
const rollup = (over: Partial<BuildSiteRollup> = {}): BuildSiteRollup => ({
  id: 's1',
  sitecode: 'LON01',
  name: null,
  counts: { users: 0, caps: 0, resourceAccounts: 0, voiceApps: 0 },
  validationIssues: 0,
  lastDeployment: null,
  ...over,
});
const current = (steps: ReturnType<typeof siteSteps>) => steps.find((s) => !s.done)?.key ?? null;

describe('siteSteps', () => {
  it('walks a site from capture to deploy', () => {
    expect(current(siteSteps('s1', 'draft', rollup()))).toBe('capture');
    expect(current(siteSteps('s1', 'submitted', rollup()))).toBe('accept');
    expect(current(siteSteps('s1', 'accepted', rollup()))).toBe('populate');
    const populated = { counts: { users: 0, caps: 0, resourceAccounts: 0, voiceApps: 2 } };
    expect(current(siteSteps('s1', 'accepted', rollup({ ...populated, validationIssues: 3 })))).toBe('issues');
    expect(siteSteps('s1', 'accepted', rollup({ ...populated, validationIssues: 3 })).find((s) => s.key === 'issues')!.hint).toMatch(/^3 rows/);
    expect(current(siteSteps('s1', 'accepted', rollup(populated)))).toBe('deploy');
    const deployed = { id: 'd', mode: 'execute' as const, status: 'completed', createdAt: '', failed: 0 };
    expect(current(siteSteps('s1', 'accepted', rollup({ ...populated, lastDeployment: deployed })))).toBeNull();
  });

  it('keeps Deploy open after a What-If or a run with failures', () => {
    const populated = { counts: { users: 1, caps: 0, resourceAccounts: 0, voiceApps: 0 } };
    expect(current(siteSteps('s1', 'accepted', rollup({ ...populated, lastDeployment: { id: 'd', mode: 'dry_run', status: 'completed', createdAt: '', failed: 0 } })))).toBe('deploy');
    const failed = siteSteps('s1', 'accepted', rollup({ ...populated, lastDeployment: { id: 'd', mode: 'execute', status: 'completed', createdAt: '', failed: 2 } }));
    expect(current(failed)).toBe('deploy');
    expect(failed.at(-1)!.hint).toMatch(/failures/);
  });

  it('shows only the Site Data steps to someone who cannot see Design & Build', () => {
    expect(siteSteps('s1', 'accepted', undefined).map((s) => s.key)).toEqual(['capture', 'accept']);
  });
});
