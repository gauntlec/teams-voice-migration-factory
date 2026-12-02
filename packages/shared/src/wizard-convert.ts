import { externalNumberProblem, normalizeFixedRange, type AutoAttendantCallableEntity, type AutoAttendantCallFlow, type AutoAttendantMenuOption, type AutoAttendantSchedule } from './deployment';
import type { BuildAutoAttendantCreateInput, BuildCallQueueCreateInput } from './dto';
import type { AutoAttendantWizardAnswers, CallQueueWizardAnswers, WizardCallFlow, WizardMenuOption, WizardTarget, WizardWeeklyHours } from './wizard';

/**
 * Converts the AA/CQ creation wizard's plain-language capture into a real,
 * deployable `build_auto_attendants`/`build_call_queues` row - the "Import
 * to Design & Build" action (Site Data's Call flows tab). Pure and
 * DB-free by design: anything that needs a live lookup (matching a
 * free-text person's name to a synced user, or a department name to an
 * already-built Call Queue/Auto Attendant) is injected by the caller via
 * `WizardResolvers`, so this module stays testable and has no knowledge of
 * tenantDb.
 *
 * A person or department that doesn't match anything synced is never
 * dropped - it's carried through as typed (the wizard's whole point is to
 * let an engineer add someone who isn't synced yet), and flagged in the
 * returned `warnings` so it's easy to find and confirm/fix after import.
 * Only a genuinely empty/unset answer produces no destination.
 */

export interface WizardResolvers {
  /** Exact match against a synced tenant user (by UPN or display name) - returns their canonical UPN, or undefined if nothing matches. */
  resolvePerson: (label: string) => string | undefined;
  /** Exact match against this site's existing build_call_queues/build_auto_attendants (by name) - returns its kind + id, or undefined if nothing matches. */
  resolveTeam: (label: string) => { kind: 'call_queue' | 'auto_attendant'; buildId: string } | undefined;
  /** Resolves a specific Call flows capture (set via "Set up a new call queue", not typed) to its already-imported build row - undefined if that capture hasn't been imported yet. */
  resolveFlow: (flowId: string) => { kind: 'call_queue' | 'auto_attendant'; buildId: string } | undefined;
}
/**
 * The other Call flows captures a wizard's answers point at ("Set up a new call queue", or a planned capture picked as a
 * destination): every `flowId` anywhere in the answers. Importing a capture imports these first, so one Import links them.
 */
export function wizardFlowRefs(answers: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (k === 'flowId' && typeof x === 'string' && x) out.add(x);
        else walk(x);
      }
    }
  };
  walk(answers);
  return [...out];
}

/** Whether any call flow in an auto attendant wizard's answers sends calls to the operator (which needs the operator to be set). */
export function wizardUsesOperator(answers: Pick<AutoAttendantWizardAnswers, 'businessFlow' | 'afterHoursFlow' | 'hoursType' | 'holidaysEnabled' | 'holidays'>): boolean {
  const flows = [answers.businessFlow, answers.hoursType !== 'always' ? answers.afterHoursFlow : undefined, ...(answers.holidaysEnabled ? (answers.holidays ?? []).map((h) => h.flow) : [])];
  return flows.some((cf) => (cf?.mode === 'direct' && cf.target?.kind === 'operator') || (cf?.mode === 'menu' && (cf.options ?? []).some((o) => o.target.kind === 'operator')));
}

const NO_RESOLVERS: WizardResolvers = { resolvePerson: () => undefined, resolveTeam: () => undefined, resolveFlow: () => undefined };

const DTMF_BY_DIGIT: Record<string, AutoAttendantMenuOption['dtmf']> = {
  '0': 'Tone0',
  '1': 'Tone1',
  '2': 'Tone2',
  '3': 'Tone3',
  '4': 'Tone4',
  '5': 'Tone5',
  '6': 'Tone6',
  '7': 'Tone7',
  '8': 'Tone8',
  '9': 'Tone9',
};

