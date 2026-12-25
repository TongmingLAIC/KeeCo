/**
 * The schema of the SQLite hosts (desktop and mobile), as `migrations/` is the
 * Web host's. A store package declares its tables and is written against
 * StorageEngine; the host applies the matching schema here before it builds
 * the store on `sqliteEngine`. An applied step is checksummed by domain and
 * version: never edit one, append the next version.
 */
export { applyAkoSchema } from './ako.js';
export { initializeCodingRoots, localProjectDefaultFoldersTable } from './coding-roots.js';
export { applyCoreMemorySchema } from './core-memory.js';
export { applyCreatorSchema } from './creator.js';
export { applyCredentialsSchema } from './credentials.js';
export {
  applyDataDeliverySchema,
  applyDataSchema,
  dataGenerationColumnsMigration,
  dataGenerationPartsMigration
} from './data.js';
export { applyDataModelBudgetSchema } from './data-model-budget.js';
export { applyDeviceDataSchema } from './device-scopes.js';
export { applyDocumentCollaborationSchema } from './document-collaboration.js';
export { applyFeishuWorkSchema } from './feishu-work.js';
export { applyGenuiSchema } from './genui.js';
export { applyKernelSchema } from './kernel.js';
export { applyMeetingAgendaSchema } from './meeting-agenda.js';
export { applyMeetingSchema, meetingPartsSqliteMigration } from './meeting.js';
export { applyModelPublicationRevisionSchema } from './model-publication-revisions.js';
export { applyReplyFeedbackSchema } from './reply-feedback.js';
export { applyResidentAgentsSchema, applyResidentBackgroundFence } from './resident-agents.js';
export { applySessionMemorySchema } from './session-memory.js';
export { applyNotificationsSchema } from './notifications.js';
export { applyOfficeTemplateSchema } from './office-templates.js';
export { applyOptimizationSchema } from './optimization.js';
export {
  applyRunLedgerSchema,
  applyMonitorTimingSchema,
  monitorRunTimingsTable
} from './run-ledger.js';
export {
  DelegationStoreUnavailableError,
  applySessionDelegationSchema
} from './session-delegations.js';
export { applySkillHubContributionSchema } from './skill-hub-contributions.js';
export { applySkillHubSchema } from './skill-hub.js';
export { applySkillPublicationSchema } from './skill-publications.js';
export { applyStarmapSchema } from './starmap.js';
export { applyWebSearchSchema } from './websearch.js';
export { applyWhiteboardSchema } from './whiteboard.js';
export { migrateLegacyDecisionHistory } from './legacy-decision-history.js';
export { applyPersonalContactsSchema, applyPersonalTodosSchema } from './personal.js';
export { applyProjectMaterialsSchema } from './project-materials.js';
