import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { Text, makeStyles, mergeClasses, shorthands, tokens } from '@fluentui/react-components';
import { CheckmarkCircleFilled, CircleRegular, ArrowRightRegular } from '@fluentui/react-icons';
import type { BuildSiteRollup } from '@tvmf/shared';
import { api } from '../../api';

const useStyles = makeStyles({
  strip: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    ...shorthands.gap('6px', '14px'),
    ...shorthands.padding('8px', '12px'),
    ...shorthands.border('1px', 'solid', tokens.colorNeutralStroke2),
    ...shorthands.borderRadius(tokens.borderRadiusMedium),
    backgroundColor: tokens.colorNeutralBackground2,
  },
  step: { display: 'inline-flex', alignItems: 'center', ...shorthands.gap('4px'), color: tokens.colorNeutralForeground3 },
  done: { color: tokens.colorPaletteGreenForeground1 },
  current: { color: tokens.colorNeutralForeground1, fontWeight: tokens.fontWeightSemibold },
  next: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', ...shorthands.gap('6px') },
});

export interface SiteStep {
  key: 'capture' | 'accept' | 'populate' | 'issues' | 'deploy';
  label: string;
  done: boolean;
  /** what to do now, when this is the step the site is on */
  hint: string;
  /** where to do it, when it's on another page */
  to?: string;
}

/**
 * A project site's way through: capture in Site Data, accept it, Populate Design & Build, clear the Validation issues, deploy. The
 * first two come from the site's review; the rest from the Design & Build rollup (people who can't see Design & Build get the first
 * two only). The step the site is on is the first one not done.
 */
export function siteSteps(siteId: string, review: 'draft' | 'submitted' | 'accepted', build: BuildSiteRollup | null | undefined): SiteStep[] {
  const steps: SiteStep[] = [
    { key: 'capture', label: 'Capture in Site Data', done: review !== 'draft', hint: 'Add the users, phones, numbers and call flows, then Submit for review.' },
    { key: 'accept', label: 'Accept', done: review === 'accepted', hint: 'An engineer checks the Site Data and accepts it.' },
  ];
  if (build === undefined) return steps;
  const counts = build?.counts;
  const populated = !!counts && counts.users + counts.caps + counts.resourceAccounts + counts.voiceApps > 0;
  const issues = build?.validationIssues ?? 0;
  const last = build?.lastDeployment;
  const deployed = !!last && last.mode === 'execute' && last.status === 'completed' && last.failed === 0;
  steps.push(
    { key: 'populate', label: 'Populate Design & Build', done: populated, hint: 'Populate Design & Build from Site Data.', to: `/build/sites/${siteId}` },
    {
      key: 'issues',
      label: 'Check Validation issues',
      done: populated && issues === 0,
      hint: issues ? `${issues} row${issues === 1 ? '' : 's'} with a validation issue to look at.` : 'Run Validate in Design & Build.',
      to: `/build/sites/${siteId}?tab=issues`,
    },
    { key: 'deploy', label: 'Deploy', done: deployed, hint: last?.mode === 'execute' && last.failed ? 'The last deployment had failures: check its run.' : 'Preview and deploy the site.', to: `/deployment/sites/${siteId}` },
  );
  return steps;
}

/** The "next step" strip on a project site's Site Data page. */
export function SiteNextSteps({ tenantId, siteId, review, canSeeBuild }: { tenantId: string; siteId: string; review: 'draft' | 'submitted' | 'accepted'; canSeeBuild: boolean }) {
  const s = useStyles();
  // the same query (and cache) as the Design & Build landing page
  const build = useQuery({
    queryKey: ['build-summary', tenantId],
    enabled: canSeeBuild,
    queryFn: () => api<BuildSiteRollup[]>(`/t/${tenantId}/build/summary`),
  });
  const rollup = canSeeBuild && build.data ? (build.data.find((r) => r.id === siteId) ?? null) : undefined;
  const steps = siteSteps(siteId, review, rollup);
  const current = steps.find((st) => !st.done);

  return (
    <nav aria-label="Next step for this site" className={s.strip}>
      {steps.map((st, i) => (
        <span key={st.key} className={mergeClasses(s.step, st.done && s.done, st === current && s.current)} aria-current={st === current ? 'step' : undefined}>
          {st.done ? <CheckmarkCircleFilled aria-label="done" /> : <CircleRegular aria-hidden />}
          <Text size={200} style={{ color: 'inherit', fontWeight: 'inherit' }}>
            {i + 1}. {st.label}
          </Text>
        </span>
      ))}
      <span className={s.next}>
        {current ? (
          <>
            <Text size={200}>
              <b>Next:</b> {current.hint}
            </Text>
            {current.to && (
              <Link to={current.to}>
                <Text size={200}>
                  Open <ArrowRightRegular style={{ verticalAlign: 'middle' }} />
                </Text>
              </Link>
            )}
          </>
        ) : (
          <Text size={200}>Every step is done. Changes from here on are listed for the engineer.</Text>
        )}
      </span>
    </nav>
  );
}
