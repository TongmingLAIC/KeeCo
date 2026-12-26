import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { MemoryConnectionContribution } from '@keeco/shared/pluginUI/memoryConnection';
import { linkeeMemConnection } from '../../public';

export default {
  value: { serverName: linkeeMemConnection.serverName } satisfies MemoryConnectionContribution
} satisfies Contribution<MemoryConnectionContribution>;
