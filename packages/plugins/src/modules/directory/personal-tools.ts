import { z } from 'zod';
import { isEntityId } from '@keeco/ids';
import type { RunRecord } from '@keeco/agent-runtime';
import type { NativeToolDispatchReference } from '@keeco/contracts';
import type { ApplicationInvocation } from '../application-invocation.js';
import { personalContactCapabilityDefinitions } from './capabilities.js';
import type { BuiltinToolContribution } from '../types.js';
import {
  PersonalContacts,
  personalContactFields,
  personalContactListSchema,
  personalContactRemoveSchema,
  personalContactUpdateSchema
} from './personal.js';

export function personalContactTools(
  resolve: () => PersonalContacts | undefined,
  authorize: (
    run: RunRecord,
    capability: string,
    input: Record<string, unknown>,
    native?: NativeToolDispatchReference
  ) => Promise<{ ownerId: string; invocation: Extract<ApplicationInvocation, { kind: 'agent' }> }>
): BuiltinToolContribution[] {
  const entries = [
    {
      ...personalContactCapabilityDefinitions[0],
      schema: personalContactListSchema,
      sideEffect: 'none' as const,
      parallelRead: true as const
    },
    {
      ...personalContactCapabilityDefinitions[1],
      schema: personalContactFields,
      sideEffect: 'idempotent' as const
    },
    {
      ...personalContactCapabilityDefinitions[2],
      schema: personalContactUpdateSchema.extend({ id: z.string().refine(isEntityId) }),
      sideEffect: 'idempotent' as const
    },
    {
      ...personalContactCapabilityDefinitions[3],
      schema: personalContactRemoveSchema.extend({ id: z.string().refine(isEntityId) }),
      sideEffect: 'idempotent' as const
    }
  ];
  return entries.map((entry) => ({
    ...entry,
    display: { provider: '通讯录', operation: entry.title },
    async run(raw, run, signal, dispatch) {
      const input = entry.schema.parse(raw);
      const native = dispatch?.native;
      if (!native || native.runId !== run.id || native.callId !== `tool:${dispatch?.callId}`)
        throw new Error('application_native_dispatch_required');
      signal?.throwIfAborted();
      const access = await authorize(run, entry.id, input, native);
      const service = resolve()?.forInvocation(access.invocation);
      if (!service) throw new Error('directory_host_unavailable');
      if (entry.id === 'directory.read') {
        const page = await service.list(
          access.ownerId,
          input as z.infer<typeof personalContactListSchema>
        );
        signal?.throwIfAborted();
        await authorize(run, entry.id, input, native);
        return page;
      }
      if (entry.id === 'directory.create')
        return {
          contact: await service.create(access.ownerId, {
            ...(input as z.infer<typeof personalContactFields>),
            commandKey: `${run.id}:${dispatch!.callId}`
          }),
          destination: '个人通讯录'
        };
      if (entry.id === 'directory.update') {
        const { id, ...body } = input as z.infer<typeof personalContactUpdateSchema> & {
          id: string;
        };
        return {
          contact: await service.update(access.ownerId, id, body),
          destination: '个人通讯录'
        };
      }
      const { id, ...body } = input as z.infer<typeof personalContactRemoveSchema> & { id: string };
      return service.remove(access.ownerId, id, body);
    }
  }));
}
