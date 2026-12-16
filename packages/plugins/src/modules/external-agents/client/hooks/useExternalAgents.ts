import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, ApiError } from '@keeco/shared/api';
import type { ExternalAgentCatalog } from '@keeco/contracts';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';

export function useExternalAgents(
  enabled = true,
  view: 'execution' | 'installation' = 'execution',
  refreshOnFocus = true
) {
  const supported = useHostFeature('externalAgents');
  const [data, setData] = useState<ExternalAgentCatalog>();
  const [settled, setSettled] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    if (!enabled || !supported) {
      setData(undefined);
      setSettled(true);
      setLoading(false);
      setError(undefined);
      return;
    }
    setLoading(true);
    setSettled(false);
    setError(undefined);
    try {
      const result = await apiGet<ExternalAgentCatalog>('/api/v1/external-agents', {
        ...(view === 'installation' ? { query: { view: 'installation' } } : {})
      });
      if (request === generation.current) setData(result);
    } catch (error) {
      if (request !== generation.current) return;
      setData(undefined);
      if (!(error instanceof ApiError && [404, 501].includes(error.status)))
        setError('本地智能体扫描失败，请重新扫描。');
    } finally {
      if (request === generation.current) {
        setLoading(false);
        setSettled(true);
      }
    }
  }, [enabled, supported, view]);
  useEffect(() => {
    void refresh();
    if (!enabled || !supported) return;
    const update = () => {
      void refresh();
    };
    if (refreshOnFocus) window.addEventListener('focus', update);
    window.addEventListener('keeco:authorizations-changed', update);
    window.addEventListener('keeco:external-agents-changed', update);
    return () => {
      generation.current++;
      window.removeEventListener('focus', update);
      window.removeEventListener('keeco:authorizations-changed', update);
      window.removeEventListener('keeco:external-agents-changed', update);
    };
  }, [enabled, supported, refresh, refreshOnFocus]);
  const active = enabled && supported;
  return {
    data: active ? data : undefined,
    loading: active && loading,
    settled: active ? settled : true,
    error: active ? error : undefined,
    refresh
  };
}
