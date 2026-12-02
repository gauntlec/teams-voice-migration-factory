import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import {
  AddRegular,
  DeleteRegular,
} from '@fluentui/react-icons';
import {
  Button,
  Card,
  Checkbox,
  Dropdown,
  Field,
  Input,
  Option,
  Radio,
  RadioGroup,
  Text,
  Textarea,
  makeStyles,
  shorthands,
  Switch,
  tokens,
} from '@fluentui/react-components';
import {
  AA_SUPPORTED_LANGUAGES,
  AA_TIME_ZONES,
  type AutoAttendantWizardAnswers,
  type WizardCallFlow,
  type WizardMenuOption,
  type WizardTarget,
  type WizardWeeklyHours,
  autoAttendantWizardProblem,
  cleanAutoAttendantWizardAnswers,
  wizardCallFlowProblem,
  wizardHolidaysProblem,
  wizardUsesOperator,
} from '@tvmf/shared';
import { api, ApiError } from '../api';
import { type Choice } from './records';
import { ResourceAccountCreateDialog } from './ResourceAccountCreateDialog';
import { TargetPicker, VoicemailGroupField, type TeamChoice } from './TargetPicker';
import { WizardShell, type WizardStep } from './WizardShell';

const useLocalStyles = makeStyles({
  gridGap6: { display: "grid", ...shorthands.gap('6px') },
  flexItemsCenterGap8: { display: "flex", ...shorthands.gap('8px'), alignItems: "center" },
  w90: { width: '90px' },
  w120: { width: '120px' },
  gridGap12: { display: "grid", ...shorthands.gap('12px') },
  gridGap8: { display: "grid", ...shorthands.gap('8px') },
  pad10: { ...shorthands.padding("10px") },
  flexWrapItemsEndGap8: { display: "flex", ...shorthands.gap('8px'), alignItems: "end", flexWrap: "wrap" },
  w56: { width: '56px' },
  gridGap10: { display: "grid", ...shorthands.gap('10px') },
  gridGap8Pad10: { ...shorthands.padding("10px"), display: "grid", ...shorthands.gap('8px') },
  gridGap2: { display: "grid", ...shorthands.gap('2px') },
  flexItemsEndGap8: { display: "flex", ...shorthands.gap('8px'), alignItems: "end" },
  minW220: { minWidth: '220px' },
  warningText: { color: tokens.colorStatusWarningForeground1 },
});


const AA_LANGUAGE_CHOICES: Choice[] = AA_SUPPORTED_LANGUAGES.map((l) => ({ value: l.code, label: l.label }));
const AA_TIME_ZONE_CHOICES: Choice[] = AA_TIME_ZONES.map((z) => ({ value: z.id, label: z.label }));

const DAYS: (keyof WizardWeeklyHours)[] = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const DAY_LABELS: Record<string, string> = {
  monday: 'Monday',
  tuesday: 'Tuesday',
  wednesday: 'Wednesday',
  thursday: 'Thursday',
  friday: 'Friday',
  saturday: 'Saturday',
  sunday: 'Sunday',
};

function emptyWeekly(): WizardWeeklyHours {
  return { monday: [], tuesday: [], wednesday: [], thursday: [], friday: [], saturday: [], sunday: [] };
}
const STANDARD_9_TO_5: WizardWeeklyHours = {
  monday: [{ start: '09:00', end: '17:00' }],
  tuesday: [{ start: '09:00', end: '17:00' }],
  wednesday: [{ start: '09:00', end: '17:00' }],
  thursday: [{ start: '09:00', end: '17:00' }],
  friday: [{ start: '09:00', end: '17:00' }],
  saturday: [],
  sunday: [],
};

const WEEKDAYS: (keyof WizardWeeklyHours)[] = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'];
/** Monday to Friday all have the same hours. */
const sameWeekdayHours = (v: WizardWeeklyHours) => WEEKDAYS.every((d) => JSON.stringify(v[d]) === JSON.stringify(v.monday));

