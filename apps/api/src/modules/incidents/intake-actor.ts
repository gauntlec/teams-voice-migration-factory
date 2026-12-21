import { DEVICE_MONITORING_ACTOR_ID, DEVICE_MONITORING_ACTOR_NAME } from '@tvmf/shared';
import type { AuthedUser } from '../../common/request';

/**
 * A monitoring alert source as the "user" the incident services act for. Like an assistant it has no account or email; unlike
 * one it is not an AI: its events are "system" events, named for the source, and it never gets a lease or an autonomy level.
 */
export function intakeActor(source: { id: string; name: string }): AuthedUser {
  return {
    id: source.id,
    email: `intake:${source.name}`,
    displayName: `${source.name} (monitoring)`,
    role: 'ENGINEER',
    totpEnrolled: true,
    enrolOnly: false,
    pwresetOnly: false,
    system: { id: source.id, name: source.name },
  };
}

/** Monitoring raising incidents for devices that go down (docs/INTAKE.md): a system actor like an alert source, with a fixed id. */
export function deviceMonitoringActor(): AuthedUser {
  return {
    id: DEVICE_MONITORING_ACTOR_ID,
    email: 'monitoring:devices',
    displayName: DEVICE_MONITORING_ACTOR_NAME,
    role: 'ENGINEER',
    totpEnrolled: true,
    enrolOnly: false,
    pwresetOnly: false,
    system: { id: DEVICE_MONITORING_ACTOR_ID, name: DEVICE_MONITORING_ACTOR_NAME },
  };
}
