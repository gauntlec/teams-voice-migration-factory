import { z } from 'zod';
import {
  CALL_QUEUE_NO_AGENT_ACTIONS,
  CALL_QUEUE_NO_AGENT_APPLY_TO,
  CALL_QUEUE_OVERFLOW_ACTIONS,
  CALL_QUEUE_ROUTING_METHODS,
  CALL_QUEUE_TIMEOUT_ACTIONS,
} from './domain';

/**
 * The Auto Attendant / Call Queue creation wizard (Site Data site
 * workspace, "Call flows" tab) - a guided, plain-language requirements
 * capture a non-technical customer stakeholder could plausibly fill in
 * themselves. Deliberately looser than the Teams-native shapes in dto.ts
 * (`buildAutoAttendantWritable`/`buildCallQueueWritable`) - free text where a
 * real identity would eventually be needed (a person's name, a department),
 * resolved later by `wizard-convert.ts` when an engineer imports the
 * capture into Design & Build. See the "Auto Attendant / Call Queue
 * Creation Wizard" plan for the full design.
 */

const str = (max: number) => z.string().trim().max(max);

/** "Where should this call go?" - the wizard's one routing control, plain-language kinds mapped onto AutoAttendantCallableEntity/CallQueueActionSettings by wizard-convert.ts. */
export const wizardTargetSchema = z
  .object({
    kind: z.enum(['person', 'team', 'message', 'voicemail', 'external', 'operator', 'call_queue']),
    /** Free text: a person's name/email, a department/queue name, a message to play, or an outside phone number - whichever `kind` calls for. Unused for 'voicemail'/'operator'. When `flowId` is set (kind 'call_queue', or 'team' picked from a planned suggestion) this is just that capture's name for display - `flowId` is what actually resolves it. */
    label: str(200).optional(),
    /** The discovery_flows row this points at, when the target was picked by id rather than typed/matched by name - always set for kind 'call_queue' (the "Set up a new call queue" nested wizard flow), optionally set for kind 'team' when picked from the picker's "planned" suggestions (see TargetPicker.tsx). */
    flowId: z.guid().optional(),
    /**
     * kind 'voicemail': the Microsoft 365 group whose shared voicemail takes the calls (Teams has no other voicemail for an auto attendant),
     * picked from the customer's groups; `label` is its name. Typed only (a customer, or a group not read yet), `label` alone.
     */
    groupId: z.guid().optional(),
    /** kind 'voicemail': the group doesn't exist yet and will be made; `label` is the name it should have (bug report "Auto Attendnat Wizard #3"). */
    newGroup: z.boolean().optional(),
  })
  .strict();
export type WizardTarget = z.infer<typeof wizardTargetSchema>;

export const wizardMenuOptionSchema = z
  .object({
    /** "1".."9","0","*","#" - auto-assigned in order, editable. */
    key: str(4).min(1),
    label: str(100).min(1),
    target: wizardTargetSchema,
    /** What a caller can say instead of pressing the key (New-CsAutoAttendantMenuOption -VoiceResponses). */
    voiceCommand: str(256).optional(),
  })
  .strict();
export type WizardMenuOption = z.infer<typeof wizardMenuOptionSchema>;

export const wizardCallFlowSchema = z
  .object({
    /** 'disconnect': the greeting is played and the call ends (Teams admin center: call routing "Disconnect"; PowerShell: a menu option -Action DisconnectCall -DtmfResponse Automatic). */
    mode: z.enum(['menu', 'direct', 'voicemail', 'disconnect']),
    /** Typed text read in the auto attendant's language (Teams: up to 1,000 characters). */
    greeting: str(1000).optional(),
    /** mode === 'menu' only: read out to offer the choices (New-CsAutoAttendantMenu -Prompts). Left out, the greeting is used when deploying. */
    menuPrompt: str(1000).optional(),
    /** mode === 'direct': where every call goes. mode === 'voicemail': the group whose voicemail takes them (kind 'voicemail'). */
    target: wizardTargetSchema.optional(),
    /** mode === 'menu' only. */
    options: z.array(wizardMenuOptionSchema).max(12).optional(),
    allowDialByName: z.boolean().optional(),
  })
  .strict();
