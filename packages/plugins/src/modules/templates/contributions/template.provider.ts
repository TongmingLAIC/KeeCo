import type { TemplateProvider } from '../../../composition/slots/template.provider.js';
import * as library from '../capabilities/template.library.js';
const provider: TemplateProvider = {
  ...library,
  activeTemplateLibrary(ctx) {
    const target = library.activeTemplateLibrary(ctx);
    if (!target) return;
    return {
      get available() {
        return target.available;
      },
      invoke(operation, input, execute) {
        if (!library.isTemplateLibraryOperation(operation)) return;
        return target.invoke(operation, input, execute);
      }
    };
  }
};
export default { order: 0, value: provider };
