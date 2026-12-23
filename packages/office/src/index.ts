import './node-platform.js';
export {
  OFFICE_EDIT_SUMMARY_BYTE_LIMIT,
  OFFICE_EDIT_SUMMARY_DOCUMENT_LIMIT
} from './collaboration-summary.js';
export { summarizeOfficeHumanEdits, isCollaborativeOfficeFormat } from './collaboration.js';
export {
  OfficeService,
  OFFICE_PUBLICATION_WINDOW_MS,
  withThemeVariants,
  HANDLER_ID,
  OPERATIONS,
  isMutation,
  type OfficeServiceOptions,
  type OfficeCollaborationVersion,
  type OfficeInvocationContext,
  type InstallationAuthorizer,
  type InstallationAuthorizationRequest,
  type AttachmentsPort,
  type OfficeTemplatePort,
  type OfficeTemplateSource,
  type OfficeTemplateSummary,
  type OfficeTemplateFormat,
  type OfficeTemplateKind,
  type OfficeBrandColors,
  type OfficeBrandFonts,
  type OfficeBrandKit,
  type Operation,
  draftTemplateManifest,
  builtinTemplateManifest
} from './service.js';
export {
  DOCUMENT_TASK_OPERATIONS,
  documentTaskOperations,
  type DocumentTaskOperation
} from './task-operations.js';
export {
  OfficeServiceError,
  OfficeArgumentError,
  OfficeResourceError,
  invalidRequest,
  notFound,
  conflict,
  idempotencyConflict,
  reviewScope,
  operationUnsupported,
  type OfficeErrorCode
} from './errors.js';
export {
  FORMATS,
  resolveFormat,
  engineForFormat,
  isOfficeFormat,
  pptxEngine,
  type OfficeFormat,
  type FormatDescriptor,
  type FormatEngine,
  type EngineResult
} from './formats.js';
export {
  requestDigest,
  parseInvocation,
  officeOperationArgumentSchema,
  isMutation as isMutationFlag,
  type OfficeArguments,
  type ParsedInvocation
} from './arguments.js';
export {
  OFFICE_TOOLS,
  OFFICE_CREATE_GUIDANCE,
  OFFICE_REPLY_GUIDANCE,
  DOCX_AUTHORING_GUIDANCE,
  PPTX_INSERT_SLIDE_GUIDANCE,
  SOURCE_EDIT_GUIDANCE
} from './tools.js';
export { ComputeHost, type ComputeHostOptions, type ComputeJob } from './worker-host.js';
export { attachmentTextFromInspection, type AttachmentTextExtraction } from './attachment-text.js';
export * from './attachment-understanding.js';
export {
  validateImage,
  isPng,
  isJpeg,
  MAX_IMAGE_SIDE,
  MAX_IMAGE_PIXELS,
  ImageValidationError
} from './images.js';
export {
  reviewScopeValid,
  hasDocxTextRange,
  selectedDocxMetadata,
  xlsxCellPosition,
  xlsxRangeBounds,
  xlsxScopeContainsCell,
  scopeAuthorizeCommand,
  scopesAuthorize,
  scopeCanListProposal,
  coveredScopes,
  type ReviewScope
} from './review-scope.js';
export {
  readGeneration,
  writeGeneration,
  newGenerationState,
  validateOutline,
  type GenerationState,
  type GenerationPage,
  type GenerationOutline
} from './generation.js';

export { hasPptxTextRange, selectedPptxMetadata, pptxTextBatchCoverage } from './pptx-selection.js';
export { officeHttpEnvelope } from './view.js';

export * from './application-permissions.js';