export type WizardCallFlow = z.infer<typeof wizardCallFlowSchema>;

const wizardTimeRangeSchema = z.object({ start: str(5), end: str(5) }).strict();
const wizardWeekdayHours = () => z.array(wizardTimeRangeSchema).max(4);
/** A simplified per-day open/close picker - mirrors dto.ts's autoAttendantScheduleSchema.weekly shape exactly (same field names/types) so wizard-convert.ts can pass it straight through. */
export const wizardWeeklyHoursSchema = z
  .object({
    monday: wizardWeekdayHours(),
    tuesday: wizardWeekdayHours(),
    wednesday: wizardWeekdayHours(),
    thursday: wizardWeekdayHours(),
    friday: wizardWeekdayHours(),
    saturday: wizardWeekdayHours(),
    sunday: wizardWeekdayHours(),
  })
  .strict();
export type WizardWeeklyHours = z.infer<typeof wizardWeeklyHoursSchema>;

const autoAttendantWizardAnswersObject = z
  .object({
    languageId: str(20).min(1),
    timeZoneId: str(80).min(1),
    /** New-CsAutoAttendant -EnableVoiceResponse: callers can speak as well as press keys. */
    voiceInputs: z.boolean().optional(),
    hoursType: z.enum(['always', 'standard', 'custom']),
    /** hoursType === 'custom' only. */
    customHours: wizardWeeklyHoursSchema.optional(),
    businessFlow: wizardCallFlowSchema,
    /** Absent when hoursType === 'always' - the business-hours flow is used 24/7, matching Microsoft's own "no after-hours flow specified" behavior. */
    afterHoursFlow: wizardCallFlowSchema.optional(),
    operator: wizardTargetSchema.optional(),
    holidaysEnabled: z.boolean(),
    holidays: z
      .array(
        z
          .object({
            name: str(160).min(1),
            dateRange: z.object({ start: str(20), end: str(20) }).strict(),
            flow: wizardCallFlowSchema,
          })
          .strict(),
      )
      .max(10)
      .optional(),
  })
  .strict();

/**
 * Holidays switched off: whatever holiday rows were filled in before the box was unticked are dropped, not checked (bug report "Auto
 * Attendnat Wizard": ticking and unticking holidays left an empty row that failed with "holidays.0.name: Too small").
 */
export const autoAttendantWizardAnswersSchema = z.preprocess(
  (v) => {
    if (!v || typeof v !== 'object' || (v as { holidaysEnabled?: unknown }).holidaysEnabled !== false) return v;
    const { holidays: _dropped, ...rest } = v as Record<string, unknown>;
    return rest;
  },
  autoAttendantWizardAnswersObject,
);
export type AutoAttendantWizardAnswers = z.infer<typeof autoAttendantWizardAnswersObject>;

/**
 * What's missing from one call flow (business hours, after hours, a holiday), in words for the person filling in the wizard, or null.
 * The wizard checks each step with this before moving on, so nothing reaches the server that it would refuse with a raw validation
 * message (bug report "Auto Attendant Wizard #2": a button left without a name).
 */
export function wizardCallFlowProblem(flow: WizardCallFlow | undefined, where: string): string | null {
  if (!flow) return null;
  if (flow.mode === 'menu') {
    const options = flow.options ?? [];
    // a menu with no buttons is fine only when callers can reach people by name
    if (options.length === 0 && !flow.allowDialByName) return `${where}: add at least one menu option, or choose another way to handle calls.`;
    for (const [i, o] of options.entries()) {
      const button = o.key.trim() ? `button ${o.key.trim()}` : `option ${i + 1}`;
      if (!o.key.trim()) return `${where}: choose which button option ${i + 1} uses.`;
      if (!o.label.trim()) return `${where}: give ${button} a name, for example "Sales".`;
    }
    const keys = options.map((o) => o.key.trim());
    const dup = keys.find((k, i) => keys.indexOf(k) !== i);
    if (dup) return `${where}: button ${dup} is used twice. Give each option its own button.`;
  }
  if (flow.mode === 'direct' && !flow.target) return `${where}: choose where every call goes.`;
  return null;
}

