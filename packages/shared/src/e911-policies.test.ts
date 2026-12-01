import { describe, expect, it } from 'vitest';
import {
  emergencyCallingPolicyFromNotification,
  emergencyCallingPolicyName,
  emergencyNumbersFromLines,
  emergencyNumbersToLines,
  emergencyPlaceSchema,
  parsePlannedPolicyId,
  plannedPolicyId,
  policyChoiceIdSchema,
} from './e911-policies';

const id = '6f1c3c6e-1234-4abc-8def-0123456789ab';

describe('planned policies', () => {
  it('round-trips a planned id and accepts it as a policy choice next to a tenant policy id', () => {
    const v = plannedPolicyId('emergency_calling', id);
    expect(v).toBe(`planned:emergency_calling:${id}`);
    expect(parsePlannedPolicyId(v)).toEqual({ kind: 'emergency_calling', id });
    expect(parsePlannedPolicyId(id)).toBeNull();
    expect(policyChoiceIdSchema.safeParse(v).success).toBe(true);
    expect(policyChoiceIdSchema.safeParse(id).success).toBe(true);
    expect(policyChoiceIdSchema.safeParse('planned:voice_routing:' + id).success).toBe(false);
  });
});

describe('the emergency calling policy from the notification requirements', () => {
  it('maps the mode, the people and the dial-out number', () => {
    expect(emergencyCallingPolicyFromNotification({ mode: 'conference_unmuted', notify: ['desk@contoso.test'], dialOutNumber: '+12065550100', note: '' })).toEqual({
      notification_mode: 'ConferenceUnMuted',
      notification_group: ['desk@contoso.test'],
      dial_out_number: '+12065550100',
    });
  });
  it('notifies nobody for "Don\'t notify" or no requirements', () => {
    expect(emergencyCallingPolicyFromNotification({ mode: 'none', notify: ['x@contoso.test'], dialOutNumber: '1', note: '' })).toEqual({ notification_mode: 'NotificationOnly', notification_group: [], dial_out_number: '' });
    expect(emergencyCallingPolicyFromNotification(null).notification_group).toEqual([]);
  });
  it('is named after the site code', () => {
    expect(emergencyCallingPolicyName('US 01')).toBe('E911-US01');
  });
});

describe('emergency numbers', () => {
  it('reads and writes the one-per-line form with masks after a colon', () => {
    const n = emergencyNumbersFromLines(['911', ' 112: 999; 000 ', ''], 'Emergency');
    expect(n).toEqual([
      { dial_string: '911', dial_mask: '', pstn_usage: 'Emergency' },
      { dial_string: '112', dial_mask: '999; 000', pstn_usage: 'Emergency' },
    ]);
    expect(emergencyNumbersToLines(n)).toEqual(['911', '112: 999; 000']);
  });
});

describe('a row\'s emergency location', () => {
  it('takes the site default, none, a place, an address or a Teams-only location', () => {
    for (const v of [null, 'none', 'main', id, `address:${id}`, 'live:loc-0001']) expect(emergencyPlaceSchema.safeParse(v).success).toBe(true);
    expect(emergencyPlaceSchema.parse('')).toBeNull();
    expect(emergencyPlaceSchema.safeParse('somewhere').success).toBe(false);
  });
});
