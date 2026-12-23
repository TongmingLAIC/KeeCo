import type { ProjectMemoryView, SaveProjectMemory } from '@keeco/contracts';
import type { RequestOptions } from '../api/client';
import { optionalContribution } from './discovery';

type Options = Pick<RequestOptions, 'signal'>;
export const projectMemory = optionalContribution<{
  read(id: string, options?: Options): Promise<ProjectMemoryView>;
  save(
    id: string,
    input: SaveProjectMemory,
    options?: Options
  ): Promise<{ revision: number; replayed: boolean }>;
}>(
  'project.memory',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/project.memory.ts',
    { eager: true, import: 'default' }
  )
);
