export {
  canExpandLibraryGraph,
  libraryEntitiesSchema,
  libraryGraphSchema,
  libraryMemoryPageSize,
  libraryNeighborsSchema,
  libraryReadSchema,
  projectLibraryContent,
  projectLibraryPassages
} from '@keeco/plugins/memory/library-content';
export type { LibraryContent, LibraryRead } from '@keeco/plugins/memory/library-content';
export { commands, libraryAccess } from '../host/library-access.js';
