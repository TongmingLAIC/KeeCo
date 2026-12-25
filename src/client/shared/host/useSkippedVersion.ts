import { useCallback, useState } from 'react';

export function useSkippedVersion(platform: 'desktop' | 'mobile' | 'web', version: string | null) {
  const key = 'keeco.update.skipped.' + platform;
  const [skipped, setSkipped] = useState(() => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  });
  const change = useCallback(
    (skip: boolean) => {
      const next = skip ? version : null;
      setSkipped(next);
      try {
        if (next) localStorage.setItem(key, next);
        else localStorage.removeItem(key);
      } catch {
        // Private windows can still dismiss a release for this session.
      }
    },
    [key, version]
  );
  return [!!version && skipped === version, change] as const;
}
