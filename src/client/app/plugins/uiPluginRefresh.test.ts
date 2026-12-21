import { QueryClient } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { listenForUIPluginChanges, refreshUIPlugins } from './uiPluginRefresh';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';

it('refreshes device actions, the plugin runtime and execution catalogs in every window', async () => {
  const editing = new QueryClient();
  const other = new QueryClient();
  const local = vi.spyOn(editing, 'invalidateQueries');
  const remote = vi.spyOn(other, 'invalidateQueries');
  const stopEditing = listenForUIPluginChanges(editing);
  const stopOther = listenForUIPluginChanges(other);
  try {
    await refreshUIPlugins(editing);
    await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(5));
    for (const invalidation of [local, remote]) {
      expect(invalidation).toHaveBeenCalledWith({ queryKey: ['mobile-device'] });
      expect(invalidation).toHaveBeenCalledWith({ queryKey: ['ui-plugin-state'] });
      expect(invalidation).toHaveBeenCalledWith({ queryKey: ['plugin-installations'] });
      expect(invalidation).toHaveBeenCalledWith({ queryKey: queryKeys.selfMaas.modelServices });
      expect(invalidation).toHaveBeenCalledWith({
        queryKey: queryKeys.sessionPluginCatalog.current
      });
    }
  } finally {
    stopEditing?.();
    stopOther?.();
  }
});
