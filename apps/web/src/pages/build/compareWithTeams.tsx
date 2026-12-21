import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Button,
  Checkbox,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  MessageBar,
  MessageBarBody,
  Radio,
  RadioGroup,
  Spinner,
  Text,
  makeStyles,
  tokens,
} from '@fluentui/react-components';
import type { ComparePerson, DesignCompareResponse } from '@tvmf/shared';
import { api } from '../../api';
import { Dialog } from '../../components/AppDialog';
import { LoadError } from '../../components/records';
import { differsSentence, personLabel, visibleCompareRows } from '../discovery/compareText';
import { ComparePersonPicker } from '../discovery/compareWith';
import { SideHeading, VoiceCompareTable } from '../discovery/voiceCompareTable';

const useStyles = makeStyles({
  surface: { width: '94vw', maxWidth: '1000px' },
  body: { display: 'grid', rowGap: '10px' },
  muted: { color: tokens.colorNeutralForeground3 },
  list: { margin: 0, paddingLeft: '20px' },
  code: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 },
});

/**
 * "Compare with Teams" on a Design & Build user or common area phone (GET tenant-discovery/compare/design): the designed values next to
 * what Teams has for that address now, or next to another person ("set up like this colleague"). Compared with Teams, what differs is the
 * deployment planner's answer, so it always agrees with Planned changes.
 */
export function DesignCompareDialog({ tid, sheet, row, onClose }: { tid: string; sheet: 'users' | 'caps'; row: { id: string; upn: string }; onClose: () => void }) {
  const s = useStyles();
  const [mode, setMode] = useState<'teams' | 'person'>('teams');
  const [other, setOther] = useState<ComparePerson | null>(null);
  const [onlyDiffs, setOnlyDiffs] = useState(true);
  const withId = mode === 'person' ? other?.id : undefined;
  const q = useQuery({
    queryKey: ['design-compare', tid, sheet, row.id, withId ?? null],
    enabled: mode === 'teams' || !!withId,
    queryFn: () => api<DesignCompareResponse>(`/t/${tid}/tenant-discovery/compare/design?sheet=${sheet}&rowId=${row.id}${withId ? `&with=${withId}` : ''}`),
  });
  const data = q.data;
  const rows = visibleCompareRows(data?.rows ?? [], onlyDiffs);
  const otherHeading =
    data?.against === 'person' && data.other ? (
      <SideHeading name={data.other.displayName ?? data.other.upn} sub={data.other.upn} />
    ) : (
      <SideHeading name="Teams now" sub={row.upn} />
    );

  return (
    <Dialog open onOpenChange={(_, d) => !d.open && onClose()}>
      <DialogSurface className={s.surface}>
        <DialogBody>
          <DialogTitle>Compare with Teams</DialogTitle>
          <DialogContent>
            <div className={s.body}>
              <RadioGroup layout="horizontal" value={mode} onChange={(_, d) => setMode(d.value as 'teams' | 'person')}>
                <Radio value="teams" label={`What Teams has for ${row.upn} now`} />
                <Radio value="person" label="Another person" />
              </RadioGroup>
              {mode === 'person' && <ComparePersonPicker tenantId={tid} value={other} onChange={setOther} label="Compare the design with" />}
              {mode === 'person' && !withId ? (
                <Text size={200} className={s.muted}>
                  Pick someone set up the way this person should be.
                </Text>
              ) : q.isLoading ? (
                <Spinner size="tiny" />
              ) : q.isError ? (
                <LoadError message={(q.error as Error).message} />
              ) : data ? (
                <>
                  <Text size={200} className={s.muted}>
                    {data.source} {data.dataAsOf ? `Last synced ${new Date(data.dataAsOf).toLocaleString()}.` : 'Discovery has not finished a sync yet.'}
                  </Text>
                  {[...data.notes, ...data.warnings].map((n) => (
                    <MessageBar key={n} intent="warning">
                      <MessageBarBody>{n}</MessageBarBody>
                    </MessageBar>
                  ))}
                  <Text weight="semibold">
                    {differsSentence(data.differences.length)}
                    {data.against === 'teams' && data.differences.length === 0 ? ' A deployment would change nothing for this row.' : ''}
                  </Text>
                  {data.differences.length > 0 && (
                    <ul className={s.list}>
                      {data.differences.map((d) => (
                        <li key={d}>
                          <Text size={200}>{d}</Text>
                        </li>
                      ))}
                    </ul>
                  )}
                  <Checkbox label="Show only what differs" checked={onlyDiffs} onChange={(_, d) => setOnlyDiffs(!!d.checked)} />
                  <VoiceCompareTable rows={rows} a={<SideHeading name="Design" sub={data.design.displayName ? personLabel({ displayName: data.design.displayName, upn: data.design.upn }) : data.design.upn} />} b={otherHeading} />
                  {data.plannedCommands.length > 0 && (
                    <details>
                      <summary>
                        <Text size={200}>The {data.plannedCommands.length === 1 ? 'command' : `${data.plannedCommands.length} commands`} a deployment would send (as in Planned changes)</Text>
                      </summary>
                      <pre className={s.code}>{data.plannedCommands.join('\n')}</pre>
                    </details>
                  )}
                </>
              ) : null}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" onClick={onClose}>
              Close
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
