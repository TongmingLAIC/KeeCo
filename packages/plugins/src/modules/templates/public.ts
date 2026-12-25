export const templatesPackage = '@keeco/plugins/templates';
export const templatesProjection = {
  key: 'keeco.templates',
  version: '1.0.0',
  uiService: 'templateLibrary'
} as const;

export const templateLibraryInstallation = 'deployment:keeco.templates.library';
const libraryOperations = [
  'listtemplates',
  'previewtemplate',
  'savetemplate',
  'confirmtemplate',
  'revoketemplate'
] as const;
export type TemplateLibraryOperation = (typeof libraryOperations)[number];

export function isTemplateLibraryOperation(value: string): value is TemplateLibraryOperation {
  return libraryOperations.some((operation) => operation === value);
}
