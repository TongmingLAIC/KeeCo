import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SessionOptimizationView, SessionOptimizationCatalog } from '@keeco/contracts';
import { apiGet, apiCommand } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useSessionEventRefresh } from './useSessionEventRefresh';
import { useAuthoringActivity, type AuthoringSession } from './activity';

export function useSessionOptimizations(input: AuthoringSession) {
  const activity = useAuthoringActivity(input, 'optimize');
  const enabled = Boolean(activity);
  const [busyId, setBusy] = useState<string>(),
    [error, setError] = useState<string>();
  const base = `/api/v1/sessions/${encodeURIComponent(input.sessionId ?? '')}/optimizations`;
  const scope = `${input.identity}:${input.sessionId}`,
    scopeRef = useRef(scope);
  scopeRef.current = scope;
  const jobs = useQuery({
    queryKey: ['session-optimizations', input.identity, input.sessionId],
    queryFn: ({ signal }) => apiGet<{ optimizations: SessionOptimizationView[] }>(base, { signal }),
    enabled,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: (q) =>
      q.state.error
        ? false
        : q.state.data?.optimizations.some((job) => ['running', 'adopting'].includes(job.state))
          ? 3000
          : false
  });
  const catalog = useQuery({
    queryKey: ['session-optimization-catalog', input.identity, input.sessionId],
    queryFn: ({ signal }) => apiGet<SessionOptimizationCatalog>(`${base}/catalog`, { signal }),
    enabled:
      enabled &&
      Boolean(jobs.data?.optimizations.some((j) => ['collecting', 'ready'].includes(j.state))),
    retry: false
  });
  const { refetch } = jobs;
  useEffect(() => {
    setBusy(undefined);
    setError(undefined);
  }, [scope]);
  useSessionEventRefresh(
    enabled,
    scope,
    activity,
    () => refetch({ cancelRefetch: false }),
    jobs.isFetching
  );
  const action = useCallback(
    async (job: SessionOptimizationView, operation: string, body: unknown = {}) => {
      setBusy(job.id);
      setError(undefined);
      try {
        await apiCommand(`${base}/${encodeURIComponent(job.id)}/${operation}`, body);
        if (scopeRef.current === scope) await refetch();
      } catch (cause) {
        if (scopeRef.current === scope) {
          const raw = cause instanceof Error ? cause.message.trim() : '';
          setError(raw && /[\u4e00-\u9fff]/u.test(raw) ? raw : interfaceCopy('优化操作未完成'));
        }
        throw cause;
      } finally {
        if (scopeRef.current === scope) setBusy(undefined);
      }
    },
    [base, refetch, scope]
  );
  const decide = useCallback(
    async (job: SessionOptimizationView, decision: 'adopt' | 'keep', text?: string) => {
      if (!job.review) return;
      await action(job, 'decision', {
        reviewId: job.review.id,
        digest: job.review.digest,
        decision,
        ...(text ? { text } : {})
      });
    },
    [action]
  );
  const onHumanInput = useCallback(
    async (text: string) => {
      if (!enabled) return false;
      const value = text.trim().replace(/[。！!]+$/, '');
      const adopt = ['确认采用优化', '采用优化结果'].includes(value),
        keep = ['保留原版本', '不采用优化'].includes(value);
      if ((!adopt && !keep) || input.hasOtherInteraction) return false;
      const pending =
        jobs.data?.optimizations.filter((j) => ['reviewing', 'adopting'].includes(j.state)) ?? [];
      if (!pending.length) return false;
      if (pending.length !== 1) throw new Error('有多个优化结果，请使用对应卡片确认。');
      await decide(pending[0]!, adopt ? 'adopt' : 'keep', text);
      return true;
    },
    [enabled, jobs.data, input.hasOtherInteraction, decide]
  );
  return {
    loaded: enabled && jobs.isSuccess && jobs.isFetchedAfterMount,
    jobs: enabled ? (jobs.data?.optimizations ?? []) : [],
    catalog: enabled ? catalog.data : undefined,
    busyId,
    error,
    onHumanInput,
    action: (job: SessionOptimizationView, operation: string, body?: unknown) => {
      void action(job, operation, body).catch(() => {});
    },
    decide: (job: SessionOptimizationView, decision: 'adopt' | 'keep') => {
      void decide(job, decision).catch(() => {});
    },
    async createSuite(body: unknown) {
      const result = await apiCommand<{ id: string; name: string }>(`${base}/suites`, body);
      await catalog.refetch();
      return result;
    }
  };
}
