import { invokeOffice } from '../api/office';

type TemplateOperation =
  | 'listtemplates'
  | 'previewtemplate'
  | 'savetemplate'
  | 'confirmtemplate'
  | 'revoketemplate'
  | 'listbrands'
  | 'savebrand'
  | 'confirmbrand'
  | 'revokebrand'
  | 'getdefaults'
  | 'setdefaults'
  | 'create';

export function invokeTemplateOperation(
  operation: TemplateOperation,
  input: Record<string, unknown>,
  requestKey?: string,
  signal?: AbortSignal,
  projectId?: string
) {
  return invokeOffice(operation, input, requestKey, signal, projectId);
}

export { officeThemeLayoutNames } from '../officeThemeLayoutNames';
export { templatePrintPages } from '../templatePrintPages';
export { useOfficePreview } from '../OfficePreview';
export { TemplateDraftDialog } from '../TemplateDraftDialog';
export { templateSessionState, type DraftTemplate } from '../materialDraft';
