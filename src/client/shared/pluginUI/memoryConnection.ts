import { optionalContribution } from './discovery';

export interface MemoryConnectionContribution {
  serverName: string;
}

const connection = optionalContribution<MemoryConnectionContribution>(
  'workspace.memoryConnection',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.memoryConnection.ts',
    { eager: true, import: 'default' }
  )
);

export const memoryConnectionServerName = connection?.serverName ?? 'linkeemem';
