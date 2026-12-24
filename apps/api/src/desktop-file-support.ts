import files, { type DesktopFiles } from '@keeco/plugins/composition/bindings/desktop.files';
import searches, {
  type DesktopPathSearch
} from '@keeco/plugins/composition/bindings/desktop.path-search';

function exclusive<T>(providers: readonly T[], name: string): T | undefined {
  if (providers.length > 1) throw new Error('ambiguous_' + name);
  return providers[0];
}

export const desktopFiles = exclusive<DesktopFiles>(files, 'desktop_files');
const search = exclusive<DesktopPathSearch>(searches, 'desktop_path_search');
// Local searches require the same live installation and owner checks as file operations.
export const desktopPathSearch = desktopFiles && search;
