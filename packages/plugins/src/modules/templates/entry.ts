import type { Plugin } from '@keeco/cordis';
import { templatesProjection, type TemplateLibraryOperation } from './public.js';

export { templatesPackage, templatesProjection } from './public.js';

type Input = Record<string, unknown>;
const uploadFields = new Set(['name', 'format', 'kind', 'attachmentId']);

class TemplateLibrary {
  available = true;

  invoke(
    operation: TemplateLibraryOperation,
    input: Input,
    execute: (operation: TemplateLibraryOperation, input: Input) => Promise<unknown>
  ) {
    if (operation !== 'savetemplate') return execute(operation, input);
    const { name, format, kind, attachmentId } = input;
    if (
      Object.keys(input).some((field) => !uploadFields.has(field)) ||
      typeof name !== 'string' ||
      !name.trim() ||
      (format !== 'docx' && format !== 'xlsx' && format !== 'pptx') ||
      kind !== 'template' ||
      typeof attachmentId !== 'string' ||
      !attachmentId.trim()
    )
      return;
    return execute(operation, { name: name.trim(), format, kind, attachmentId });
  }
}

declare module '@keeco/cordis' {
  interface Context {
    templateLibrary: TemplateLibrary;
  }
}

export default {
  name: 'keeco-templates',
  apply(ctx) {
    const library = new TemplateLibrary();
    ctx.provide(templatesProjection.uiService, library);
    ctx.effect(() => () => {
      library.available = false;
    });
  }
} satisfies Plugin.Object;
