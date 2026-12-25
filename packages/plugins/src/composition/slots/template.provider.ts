import type { Context } from '@keeco/cordis';
export interface TemplateProvider {
  templatesPackage: string;
  templateLibraryInstallation: string;
  isTemplateLibraryOperation(operation: string): boolean;
  activeTemplateLibrary(context: Context):
    | {
        available: boolean;
        invoke(
          operation: string,
          input: Record<string, unknown>,
          execute: (operation: string, input: Record<string, unknown>) => Promise<unknown>
        ): Promise<unknown> | undefined;
      }
    | undefined;
}
