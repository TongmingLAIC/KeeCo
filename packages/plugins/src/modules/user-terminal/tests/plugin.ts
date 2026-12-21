import { newEntityId } from '@keeco/ids';
import type { TerminalActor, UserTerminalOptions } from '@keeco/plugins/user-terminal';

export function terminalTestPlugin(owner: TerminalActor & { deviceId: string }) {
  const stop = new Set<() => Promise<void>>();
  const operations: string[] = [];
  const binding = {
    installationId: newEntityId(),
    packageId: newEntityId(),
    packageKey: '@keeco/plugins/macos-terminal',
    packageDigest: 'sha256:' + '0'.repeat(64),
    controlVersion: 1,
    componentId: 'host',
    resourceId: newEntityId()
  };
  const controller = new AbortController();
  const plugin: UserTerminalOptions['plugin'] = {
    onStop(callback) {
      stop.add(callback);
      return () => stop.delete(callback);
    },
    async acquire(operation) {
      operations.push(operation);
      const { signal } = controller;
      signal.throwIfAborted();
      const receipt = { ...binding };
      return {
        owner,
        binding: receipt,
        signal,
        assert: async () => {
          signal.throwIfAborted();
          if (binding.controlVersion !== receipt.controlVersion) throw new Error('revoked');
        }
      };
    }
  };
  return {
    ...plugin,
    operations,
    binding,
    async disable() {
      controller.abort();
      await Promise.all([...stop].map((release) => release()));
    }
  };
}
