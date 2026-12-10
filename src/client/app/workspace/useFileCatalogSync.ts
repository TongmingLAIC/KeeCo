import { useEffect } from 'react';
import { apiQuery } from '@keeco/shared/api';

export function useFileCatalogSync(version: string | undefined, refresh: () => void) {
  useEffect(() => {
    if (!version) return;
    const controller = new AbortController();
    let pending = false;
    const check = async () => {
      if (pending || document.visibilityState === 'hidden' || controller.signal.aborted) return;
      pending = true;
      try {
        const current = await apiQuery<{ version: string }>('/api/v1/files/version', {
          signal: controller.signal
        });
        if (!controller.signal.aborted && current.version !== version) refresh();
      } catch (error) {
        if (
          !controller.signal.aborted &&
          error &&
          typeof error === 'object' &&
          'status' in error &&
          (error.status === 401 || error.status === 403)
        )
          refresh();
      } finally {
        pending = false;
      }
    };
    const timer = window.setInterval(() => void check(), 2_000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
    };
  }, [version, refresh]);
}
