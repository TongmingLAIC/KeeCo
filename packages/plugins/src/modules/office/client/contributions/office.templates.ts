import type { TemplateOffice } from '@keeco/shared/pluginUI/templateOffice';
import { invokeOffice } from '../api/office';
import { officeThemeLayoutNames } from '../officeThemeLayoutNames';
import { templatePrintPages } from '../templatePrintPages';
import { useOfficePreview } from '../OfficePreview';
import { TemplateDraftDialog } from '../TemplateDraftDialog';
import { templateSessionState } from '../materialDraft';
const value = {
  invokeTemplateOperation: invokeOffice,
  officeThemeLayoutNames,
  templatePrintPages,
  useOfficePreview,
  TemplateDraftDialog,
  templateSessionState
};
export default { value: value satisfies TemplateOffice };
