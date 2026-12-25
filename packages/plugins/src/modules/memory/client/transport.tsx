import { useMemo } from 'react';
import { useSurfaceSignal } from '@keeco/shared/pluginUI/index';
import { scopedMemoryApi as scoped } from './api/scopedMemory';
import { projectMemory } from '@keeco/shared/pluginUI/projectMemory';
/** Network authority stays in the shared authenticated client and server owners. */
export function useMemoryTransport() {
  const signal = useSurfaceSignal();
  const project = projectMemory;
  return useMemo(
    () => ({
      scopedMemoryApi: {
        scopes: () => scoped.scopes({ signal }),
        read: (scope: Parameters<typeof scoped.read>[0]) => scoped.read(scope, { signal }),
        save: (input: Parameters<typeof scoped.save>[0]) => scoped.save(input, { signal }),
        history: (scope: Parameters<typeof scoped.history>[0]) => scoped.history(scope, { signal }),
        historyIndex: (
          scope: Parameters<typeof scoped.historyIndex>[0],
          page?: Parameters<typeof scoped.historyIndex>[1],
          requestSignal?: AbortSignal
        ) =>
          scoped.historyIndex(scope, page, {
            signal:
              requestSignal && signal
                ? AbortSignal.any([signal, requestSignal])
                : (requestSignal ?? signal)
          }),
        historyVersion: (
          scope: Parameters<typeof scoped.historyVersion>[0],
          revision: number,
          requestSignal?: AbortSignal
        ) =>
          scoped.historyVersion(scope, revision, {
            signal:
              requestSignal && signal
                ? AbortSignal.any([signal, requestSignal])
                : (requestSignal ?? signal)
          }),
        organize: (scope: Parameters<typeof scoped.organize>[0], requestSignal?: AbortSignal) =>
          scoped.organize(scope, {
            signal:
              requestSignal && signal
                ? AbortSignal.any([signal, requestSignal])
                : (requestSignal ?? signal)
          })
      },
      projectMemoryApi: project && {
        read: (id: string) => project.read(id, { signal }),
        save: (id: string, input: import('@keeco/contracts').SaveProjectMemory) =>
          project.save(id, input, { signal })
      }
    }),
    [signal]
  );
}
