export {
  createManagedMemoryEngine,
  createMemoryServerHost
} from '@keeco/plugins/memory/host/server';

import { hostedMemoryDeclaration, linkeeMemConnection } from '../public.js';
export const managedMemory = {
  directory: linkeeMemConnection.serverName,
  componentId: 'mcp:' + linkeeMemConnection.serverName,
  serverName: linkeeMemConnection.serverName,
  registration: {
    mcpServers: { LinkeeMem: { type: 'streamable-http', url: hostedMemoryDeclaration } },
    integration: linkeeMemConnection.serverName,
    idempotencyKey: 'hosted-linkeemem-v1'
  }
} as const;