/**
 * Opening hours, one row per day. "Same hours Monday to Friday" (on when they already match, as Teams Admin Center offers) shows one row
 * for the five weekdays, so the hours are set once rather than five times; Saturday and Sunday stay separate.
 */
export function WeeklyHoursEditor({ value, onChange }: { value: WizardWeeklyHours; onChange: (v: WizardWeeklyHours) => void }) {
  const ls = useLocalStyles();
  const [sameWeekdays, setSameWeekdays] = useState(() => sameWeekdayHours(value));
  const setDays = (days: (keyof WizardWeeklyHours)[], ranges: WizardWeeklyHours['monday']) =>
    onChange({ ...value, ...Object.fromEntries(days.map((d) => [d, ranges])) } as WizardWeeklyHours);
  const rows: { key: string; label: string; days: (keyof WizardWeeklyHours)[] }[] = sameWeekdays
    ? [{ key: 'weekdays', label: 'Monday to Friday', days: WEEKDAYS }, ...(['saturday', 'sunday'] as const).map((d) => ({ key: d, label: DAY_LABELS[d]!, days: [d] }))]
    : DAYS.map((d) => ({ key: d, label: DAY_LABELS[d]!, days: [d] }));
  return (
    <div className={ls.gridGap6}>
      <Switch
        label="Same hours Monday to Friday"
        checked={sameWeekdays}
        onChange={(_, d) => {
          setSameWeekdays(d.checked);
          // Turning it on copies Monday's hours to the other weekdays, so what is shown is what is saved.
          if (d.checked && !sameWeekdayHours(value)) setDays(WEEKDAYS, value.monday);
        }}
      />
      {rows.map(({ key, label, days }) => {
        const range = value[days[0]!][0];
        return (
          <div key={key} className={ls.flexItemsCenterGap8}>
            <div className={ls.w90}>
              <Text size={200}>{label}</Text>
            </div>
            <Checkbox
              checked={!!range}
              label="Open"
              onChange={(_, c) => setDays(days, c.checked ? [{ start: '09:00', end: '17:00' }] : [])}
            />
            {range && (
              <>
                <Input type="time" value={range.start} onChange={(_, ev) => setDays(days, [{ ...range, start: ev.value }])} className={ls.w120} />
                <Text size={200}>to</Text>
                <Input type="time" value={range.end} onChange={(_, ev) => setDays(days, [{ ...range, end: ev.value }])} className={ls.w120} />
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

const MENU_KEYS = '0123456789'.split('');

function nextMenuKey(options: WizardMenuOption[]): string {
  const used = new Set(options.map((o) => o.key));
  return MENU_KEYS.find((k) => !used.has(k)) ?? String(options.length + 1);
}

const speechRecognitionFor = (languageId: string): boolean => AA_SUPPORTED_LANGUAGES.some((l) => l.code === languageId && l.speechInput);

/** The greeting + routing question shared by the business-hours, after-hours and holiday steps. */
function CallFlowEditor({
  value,
  onChange,
  allowVoicemail = true,
  voiceInputs = false,
  base,
  tenantId,
  siteId,
  teamChoices,
  onFlowCreated,
}: {
  value: WizardCallFlow;
  onChange: (v: WizardCallFlow) => void;
  allowVoicemail?: boolean;
  /** Show a voice command box on each menu option. */
  voiceInputs?: boolean;
  base: string;
  tenantId: string;
  siteId: string;
  teamChoices: TeamChoice[];
  onFlowCreated: () => void;
}) {
  const ls = useLocalStyles();
  const options = value.options ?? [];
  const updateOption = (i: number, next: WizardMenuOption) => onChange({ ...value, options: options.map((o, idx) => (idx === i ? next : o)) });
  const addOption = () =>
    onChange({ ...value, options: [...options, { key: nextMenuKey(options), label: '', target: { kind: 'person', label: '' } }] });
  const removeOption = (i: number) => onChange({ ...value, options: options.filter((_, idx) => idx !== i) });

  return (
    <div className={ls.gridGap12}>
      <Field
        label={value.mode === 'disconnect' ? 'What should we say before hanging up?' : 'What should we say when they call? (optional)'}
        hint={value.mode === 'disconnect' && !value.greeting?.trim() ? 'Without a message the call simply ends.' : undefined}
      >
        <Textarea
          value={value.greeting ?? ''}
          maxLength={1000}
          placeholder={value.mode === 'disconnect' ? 'Thanks for calling Contoso. We are closed - our opening hours are 9am to 5pm, Monday to Friday.' : 'Thanks for calling Contoso...'}
          onChange={(_, d) => onChange({ ...value, greeting: d.value })}
        />
      </Field>
      <RadioGroup value={value.mode} onChange={(_, d) => onChange({ ...value, mode: d.value as WizardCallFlow['mode'] })}>
        <Radio value="menu" label="Offer callers a menu of choices" />
        <Radio value="direct" label="Send every call straight to one place" />
        {allowVoicemail && <Radio value="voicemail" label="Send every call to voicemail" />}
        <Radio value="disconnect" label="Play the message, then hang up" />
      </RadioGroup>
      {value.mode === 'menu' && (
        <div className={ls.gridGap8}>
          <Field label="What should we say to offer the choices?" hint="Read out when the menu plays. If you leave this blank, the message above is used instead.">
            <Textarea
              value={value.menuPrompt ?? ''}
              maxLength={1000}
              placeholder="For Sales press 1. For Support press 2."
              onChange={(_, d) => onChange({ ...value, menuPrompt: d.value })}
            />
          </Field>
          <Checkbox
            checked={!!value.allowDialByName}
            label="Let callers reach someone by saying or typing their name"
            onChange={(_, d) => onChange({ ...value, allowDialByName: !!d.checked })}
          />
          {options.map((opt, i) => (
            <Card key={i} className={ls.pad10}>
              <div className={ls.flexWrapItemsEndGap8}>
                <Field label="Button">
                  <Input value={opt.key} className={ls.w56} maxLength={1} onChange={(_, d) => updateOption(i, { ...opt, key: d.value.slice(0, 1) })} />
                </Field>
                <Field label="Option name">
                  <Input value={opt.label} placeholder="Sales" onChange={(_, d) => updateOption(i, { ...opt, label: d.value })} />
                </Field>
                {voiceInputs && (
                  <Field label="Or the caller can say">
                    <Input value={opt.voiceCommand ?? ''} placeholder="Sales" maxLength={256} onChange={(_, d) => updateOption(i, { ...opt, voiceCommand: d.value })} />
                  </Field>
                )}
                <TargetPicker
                  value={opt.target}
                  onChange={(t) => updateOption(i, { ...opt, target: t ?? { kind: 'person', label: '' } })}
                  base={base}
                  tenantId={tenantId}
                  siteId={siteId}
                  teamChoices={teamChoices}
                  onFlowCreated={onFlowCreated}
                />
                <Button icon={<DeleteRegular />} appearance="subtle" aria-label="Remove option" onClick={() => removeOption(i)} />
              </div>
            </Card>
          ))}
          <Button size="small" icon={<AddRegular />} onClick={addOption} disabled={options.length >= 12}>
            Add option
          </Button>
        </div>
      )}
      {value.mode === 'voicemail' && (
        <VoicemailGroupField value={value.target?.kind === 'voicemail' ? value.target : undefined} onChange={(t) => onChange({ ...value, target: t })} tenantId={tenantId} />
      )}
      {value.mode === 'direct' && (
        <TargetPicker
          value={value.target}
          onChange={(t) => onChange({ ...value, target: t })}
          kinds={['person', 'team', 'voicemail', 'external', 'operator', 'call_queue']}
          base={base}
          tenantId={tenantId}
          siteId={siteId}
          teamChoices={teamChoices}
          onFlowCreated={onFlowCreated}
        />
      )}
    </div>
  );
}

/** "voicemail of the group "Reception"", "voicemail of a new group "Reception" (to be made)", or just "voicemail" with no group named. */
const voicemailSummary = (t: WizardTarget | undefined): string =>
  t?.newGroup
    ? `voicemail of a new group${t.label ? ` "${t.label}"` : ''} (to be made)`
    : t?.label
      ? `voicemail of the group "${t.label}"`
      : t?.groupId
        ? 'voicemail of the chosen group'
        : 'voicemail (group not chosen yet)';

const targetSummary = (t: WizardTarget | undefined): string => {
  if (!t) return 'nowhere (not set yet)';
  switch (t.kind) {
    case 'person':
      return `person "${t.label || '(no name entered)'}"`;
    case 'team':
      return `department/team "${t.label || '(no name entered)'}"`;
    case 'message':
      return 'a recorded message';
    case 'voicemail':
      return voicemailSummary(t);
    case 'external':
      return `outside number "${t.label || '(none entered)'}"`;
    case 'operator':
      return 'the operator';
    case 'call_queue':
      return t.flowId ? `call queue "${t.label}"` : 'a call queue (setup not finished)';
  }
};

function flowSummary(cf: WizardCallFlow | undefined, label: string): string[] {
  if (!cf) return [];
  const lines: string[] = [];
  lines.push(`${label}: ${cf.greeting ? `plays "${cf.greeting.slice(0, 60)}${cf.greeting.length > 60 ? '…' : ''}", then` : ''} ${
    cf.mode === 'menu'
      ? `offers a menu of ${(cf.options ?? []).length} option(s)`
      : cf.mode === 'voicemail'
        ? `sends every call to ${voicemailSummary(cf.target?.kind === 'voicemail' ? cf.target : undefined)}`
        : cf.mode === 'disconnect'
          ? 'hangs up'
        : `sends every call to ${targetSummary(cf.target)}`
  }`.trim());
  if (cf.mode === 'menu') {
    for (const o of cf.options ?? []) lines.push(`  · press ${o.key} for "${o.label || '(unnamed)'}" → ${targetSummary(o.target)}`);
  }
  return lines;
}

const DEFAULT_ANSWERS: AutoAttendantWizardAnswers = {
  languageId: 'en-US',
  timeZoneId: 'Eastern Standard Time',
  hoursType: 'standard',
  customHours: emptyWeekly(),
  businessFlow: { mode: 'menu', greeting: '', options: [] },
  afterHoursFlow: { mode: 'voicemail' },
  operator: undefined,
  holidaysEnabled: false,
  holidays: [],
};

/** An existing wizard-captured Call flows row, reopened for editing - see SiteWorkspace.tsx's onEditRow. */
export interface AutoAttendantWizardEditing {
  id: string;
  name: string;
  answers: AutoAttendantWizardAnswers;
  resourceAccountId: string | null;
}

export function AutoAttendantWizard({
  open,
  onOpenChange,
  base,
  tenantId,
  siteId,
  resourceAccountChoices,
  teamChoices,
  onCreated,
  editing,
  forVoiceApp,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  tenantId: string;
  siteId: string;
  resourceAccountChoices: Choice[];
  teamChoices: TeamChoice[];
  onCreated: () => void;
  /** Editing an already-saved wizard capture instead of creating a new one - PATCHes the existing flow row and shows "Save changes" instead of "Create". Render with `key={editing.id}` so each row gets its own fresh state. */
  editing?: AutoAttendantWizardEditing;
  /** Designing the call flow of an auto attendant or call queue already in Site Data (Design call flow): the flow is saved as its capture, named as it, with its resource account. */
  forVoiceApp?: { id: string; name: string; resourceAccountId: string | null };
}) {
  const ls = useLocalStyles();
  const [name, setName] = useState(editing?.name ?? forVoiceApp?.name ?? '');
  const [answers, setAnswers] = useState<AutoAttendantWizardAnswers>(editing?.answers ?? DEFAULT_ANSWERS);
  const [resourceAccountId, setResourceAccountId] = useState(editing?.resourceAccountId ?? forVoiceApp?.resourceAccountId ?? '');
  const [raDialogOpen, setRaDialogOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () => {
      const body = JSON.stringify({
        ...(editing ? {} : { site_id: siteId, kind: 'auto_attendant', ...(forVoiceApp ? { voice_app_id: forVoiceApp.id } : {}) }),
        name,
        description: `Captured via the Auto Attendant wizard - ${flowSummary(answers.businessFlow, 'Business hours')[0] ?? ''}`,
        wizard_answers: cleanAutoAttendantWizardAnswers(answers),
        wizard_version: 1,
        resource_account_id: resourceAccountId || null,
      });
      return editing ? api(`${base}/flows/${editing.id}`, { method: 'PATCH', body }) : api(`${base}/flows`, { method: 'POST', body });
    },
    onSuccess: () => {
      onOpenChange(false);
      if (!editing) {
        setName('');
        setAnswers(DEFAULT_ANSWERS);
        setResourceAccountId('');
      }
      onCreated();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Save failed'),
  });

  const steps: WizardStep[] = [
    {
      key: 'basics',
      title: 'Basics',
      validate: () => (!name.trim() ? 'Give this phone menu a name.' : null),
      content: (
        <>
          <Field label="What do you want to call this phone menu?" required>
            <Input value={name} placeholder="Main Reception" onChange={(_, d) => setName(d.value)} />
          </Field>
          <Field label="What language should the automated voice speak?">
            <Dropdown
              value={AA_LANGUAGE_CHOICES.find((c) => c.value === answers.languageId)?.label ?? ''}
              selectedOptions={[answers.languageId]}
              onOptionSelect={(_, d) =>
                setAnswers((a) => {
                  const languageId = d.optionValue ?? a.languageId;
                  return { ...a, languageId, voiceInputs: speechRecognitionFor(languageId) ? a.voiceInputs : false };
                })
              }
            >
              {AA_LANGUAGE_CHOICES.map((c) => (
                <Option key={c.value} value={c.value}>
                  {c.label}
                </Option>
              ))}
            </Dropdown>
          </Field>
          <Field hint={speechRecognitionFor(answers.languageId) ? 'Callers can also say the key number. You can add a word such as "Sales" to each menu option.' : 'Teams has no speech recognition for this language, so callers can only press keys.'}>
            <Checkbox
              label="Let callers speak their choice as well as pressing a key"
              checked={!!answers.voiceInputs}
              disabled={!speechRecognitionFor(answers.languageId) && !answers.voiceInputs}
              onChange={(_, d) => setAnswers((a) => ({ ...a, voiceInputs: !!d.checked }))}
            />
          </Field>
          <Field label="What time zone is this for?">
            <Dropdown
              value={AA_TIME_ZONE_CHOICES.find((c) => c.value === answers.timeZoneId)?.label ?? ''}
              selectedOptions={[answers.timeZoneId]}
              onOptionSelect={(_, d) => setAnswers((a) => ({ ...a, timeZoneId: d.optionValue ?? a.timeZoneId }))}
            >
              {AA_TIME_ZONE_CHOICES.map((c) => (
                <Option key={c.value} value={c.value}>
                  {c.label}
                </Option>
              ))}
            </Dropdown>
          </Field>
        </>
      ),
    },
    {
      key: 'hours',
      title: 'Hours',
      content: (
        <>
          <Text block>When is this normally open?</Text>
          <RadioGroup value={answers.hoursType} onChange={(_, d) => setAnswers((a) => ({ ...a, hoursType: d.value as typeof a.hoursType }))}>
            <Radio value="always" label="Open 24/7 - no separate after-hours message needed" />
            <Radio value="standard" label="Standard hours - Monday to Friday, 9am to 5pm" />
            <Radio value="custom" label="Custom hours - I'll set them myself" />
          </RadioGroup>
          {answers.hoursType === 'custom' && (
            <WeeklyHoursEditor
              value={answers.customHours ?? emptyWeekly()}
              onChange={(v) => setAnswers((a) => ({ ...a, customHours: v }))}
            />
          )}
        </>
      ),
    },
    {
      key: 'business',
      title: 'During business hours',
      validate: () => wizardCallFlowProblem(answers.businessFlow, 'Business hours'),
      content: (
        <CallFlowEditor voiceInputs={!!answers.voiceInputs}
          value={answers.businessFlow}
          onChange={(v) => setAnswers((a) => ({ ...a, businessFlow: v }))}
          base={base}
          tenantId={tenantId}
          siteId={siteId}
          teamChoices={teamChoices}
          onFlowCreated={onCreated}
        />
      ),
    },
    ...(answers.hoursType !== 'always'
      ? [
          {
            key: 'after-hours',
            title: 'After hours',
            validate: () => wizardCallFlowProblem(answers.afterHoursFlow, 'After hours'),
            content: (
              <CallFlowEditor voiceInputs={!!answers.voiceInputs}
                value={answers.afterHoursFlow ?? { mode: 'voicemail' }}
                onChange={(v) => setAnswers((a) => ({ ...a, afterHoursFlow: v }))}
                base={base}
                tenantId={tenantId}
                siteId={siteId}
                teamChoices={teamChoices}
                onFlowCreated={onCreated}
              />
            ),
          },
        ]
      : []),
    {
      key: 'operator',
      title: 'Operator',
      content: (
        <>
          <Text block>
            If a caller gets stuck or wants to skip the menu, who should they be able to reach? This is optional.
          </Text>
          <TargetPicker
            value={answers.operator}
            onChange={(t) => setAnswers((a) => ({ ...a, operator: t }))}
            kinds={['person', 'external']}
            allowNone
            tenantId={tenantId}
            siteId={siteId}
          />
        </>
      ),
    },
    {
      key: 'holidays',
      title: 'Holidays',
      validate: () => wizardHolidaysProblem(answers),
      content: (
        <>
          <Checkbox
            checked={answers.holidaysEnabled}
            label="Handle public holidays differently"
            onChange={(_, d) => setAnswers((a) => ({ ...a, holidaysEnabled: !!d.checked }))}
          />
          {answers.holidaysEnabled && (
            <div className={ls.gridGap10}>
              {(answers.holidays ?? []).map((h, i) => (
                <Card key={i} className={ls.gridGap8Pad10}>
                  <div className={ls.flexWrapItemsEndGap8}>
                    <Field label="Holiday name">
                      <Input
                        value={h.name}
                        placeholder="Christmas Day"
                        onChange={(_, d) =>
                          setAnswers((a) => ({ ...a, holidays: (a.holidays ?? []).map((x, idx) => (idx === i ? { ...x, name: d.value } : x)) }))
                        }
                      />
                    </Field>
                    <Field label="From">
                      <Input
                        type="date"
                        value={h.dateRange.start}
                        onChange={(_, d) =>
                          setAnswers((a) => ({
                            ...a,
                            holidays: (a.holidays ?? []).map((x, idx) => (idx === i ? { ...x, dateRange: { ...x.dateRange, start: d.value } } : x)),
                          }))
                        }
                      />
                    </Field>
                    <Field label="To">
                      <Input
                        type="date"
                        value={h.dateRange.end}
                        onChange={(_, d) =>
                          setAnswers((a) => ({
                            ...a,
                            holidays: (a.holidays ?? []).map((x, idx) => (idx === i ? { ...x, dateRange: { ...x.dateRange, end: d.value } } : x)),
                          }))
                        }
                      />
                    </Field>
                    <Button
                      icon={<DeleteRegular />}
                      appearance="subtle"
                      aria-label="Remove holiday"
                      onClick={() => setAnswers((a) => ({ ...a, holidays: (a.holidays ?? []).filter((_, idx) => idx !== i) }))}
                    />
                  </div>
                  <CallFlowEditor voiceInputs={!!answers.voiceInputs}
                    value={h.flow}
                    onChange={(v) => setAnswers((a) => ({ ...a, holidays: (a.holidays ?? []).map((x, idx) => (idx === i ? { ...x, flow: v } : x)) }))}
                    base={base}
                    tenantId={tenantId}
                    siteId={siteId}
                    teamChoices={teamChoices}
                    onFlowCreated={onCreated}
                  />
                </Card>
              ))}
              <Button
                size="small"
                icon={<AddRegular />}
                disabled={(answers.holidays ?? []).length >= 10}
                onClick={() =>
                  setAnswers((a) => ({
                    ...a,
                    holidays: [...(a.holidays ?? []), { name: '', dateRange: { start: '', end: '' }, flow: { mode: 'voicemail' } }],
                  }))
                }
              >
                Add holiday
              </Button>
            </div>
          )}
        </>
      ),
    },
    {
      key: 'review',
      title: 'Review',
      content: (
        <>
          <div className={ls.gridGap2}>
            {flowSummary(answers.businessFlow, 'Business hours').map((l, i) => (
              <Text key={i} size={200} block>
                {l}
              </Text>
            ))}
            {answers.hoursType !== 'always' &&
              flowSummary(answers.afterHoursFlow, 'After hours').map((l, i) => (
                <Text key={`ah-${i}`} size={200} block>
                  {l}
                </Text>
              ))}
            {answers.operator && (
              <Text size={200} block>
                Operator: {targetSummary(answers.operator)}
              </Text>
            )}
            {!answers.operator && wizardUsesOperator(answers) && (
              <Text size={200} block className={ls.warningText}>
                Calls are sent to the operator, but no operator is set. Go back to the Operator step and choose one, or those calls will not be transferred.
              </Text>
            )}
          </div>
          <Field label="Resource account that answers this (optional - can be set later)">
            <div className={ls.flexItemsEndGap8}>
              <Dropdown
                value={resourceAccountChoices.find((c) => c.value === resourceAccountId)?.label ?? '— not yet known —'}
                selectedOptions={resourceAccountId ? [resourceAccountId] : []}
                onOptionSelect={(_, d) => setResourceAccountId(d.optionValue ?? '')}
                className={ls.minW220}
              >
                <Option value="">— not yet known —</Option>
                {resourceAccountChoices.map((c) => (
                  <Option key={c.value} value={c.value}>
                    {c.label}
                  </Option>
                ))}
              </Dropdown>
              <Button size="small" onClick={() => setRaDialogOpen(true)}>
                Set up a new resource account
              </Button>
            </div>
          </Field>
          <ResourceAccountCreateDialog
            open={raDialogOpen}
            onOpenChange={setRaDialogOpen}
            base={base}
            tenantId={tenantId}
            siteId={siteId}
            kind="auto_attendant"
            onCreated={(row) => {
              if (row) setResourceAccountId(row.id);
            }}
          />
        </>
      ),
    },
  ];

  return (
    <WizardShell
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        // Reset on Cancel too, not just on a successful save - the "New"
        // instance stays mounted the whole time (WizardTiles just toggles
        // `open`), so leftover text/answers from an abandoned attempt would
        // otherwise still be there next time this tile is opened. Not
        // needed in edit mode - that instance is remounted fresh (key={editing.id})
        // every time a different row is opened for editing.
        if (!o && !editing) {
          setError(null);
          setName('');
          setAnswers(DEFAULT_ANSWERS);
          setResourceAccountId('');
        }
      }}
      title={editing ? `Edit "${editing.name}"` : 'New Auto Attendant'}
      steps={steps}
      completing={save.isPending}
      completeLabel={editing ? 'Save changes' : 'Create'}
      error={error}
      onComplete={() => {
        // checked once more: an earlier step may have been changed after it was passed
        const problem = autoAttendantWizardProblem(answers);
        setError(problem);
        if (!problem) save.mutate();
      }}
    />
  );
}
