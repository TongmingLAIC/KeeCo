/** Office module: tool registration, Cordis lifecycle, service, format engines and compute workers live here. The kernel retains its independent build boundary. */
export {
  OFFICE_DEPLOYMENT_INSTALLATION,
  OFFICE_PLUGIN_KEY,
  createOfficePluginExecutor,
  createOfficePluginExecutorForHost,
  firstPartyOfficeAuthorizer,
  isOfficeOperation,
  officeAttachmentMediaTypeOfName,
  officeAttachmentsFromDocumentHost,
  officePluginGrantVerifier,
  type FirstPartyOfficeAuthorizerOptions,
  type OfficeExecutorBinding,
  type OfficeExecutorOptions,
  type OfficeExecutorRuntime,
  type OfficeInvocationPort
} from './executor.js';
export {
  OfficeHost,
  createDocumentOfficePlugin,
  createOfficePlugin,
  officeProjection,
  officeManagement,
  type OfficePluginOptions
} from './plugin.js';
export {
  OFFICE_TEMPLATE_ACTOR,
  OfficeTemplateCatalog,
  MemoryTemplateBlobs,
  memoryOfficeTemplateCatalog,
  localOfficeTemplateCatalog,
  artifactTemplateBlobs,
  localTemplateBlobs,
  pgOfficeTemplateCatalog,
  membershipVisibleTenants,
  type TemplateBlobPort
} from './template-catalog.js';
export {
  OFFICE_SKILL_ACTOR,
  OFFICE_SKILL_PLUGIN_KEYS,
  officeSkillDefinitions,
  provideOfficeSkills,
  type OfficeSkillDefinition,
  type OfficeSkillsCatalog
} from './skills.js';
export {
  docxStructureFailures,
  officeSkillEvaluationTasks,
  pptStructureFailures,
  templatePartFailures,
  xlsxStructureFailures,
  type DocxCheckInput,
  type OfficeEvaluationTask,
  type PptCheckInput,
  type XlsxCheckInput
} from './evaluation.js';

export * from '@keeco/office';
export { officeBuiltinTools, officeToolDefinitions, type OfficeNativeAuthorizer } from './tools.js';
export { officeOperationActivities, officeSessionActivity } from './session-activity.js';
export {
  OFFICE_USE_WRITING_GUIDANCE,
  createOfficeUseWrites,
  officeUseWritesTable,
  openOfficeUseWrites,
  readOfficeCollaborationVersions,
  officeCollaborationRevisionsTable
} from './writing.js';
export * from './session-tool.js';
export * from './session-tool-local.js';
export {
  createSessionDocumentVerifier,
  documentReviewScope,
  verifySessionDocumentReferences
} from './document-reference.js';
export { OFFICE_USE_CAPABILITY } from '@keeco/office/task-policy';
