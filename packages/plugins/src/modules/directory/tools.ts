import type { Pool } from 'pg';
import { postgresEngine } from '@keeco/storage';
import { authorizeContexts } from '@keeco/plugin-permissions/context';
import type { CapabilityPermissionPort } from '@keeco/plugin-permissions';
import type { BuiltinToolContribution } from '../types.js';
import { directoryCapabilityDefinitions, directorySearchSchema } from './capabilities.js';
import type { DirectoryService } from './service.js';

export interface DirectoryToolsOptions {
  readonly pool: Pool;
  readonly permissions: CapabilityPermissionPort;
  readonly directory: DirectoryService;
}

/**
 * The two delegated directory tools. Results are limited to the tenants the
 * permission layer cleared; private/personal scopes are excluded for people,
 * and a shared session restricts results to resources every recipient reaches.
 */
export function directoryTools(options: DirectoryToolsOptions): BuiltinToolContribution[] {
  const { pool, permissions, directory } = options;
  return directoryCapabilityDefinitions.map((definition) => ({
    id: definition.id,
    display: { provider: definition.domain, operation: definition.title },
    description: `${definition.description} 无须用户预先选择库或提供成员 ID；缺少授权时宿主会请求授权。结果中的覆盖范围和部分失败必须如实说明。`,
    schema: directorySearchSchema,
    sideEffect: 'none' as const,
    activity: 'search',
    parallelRead: true as const,
    executionTimeoutMs: 90_000,
    async run(raw, run, signal, dispatch) {
      signal?.throwIfAborted();
      const { contexts, shared, revalidate } = await authorizeContexts({
        engine: postgresEngine(pool, { detached: true }),
        permissions,
        run,
        capability: definition.id,
        domain: definition.domain,
        args: raw,
        ...(dispatch?.callId ? { callId: dispatch.callId } : {}),
        ...(signal ? { signal } : {})
      });
      const tenants = contexts.map((context) => context.tenantId);
      const page =
        definition.id === 'organization.people.search'
          ? await directory.searchPeople(tenants, raw)
          : await directory.searchTeams(tenants, raw);
      signal?.throwIfAborted();
      await revalidate();
      return {
        items: page.items,
        nextOffset: page.nextOffset,
        coverage: contexts.map((context) => ({ id: context.tenantId, name: context.name })),
        audienceRestricted: shared
      };
    }
  }));
}
