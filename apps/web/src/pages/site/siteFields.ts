import { CALLER_ID_OPTIONS, VOICEMAIL_PROMPT_LANGUAGES } from '@tvmf/shared';
import type { Choice, FieldDef, Row } from '../../components/records';

/**
 * The Add / Edit forms of Site Data's Users and Common area phones tabs. Each has one Phone number box, a searchable picker of the
 * site's free numbers: type or paste a number in any format and it is found by its digits (SearchableChoiceCombobox).
 *
 * Users have no "Requested number" box any more (bug report: one phone number field). The number a user asked for
 * (discovery_users.requested_number) only comes in through Import from Excel, which gives it straight away when it is free; picking a
 * different phone number here answers a request that is still waiting (the API clears it then).
 */
export function siteUserFields(numberChoicesFor: (row: Row | null) => Choice[], policyChoices: Choice[]): FieldDef[] {
  return [
    { key: 'upn', label: 'M365 UPN', required: true, placeholder: 'user@customer.com' },
    { key: 'display_name', label: 'Display name' },
    { key: 'phone_number_id', label: 'Phone number', type: 'ref', searchable: true, choices: numberChoicesFor },
    { key: 'calling_policy_id', label: 'Calling policy', type: 'ref', choices: policyChoices },
    { key: 'caller_id', label: 'Caller ID', type: 'select', options: CALLER_ID_OPTIONS },
    { key: 'voicemail_enabled', label: 'Voicemail enabled', type: 'boolean', default: 'true' },
    {
      key: 'voicemail_language',
      label: 'Voicemail language',
      type: 'ref',
      // Culture codes only - Teams rejects a plain name like "English".
      choices: VOICEMAIL_PROMPT_LANGUAGES.map((l) => ({ value: l.code, label: `${l.label} (${l.code})` })),
    },
    { key: 'call_forwarding', label: 'If a call is unanswered', type: 'unanswered', voicemailKey: 'voicemail_enabled', full: true },
    { key: 'requires_handset', label: 'Requires a physical handset', type: 'boolean' },
    { key: 'handset_model', label: 'Handset model' },
    { key: 'access_port_id', label: 'Access port ID' },
    { key: 'comments', label: 'Comments', type: 'textarea', full: true },
  ];
}

export function siteCapFields(numberChoicesFor: (row: Row | null) => Choice[], policyChoices: Choice[]): FieldDef[] {
  return [
    { key: 'display_name', label: 'Display name', required: true },
    { key: 'upn', label: 'UPN (if known)' },
    { key: 'phone_number_id', label: 'Phone number', type: 'ref', searchable: true, choices: numberChoicesFor },
    { key: 'device_model', label: 'Device model' },
    { key: 'calling_policy_id', label: 'Calling policy', type: 'ref', choices: policyChoices },
    { key: 'caller_id', label: 'Caller ID', type: 'select', options: CALLER_ID_OPTIONS },
    { key: 'access_port_id', label: 'Access port ID' },
    { key: 'comments', label: 'Comments', type: 'textarea', full: true },
  ];
}
