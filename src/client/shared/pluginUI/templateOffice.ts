import type { ComponentType } from 'react';
import type { OfficeDocument } from '../api/types/office';
import type { FileEntry } from '../api/types/files';
import type { AuthUser } from '../auth';
import type { SessionDocumentFile } from './sessionDocuments';
import { optionalContribution } from './discovery';

export type TemplateOperation =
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

export interface DraftTemplate {
  templateId: string;
  revisionId: string;
  name: string;
  format: 'docx' | 'pptx' | 'xlsx';
  variant?: string;
}
export interface TemplateOffice {
  invokeTemplateOperation(
    operation: TemplateOperation,
    input: Record<string, unknown>,
    requestKey?: string,
    signal?: AbortSignal,
    projectId?: string
  ): Promise<OfficeDocument>;
  officeThemeLayoutNames: Readonly<Record<string, string>>;
  templatePrintPages(builtinKey?: string, digest?: string): string[];
  useOfficePreview(): { openOfficePreview(file: SessionDocumentFile): boolean | Promise<boolean> };
  TemplateDraftDialog: ComponentType<{
    template: DraftTemplate;
    initialFiles: FileEntry[];
    initialOwner?: string;
    onClose(): void;
  }>;
  templateSessionState(
    template: DraftTemplate,
    user: AuthUser,
    prompt?: string
  ): { pluginDraft: { pluginId: string; value: unknown } };
}
export const templateOffice = optionalContribution<TemplateOffice>(
  'office.templates',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/office.templates.ts',
    { eager: true, import: 'default' }
  )
);
