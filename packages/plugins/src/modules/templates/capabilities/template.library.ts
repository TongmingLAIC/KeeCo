import type { Context } from '@keeco/cordis';
import type {} from '../entry.js';
import { templatesProjection } from '../public.js';

export {
  isTemplateLibraryOperation,
  templateLibraryInstallation,
  templatesPackage
} from '../public.js';

export function activeTemplateLibrary(context: Context) {
  const library = context.get(templatesProjection.uiService);
  return library?.available ? library : undefined;
}
