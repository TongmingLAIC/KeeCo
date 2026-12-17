import { useEffect } from 'react';
import { apiQuery } from '@keeco/shared/api';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { pollWhileVisible } from '@keeco/shared/hooks/pollWhileVisible';

export function useFileCatalogSync(version: string | undefined, refresh: () => void) {
  useEffect(() => {
    if (!version) return;
    const check = async (signal: AbortSignal) => {
      try {
        const current = await apiQuery<{ version: string }>('/api/v1/files/version', { signal });
        if (!signal.aborted && current.version !== version) refresh();
      } catch (error) {
        if (
          !signal.aborted &&
          error &&
          typeof error === 'object' &&
          'status' in error &&
          (error.status === 401 || error.status === 403)
        )
          refresh();
      }
    };
    // The on-device catalog has no external directory to poll. Recheck on resume.
    return pollWhileVisible(check, hostCapability('mobileRuntime') ? undefined : 2_000);
  }, [version, refresh]);
}