const STANDARD_9_TO_5: WizardWeeklyHours = {
  monday: [{ start: '09:00', end: '17:00' }],
  tuesday: [{ start: '09:00', end: '17:00' }],
  wednesday: [{ start: '09:00', end: '17:00' }],
  thursday: [{ start: '09:00', end: '17:00' }],
  friday: [{ start: '09:00', end: '17:00' }],
  saturday: [],
  sunday: [],
};

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An Auto Attendant's "Voicemail" destination is always a shared mailbox - a
 * Microsoft 365 group (Microsoft Learn: "the voice mailbox associated with a
 * Microsoft 365 Group that you specify"); there is no personal-voicemail
 * option on an AA. The wizard's group is used when it was picked from the
 * customer's groups (or its id typed); otherwise the engineer picks it in
 * Design & Build - with a note when the group is still to be made.
 */
function sharedVoicemailTarget(t: WizardTarget | undefined, warnings: string[], where: string): AutoAttendantCallableEntity {
  const label = (t?.label ?? '').trim();
  const id = t?.groupId ?? (GUID_RE.test(label) ? label : undefined);
  if (id && !t?.newGroup) return { kind: 'shared_voicemail', groupId: id };
  warnings.push(
    t?.newGroup
      ? `${where}: goes to the voicemail of a new Microsoft 365 group${label ? ` "${label}"` : ''} that doesn't exist yet. Make the group in Microsoft 365, then choose it in Design & Build, or calls will be disconnected.`
      : `${where}: goes to voicemail${label ? ` ("${label}")` : ''} - in Teams that's a shared voicemail on a Microsoft 365 group. Choose the group in Design & Build, or calls will be disconnected.`,
  );
  // Keep the name the site contact gave, so Design & Build can show and flag the group still to be made (validation-issues.ts).
  return { kind: 'shared_voicemail', ...(label && !GUID_RE.test(label) ? { groupName: label.slice(0, 200) } : {}) };
}

function convertTarget(t: WizardTarget | undefined, resolvers: WizardResolvers, warnings: string[], where: string): AutoAttendantCallableEntity | undefined {
  if (!t) return undefined;
  switch (t.kind) {
    case 'person': {
      const label = (t.label ?? '').trim();
      if (!label) {
        warnings.push(`${where}: no name or email was entered.`);
        return { kind: 'user', upn: undefined };
      }
      const upn = resolvers.resolvePerson(label);
      if (!upn) warnings.push(`${where}: "${label}" doesn't match a synced user yet - carried through as typed, confirm it's a valid UPN/email after import.`);
      return { kind: 'user', upn: upn ?? label };
    }
    case 'team': {
      const label = (t.label ?? '').trim();
      // A pick from the picker's "planned" suggestions carries flowId, a
      // hard link resolved by id (immune to renames); a typed/freeform name
      // falls back to the existing name-match against already-built rows.
      const match = t.flowId ? resolvers.resolveFlow(t.flowId) : label ? resolvers.resolveTeam(label) : undefined;
      if (match) return { kind: match.kind, buildId: match.buildId };
      warnings.push(
        t.flowId
          ? `${where}: routes to "${label || 'a planned capture'}", which isn't on this site's Call flows any more or couldn't be imported - pick it again in the wizard, then import this again.`
          : `${where}: routes to "${label || 'a department'}" - link it to the right Auto Attendant or Call Queue after import.`,
      );
      return { kind: 'call_queue' };
    }
    case 'message':
      // A menu option plays this as an Announcement (see convertMenuOption) -
      // anywhere else (a direct redirect, the operator) has no message form.
      warnings.push(`${where}: playing a message is only possible as a menu option - choose a destination for this after import.`);
      return undefined;
    case 'voicemail':
      return sharedVoicemailTarget(t, warnings, where);
    case 'external':
      if (!t.label) {
        warnings.push(`${where}: no outside number was entered.`);
        return undefined;
      }
      {
        const problem = externalNumberProblem(t.label);
        if (problem) warnings.push(`${where}: ${problem}. Correct it in Design & Build, or Teams may not reach it.`);
      }
      return { kind: 'external', number: t.label };
    case 'operator':
      // Handled by the caller (menu options: action becomes TransferCallToOperator with no target object). Meaningless at the AA's own -Operator field.
      return undefined;
    case 'call_queue': {
      const match = t.flowId ? resolvers.resolveFlow(t.flowId) : undefined;
      if (match) return { kind: match.kind, buildId: match.buildId };
      warnings.push(
        `${where}: routes to a call queue${t.label ? ` ("${t.label}")` : ''} set up in the wizard, which isn't on this site's Call flows any more or couldn't be imported - pick it again in the wizard, then import this again.`,
      );
      return { kind: 'call_queue' };
    }
  }
}

function convertMenuOption(opt: WizardMenuOption, resolvers: WizardResolvers, warnings: string[], flowLabel: string): AutoAttendantMenuOption {
  const converted = convertMenuAction(opt, resolvers, warnings, flowLabel);
  return opt.voiceCommand === undefined || converted.dtmf === 'Automatic' ? converted : { ...converted, voiceResponse: opt.voiceCommand.trim() };
}

function convertMenuAction(opt: WizardMenuOption, resolvers: WizardResolvers, warnings: string[], flowLabel: string): AutoAttendantMenuOption {
  const dtmf = DTMF_BY_DIGIT[opt.key] ?? 'Automatic';
  if (opt.target.kind === 'operator') return { dtmf, action: 'TransferCallToOperator' };
  // "Play a message" - an Announcement: played, then the caller returns to the menu.
  if (opt.target.kind === 'message' && opt.target.label?.trim()) {
    return { dtmf, action: 'Announcement', prompt: { type: 'Text', text: opt.target.label.trim() } };
  }
  const target = convertTarget(opt.target, resolvers, warnings, `${flowLabel}, option "${opt.label}"`);
  return target ? { dtmf, action: 'TransferCallToTarget', target } : { dtmf, action: 'DisconnectCall' };
}

function convertCallFlow(cf: WizardCallFlow, resolvers: WizardResolvers, warnings: string[], label: string): AutoAttendantCallFlow {
  const greetings = cf.greeting ? [{ type: 'Text' as const, text: cf.greeting }] : [];
  if (cf.mode === 'menu') {
    const options = (cf.options ?? []).map((o) => convertMenuOption(o, resolvers, warnings, label));
    if (!options.length) warnings.push(`${label}: no menu options were added, so callers will hear the greeting and then be disconnected.`);
    const menuPrompt = cf.menuPrompt?.trim();
    return { greetings, menu: { enableDialByName: cf.allowDialByName, options, ...(menuPrompt ? { prompts: [{ type: 'Text' as const, text: menuPrompt }] } : {}) } };
  }
  // 'direct' and 'voicemail' both collapse to a single catch-all menu option
  // (DTMF 'Automatic', Teams' own sentinel for "no key pressed") - the
  // existing deploy machinery has no separate "redirect with no menu"
  // shape, this is how a plain forward is already represented.
  // "Play the message, then hang up": the greeting, then Disconnect (New-CsAutoAttendantMenuOption -Action DisconnectCall -DtmfResponse Automatic).
  if (cf.mode === 'disconnect') {
    if (!greetings.length) warnings.push(`${label}: the call is ended with no message - add the message to play in Design & Build if one is wanted.`);
    return { greetings, menu: { options: [{ dtmf: 'Automatic', action: 'DisconnectCall' }] } };
  }
  if (cf.mode === 'voicemail') {
    return { greetings, menu: { options: [{ dtmf: 'Automatic', action: 'TransferCallToTarget', target: sharedVoicemailTarget(cf.target?.kind === 'voicemail' ? cf.target : undefined, warnings, label) }] } };
  }
  // "Send every call to the operator": the catch-all option transfers to the AA's own -Operator (New-CsAutoAttendantMenuOption
  // -Action TransferCallToOperator -DtmfResponse Automatic), the same shape voice-app-wizard.ts reads back as direct-to-operator.
  // Without this convertTarget gives nothing for 'operator' and the flow was saved as a disconnect.
  if (cf.target?.kind === 'operator') return { greetings, menu: { options: [{ dtmf: 'Automatic', action: 'TransferCallToOperator' }] } };
  const target = convertTarget(cf.target, resolvers, warnings, label);
  if (!target) warnings.push(`${label}: no destination was chosen - calls will be disconnected until this is set.`);
  return {
    greetings,
    menu: { options: [target ? { dtmf: 'Automatic', action: 'TransferCallToTarget', target } : { dtmf: 'Automatic', action: 'DisconnectCall' }] },
  };
}

export function convertAutoAttendantWizard(
  answers: AutoAttendantWizardAnswers,
  opts: { siteId: string; name: string; resolvers?: WizardResolvers },
): { value: BuildAutoAttendantCreateInput; warnings: string[] } {
  const warnings: string[] = [];
  const resolvers = opts.resolvers ?? NO_RESOLVERS;

  const default_call_flow = convertCallFlow(answers.businessFlow, resolvers, warnings, 'Business hours');

  let after_hours_call_flow: AutoAttendantCallFlow | null = null;
  let schedule: AutoAttendantSchedule | null = null;
  if (answers.hoursType !== 'always' && answers.afterHoursFlow) {
    after_hours_call_flow = convertCallFlow(answers.afterHoursFlow, resolvers, warnings, 'After hours');
    // The schedule marks BUSINESS hours; `complement: true` fires the
    // after-hours flow outside them - see autoAttendantScheduleSchema's
    // own comment in dto.ts.
    const weekly = answers.hoursType === 'custom' && answers.customHours ? answers.customHours : STANDARD_9_TO_5;
    schedule = { type: 'weekly', weekly: { ...weekly, complement: true } };
  }

  // The wizard's "From"/"To" date pickers are inclusive days; stored in the
  // canonical exclusive-end form Discovery reads back from a live schedule
  // (see normalizeFixedRange) so a deployed holiday compares equal to itself.
  const holiday_call_flows = answers.holidaysEnabled
    ? (answers.holidays ?? []).flatMap((h) => {
        const range = normalizeFixedRange({ start: h.dateRange.start, end: h.dateRange.end });
        if (!range) {
          warnings.push(`Holiday "${h.name}": no valid start date was entered, so it was left out - add its dates in Design & Build.`);
          return [];
        }
        return [
          {
            name: h.name,
            callFlow: convertCallFlow(h.flow, resolvers, warnings, `Holiday "${h.name}"`),
            schedule: { type: 'fixed' as const, fixed: { ranges: [range] } },
          },
        ];
      })
    : [];

  const operator = answers.operator ? (convertTarget(answers.operator, resolvers, warnings, 'Operator') ?? null) : null;
  // TransferCallToOperator reaches the AA's own -Operator (Microsoft Learn): with none set Teams has nowhere to send the call.
  const usesOperator = [default_call_flow, after_hours_call_flow, ...holiday_call_flows.map((h) => h.callFlow)].some((cf) =>
    cf?.menu.options.some((o) => o.action === 'TransferCallToOperator'),
  );
  if (usesOperator && !operator) warnings.push('Calls are sent to the operator, but no operator is set - choose who the operator is, or those calls will not be transferred.');

  return {
    value: {
      site_id: opts.siteId,
      name: opts.name,
      language_id: answers.languageId,
      time_zone_id: answers.timeZoneId,
      voice_response_enabled: !!answers.voiceInputs,
      operator,
      default_call_flow,
      after_hours_call_flow,
      holiday_call_flows,
      schedule,
    },
    warnings,
  };
}

export function convertCallQueueWizard(
  answers: CallQueueWizardAnswers,
  opts: { siteId: string; name: string; resolvers?: WizardResolvers },
): { value: BuildCallQueueCreateInput; warnings: string[] } {
  const warnings: string[] = [];
  const resolvers = opts.resolvers ?? NO_RESOLVERS;

  // Every non-blank name the customer typed ends up in `agents` - matched
  // to their canonical UPN when possible, carried through as typed
  // otherwise, never silently dropped (a typed-but-unmatched name used to
  // vanish from the created queue entirely - confirmed live this session).
  const agents: string[] = [];
  for (const a of answers.agents) {
    const label = a.trim();
    if (!label) continue;
    const upn = resolvers.resolvePerson(label);
    if (upn) agents.push(upn);
    else {
      agents.push(label);
      warnings.push(`Agent "${label}" doesn't match a synced user yet - carried through as typed, confirm it's a valid UPN/email after import.`);
    }
  }

  // Group agents are kept by their object id (the wizard picks them from Discovery's group list). Anything else typed can't be sent
  // to Teams, so it is named and left for Design & Build.
  const groupIds: string[] = [];
  for (const g of answers.agentGroups ?? []) {
    const id = g.trim();
    if (!id) continue;
    if (GUID_RE.test(id)) {
      if (!groupIds.some((x) => x.toLowerCase() === id.toLowerCase())) groupIds.push(id);
    } else warnings.push(`Agent group "${id}" isn't a group chosen from the list - add it in Design & Build after import.`);
  }

  // Shaped to match buildCallQueueWritable's callQueueActionSchema exactly
  // (target: string | undefined, never null) - deployment.ts's own
  // CallQueueActionSettings allows `null` for a resolved-but-empty target,
  // which the create DTO doesn't accept.
  // Set-CsCallQueue's per-action target rules (Microsoft Learn): Forward = a
  // person or a phone number, Voicemail = whose personal voicemail,
  // SharedVoicemail = a Microsoft 365 group. People are matched to a synced
  // user exactly like agents; a group can't be searched from the wizard.
  const actionSettings = (a: { action: string; forwardTo?: string; message?: string }, label: string, threshold?: number) => {
    const typed = a.forwardTo?.trim() || undefined;
    let target: string | undefined;
    let groupName: string | undefined;
    if (a.action === 'Forward' || a.action === 'Voicemail') {
      if (!typed) {
        warnings.push(
          a.action === 'Forward'
            ? `${label}: "Forward" was chosen but no destination was entered - set one after import.`
            : `${label}: "Send to voicemail" was chosen but no person was entered - choose whose voicemail after import.`,
        );
      } else {
        const upn = /^\+?[\d\s()-]+$/.test(typed) || typed.toLowerCase().startsWith('tel:') ? undefined : resolvers.resolvePerson(typed);
        if (!upn && a.action === 'Voicemail') warnings.push(`${label}: "${typed}" doesn't match a synced user yet - confirm whose voicemail this is after import.`);
        target = upn ?? typed;
      }
    } else if (a.action === 'SharedVoicemail') {
      if (typed && GUID_RE.test(typed)) target = typed;
      else if (typed) groupName = typed.slice(0, 200);
      if (!target) warnings.push(`${label}: shared voicemail${typed ? ` ("${typed}")` : ''} needs its Microsoft 365 group chosen in Design & Build after import.`);
    }
    // a message before a disconnect is the action's prompt in Design & Build (redirectPrompt -> -<X>DisconnectTextToSpeechPrompt)
    const message = a.action === 'Disconnect' || a.action === 'DisconnectWithBusy' ? a.message?.trim() || undefined : undefined;
    return { action: a.action, ...(threshold !== undefined ? { threshold } : {}), target, ...(message ? { redirectPrompt: message } : {}), ...(groupName ? { groupName } : {}) };
  };

  return {
    value: {
      site_id: opts.siteId,
      name: opts.name,
      routing_method: answers.routingMethod,
      agent_alert_time: answers.agentAlertTime,
      presence_based_routing: answers.presenceBasedRouting,
      agents,
      ...(groupIds.length ? { distribution_lists: groupIds } : {}),
      overflow: actionSettings(answers.overflow, 'When too many calls are waiting', answers.overflowThreshold),
      timeout: actionSettings(answers.timeout, 'When someone waits too long', answers.timeoutThreshold),
      // No live NoAgentThreshold exists in Teams' own model - see CallQueueLiveState's comment in deployment.ts.
      no_agent_action: actionSettings(answers.noAgents, 'When nobody is available'),
      no_agent_apply_to: answers.noAgentsApplyTo,
      language_id: answers.languageId,
    },
    warnings,
  };
}