/** What's missing from the holidays step, or null. Nothing when holidays are switched off: those rows are dropped when saving. */
export function wizardHolidaysProblem(answers: Pick<AutoAttendantWizardAnswers, 'holidaysEnabled' | 'holidays'>): string | null {
  if (!answers.holidaysEnabled) return null;
  for (const [i, h] of (answers.holidays ?? []).entries()) {
    const label = h.name.trim() || `Holiday ${i + 1}`;
    if (!h.name.trim()) return `Give holiday ${i + 1} a name, for example "Christmas Day".`;
    if (!h.dateRange.start.trim() || !h.dateRange.end.trim()) return `${label}: choose the first and last day.`;
    if (h.dateRange.end < h.dateRange.start) return `${label}: the last day is before the first day.`;
    const flow = wizardCallFlowProblem(h.flow, label);
    if (flow) return flow;
  }
  return null;
}

/** The first thing missing anywhere in an auto attendant's answers, or null: checked once more before saving. */
export function autoAttendantWizardProblem(answers: AutoAttendantWizardAnswers): string | null {
  return (
    wizardCallFlowProblem(answers.businessFlow, 'Business hours') ??
    (answers.hoursType === 'always' ? null : wizardCallFlowProblem(answers.afterHoursFlow, 'After hours')) ??
    wizardHolidaysProblem(answers)
  );
}

/** The answers as saved: holidays dropped when switched off, so an emptied row can't fail validation. */
export function cleanAutoAttendantWizardAnswers(answers: AutoAttendantWizardAnswers): AutoAttendantWizardAnswers {
  if (answers.holidaysEnabled) return answers;
  const { holidays: _dropped, ...rest } = answers;
  return rest;
}

const callQueueActionAnswerSchema = (actions: readonly [string, ...string[]]) =>
  z
    .object({
      action: z.enum(actions),
      /** Plain text, resolved at import: Forward = a person or phone number; Voicemail = whose personal voicemail; SharedVoicemail = the Microsoft 365 group/shared mailbox name. */
      forwardTo: str(200).optional(),
      /** Disconnect / DisconnectWithBusy only: what the caller hears before Teams hangs up (text to speech) - -<X>DisconnectTextToSpeechPrompt. */
      message: str(1000).optional(),
    })
    .strict();

export const callQueueWizardAnswersSchema = z
  .object({
    languageId: str(20).min(1),
    /** Free-text names/emails - matched against this site's synced users by wizard-convert.ts; anything unmatched is surfaced as a warning at import time. */
    agents: z.array(str(200)).max(50),
    /** Groups whose members answer (Set-CsCallQueue -DistributionLists): each group's Entra object id, picked from Discovery's group list. Left out = none. */
    agentGroups: z.array(str(200)).max(50).optional(),
    routingMethod: z.enum(CALL_QUEUE_ROUTING_METHODS),
    presenceBasedRouting: z.boolean(),
    agentAlertTime: z.number().int().min(15).max(180),
    overflowThreshold: z.number().int().min(0).max(200),
    overflow: callQueueActionAnswerSchema(CALL_QUEUE_OVERFLOW_ACTIONS),
    timeoutThreshold: z.number().int().min(0).max(2700),
    timeout: callQueueActionAnswerSchema(CALL_QUEUE_TIMEOUT_ACTIONS),
    noAgents: callQueueActionAnswerSchema(CALL_QUEUE_NO_AGENT_ACTIONS),
    noAgentsApplyTo: z.enum(CALL_QUEUE_NO_AGENT_APPLY_TO),
  })
  .strict();
export type CallQueueWizardAnswers = z.infer<typeof callQueueWizardAnswersSchema>;
