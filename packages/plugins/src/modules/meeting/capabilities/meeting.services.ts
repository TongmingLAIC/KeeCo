import type { PluginRegistration } from '../../../composition/mount.js';
import { createMeetingPlugin, meetingProjection } from '@keeco/plugins/meeting';
export {
  MEETING_SKILL_ACTOR,
  authorizeMeeting,
  createMeetingContextReader,
  createMeetingEvidenceReader,
  createMeetingPlugin,
  createMeetingService,
  createMeetingStore,
  createMeetingTaskPort,
  createSessionMeetingEvidenceReader,
  createSessionMeetingTaskTools,
  interruptLocalMeetings,
  isMeetingContextSection,
  meetingProjection,
  meetingRunEvidence,
  meetingSkillDefinitions,
  meetingToolContributions
} from '@keeco/plugins/meeting';
export type {
  MeetingActor,
  MeetingApplicationGuard,
  MeetingService,
  MeetingToolOwners
} from '@keeco/plugins/meeting';

export function meetingRegistration(
  ...args: Parameters<typeof createMeetingPlugin>
): PluginRegistration {
  return {
    name: '@keeco/plugins/meeting',
    projection: meetingProjection,
    plugin: createMeetingPlugin(...args)
  };
}
