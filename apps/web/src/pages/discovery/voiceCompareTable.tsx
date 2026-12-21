import { Fragment, type ReactNode } from 'react';
import { Badge, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, Text, makeStyles, tokens } from '@fluentui/react-components';
import type { DesignCompareRow, VoiceCompareRow } from '@tvmf/shared';
import { DataTable } from '../../components/DataTable';

const useStyles = makeStyles({
  muted: { color: tokens.colorNeutralForeground3 },
  section: { backgroundColor: tokens.colorNeutralBackground3, fontWeight: tokens.fontWeightSemibold },
  differs: { backgroundColor: tokens.colorPaletteYellowBackground1 },
  detail: { color: tokens.colorNeutralForeground2, paddingLeft: '24px' },
  value: { wordBreak: 'break-word' },
  badges: { display: 'inline-flex', gap: '4px', marginLeft: '6px', flexWrap: 'wrap' },
});

/** A column heading: the name, with the address under it. */
export function SideHeading({ name, sub }: { name: ReactNode; sub?: ReactNode }) {
  const s = useStyles();
  return (
    <>
      {name}
      {sub && (
        <Text size={200} className={s.muted} block>
          {sub}
        </Text>
      )}
    </>
  );
}

/**
 * Two voice setups side by side, by section: Compare users (Discovery, an incident) and Compare with Teams (Design & Build). A row that
 * differs is highlighted; where two policies of one type differ, the settings inside them that differ are listed under it. A Design &
 * Build row says whether a deployment would change it (`planned`).
 */
export function VoiceCompareTable({ rows, a, b }: { rows: (VoiceCompareRow | DesignCompareRow)[]; a: ReactNode; b: ReactNode }) {
  const s = useStyles();
  const sections = [...new Set(rows.map((r) => r.section))];
  return (
    <DataTable size="small" minWidth={640}>
      <TableHeader>
        <TableRow>
          <TableHeaderCell />
          <TableHeaderCell>{a}</TableHeaderCell>
          <TableHeaderCell>{b}</TableHeaderCell>
        </TableRow>
      </TableHeader>
      <TableBody>
        {sections.map((sec) => (
          <Fragment key={sec}>
            <TableRow>
              <TableCell colSpan={3} className={s.section}>
                {sec}
              </TableCell>
            </TableRow>
            {rows
              .filter((r) => r.section === sec)
              .map((r) => {
                const d = r as DesignCompareRow;
                return (
                  <Fragment key={`${sec}-${r.label}`}>
                    <TableRow className={r.differs ? s.differs : undefined}>
                      <TableCell>
                        {r.label}
                        <span className={s.badges}>
                          {r.differs && (
                            <Badge appearance="tint" color="warning" size="small">
                              differs
                            </Badge>
                          )}
                          {d.planned && (
                            <Badge appearance="tint" color="brand" size="small">
                              deployment changes this
                            </Badge>
                          )}
                        </span>
                        {d.note && (
                          <Text size={200} className={s.muted} block>
                            {d.note}
                          </Text>
                        )}
                      </TableCell>
                      <TableCell className={s.value}>{r.a}</TableCell>
                      <TableCell className={s.value}>{r.b}</TableCell>
                    </TableRow>
                    {(r.detail ?? []).map((x) => (
                      <TableRow key={`${r.label}-${x.label}`}>
                        <TableCell className={s.detail}>{x.label}</TableCell>
                        <TableCell className={s.value}>{x.a}</TableCell>
                        <TableCell className={s.value}>{x.b}</TableCell>
                      </TableRow>
                    ))}
                  </Fragment>
                );
              })}
          </Fragment>
        ))}
      </TableBody>
    </DataTable>
  );
}
