import type { Context } from '@keeco/cordis';
import { sessionCapabilityModule, type PluginObject } from '@keeco/plugin-metadata';
import { meetingTools } from './tool-contract.js';
import type { SkillService } from '@keeco/skills';
import { provideMeetingSkills, type MeetingSkillDefinition } from './skills.js';
export { meetingSkillDefinitions, MEETING_SKILL_ACTOR } from './skills.js';
export type { MeetingSkillDefinition, MeetingSkillsCatalog } from './skills.js';
import {
  createMeetingService,
  type MeetingService,
  type MeetingServiceOptions
} from './service.js';
export * from './service.js';
export { isMeetingContextSection } from './context-source.js';
export * from './store.js';
export { interruptLocalMeetings } from './local-recovery.js';
export {
  createMeetingStore,
  meetingResearchDueAt,
  sessionMeetingRevisionsTable,
  sessionMeetingSourcesTable,
  type MeetingStoreOptions
} from './sql-store.js';

declare module '@keeco/cordis' {
  interface Context {
    meeting: MeetingService;
  }
}
export { MEETING_PLUGIN_VERSION, meetingProjection } from './projection.js';
export interface MeetingPluginOptions extends MeetingServiceOptions {
  /** Same publication owner used by the shared skill/session system. */
  skills?: SkillService;
  skillDefinitions?: readonly MeetingSkillDefinition[];
}
export function createMeetingPlugin(options: MeetingPluginOptions): PluginObject {
  return {
    name: 'keeco-meeting',
    session: sessionCapabilityModule('meeting-session', Object.values(meetingTools)),
    provide: ['meeting', ...(options.skills ? ['meetingSkills'] : [])],
    async apply(ctx: Context) {
      const service = await createMeetingService(options);
      const timer = setInterval(() => {
        void service.recoverResearch().catch(() => undefined);
      }, 5_000);
      timer.unref();
      ctx.effect(() => () => {
        clearInterval(timer);
        return service.dispose();
      });
      ctx.provide('meeting', service);
      if (options.skills) provideMeetingSkills(ctx, options.skills, options.skillDefinitions);
    }
  };
}

export * from './tool-contract.js';
export { meetingToolContributions, type MeetingToolOwners } from './tools.js';
export {
  authorizeSessionMeetingReceipt,
  createSessionMeetingEvidenceReader,
  createSessionMeetingTaskTools,
  meetingRunEvidence
} from './tool-authority.js';
export { meetingApplicationLaneGuards } from './application-lane.js';
export { createMeetingTaskPort } from './task-port.js';
export * from './research-tool-scope.js';
