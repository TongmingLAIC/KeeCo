import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SessionCreationView, SessionCreatorCommand } from '@keeco/contracts';
import { apiGet, apiCommand } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useSessionEventRefresh } from './useSessionEventRefresh';

import { useAuthoringActivity, type AuthoringSession } from './activity';

function sessionActionFailure(cause: unknown, fallback: string) {
  const raw = cause instanceof Error ? cause.message.trim() : '';
  return raw && /[\u4e00-\u9fff]/u.test(raw) ? raw : interfaceCopy(fallback);
}

export function useSessionCreators(input: AuthoringSession) {
  const activity = useAuthoringActivity(input, 'creator');
  const enabled = Boolean(activity);
  const [busyId, setBusyId] = useState<string>();
  const [error, setError] = useState<string>();
  const [cancelBusyId, setCancelBusyId] = useState<string>();
  const cancelling = useRef(new Set<string>());
  const scope = `${input.identity}:${input.sessionId}`;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const inFlight = useRef(false);
  const base = `/api/v1/sessions/${encodeURIComponent(input.sessionId ?? '')}/creations`;
  const commands = useQuery({
    queryKey: ['session-creator-commands', input.identity],
    queryFn: ({ signal }) =>
      apiGet<{ commands: SessionCreatorCommand[] }>('/api/v1/session-commands', { signal }),
    enabled: false,
    retry: false
  });
  const { refetch: readCommands } = commands;
  const requestCommands = useCallback(() => {
    if (input.identity && input.enabled) void readCommands({ cancelRefetch: false });
  }, [input.identity, input.enabled, readCommands]);
  const jobs = useQuery({
    queryKey: ['session-creations', input.identity, input.sessionId],
    queryFn: ({ signal }) => apiGet<{ creations: SessionCreationView[] }>(base, { signal }),
    enabled,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: (query) =>
      query.state.error
        ? false
        : query.state.data?.creations.some((job) =>
              ['drafting', 'testing', 'publishing', 'cancelling'].includes(job.state)
            )
          ? 5000
          : false
  });
  const { refetch } = jobs;
  useEffect(() => {
    setError(undefined);
    setBusyId(undefined);
    setCancelBusyId(undefined);
  }, [scope]);
  useSessionEventRefresh(
    enabled,
    scope,
    activity,
    () => refetch({ cancelRefetch: false }),
    jobs.isFetching
  );
  const decide = useCallback(
    async (
      creation: SessionCreationView,
      decision: 'publish' | 'keep_draft' | 'continue_refining',
      text?: string
    ) => {
      if (!creation.confirmation || inFlight.current) throw new Error('请等待当前决定处理完成。');
      inFlight.current = true;
      setBusyId(creation.id);
      setError(undefined);
      try {
        await apiCommand(
          `${base}/${encodeURIComponent(creation.id)}/${text ? 'human-decision' : 'decision'}`,
          {
            confirmationId: creation.confirmation.id,
            digest: creation.confirmation.digest,
            ...(text ? { text } : { decision })
          }
        );
        if (currentScope.current === scope) await refetch();
      } catch (cause) {
        if (currentScope.current === scope) {
          setError(sessionActionFailure(cause, '操作未完成，请重试。'));
          await refetch();
        }
        throw cause;
      } finally {
        inFlight.current = false;
        if (currentScope.current === scope) setBusyId(undefined);
      }
    },
    [base, scope, refetch]
  );
  // Cancellation must remain available while a publication request is in flight.
  const cancel = useCallback(
    async (creation: SessionCreationView, text?: string) => {
      if (cancelling.current.has(creation.id)) return;
      cancelling.current.add(creation.id);
      setCancelBusyId(creation.id);
      setError(undefined);
      try {
        await apiCommand(
          `${base}/${encodeURIComponent(creation.id)}/cancel`,
          text === undefined ? {} : { text }
        );
        if (currentScope.current === scope) await refetch();
      } catch (cause) {
        if (currentScope.current === scope)
          setError(sessionActionFailure(cause, '取消未完成，请重试。'));
        throw cause;
      } finally {
        cancelling.current.delete(creation.id);
        if (currentScope.current === scope) setCancelBusyId(undefined);
      }
    },
    [base, scope, refetch]
  );
  const resume = useCallback(
    async (creation: SessionCreationView, text?: string) => {
      if (inFlight.current) throw new Error('请等待当前操作处理完成。');
      inFlight.current = true;
      setBusyId(creation.id);
      setError(undefined);
      try {
        await apiCommand(`${base}/${encodeURIComponent(creation.id)}/resume`, {
          expectedVersion: creation.version,
          ...(text === undefined ? {} : { text })
        });
        if (currentScope.current === scope) await refetch();
      } catch (cause) {
        if (currentScope.current === scope) {
          setError(sessionActionFailure(cause, '继续创建未完成，请重试。'));
          await refetch();
        }
        throw cause;
      } finally {
        inFlight.current = false;
        if (currentScope.current === scope) setBusyId(undefined);
      }
    },
    [base, scope, refetch]
  );
  const onHumanInput = useCallback(
    async (text: string) => {
      if (!enabled) return false;
      const normalized = text.trim().replace(/[。！!]+$/, '');
      if (['继续创建', '恢复创建'].includes(normalized) && !input.hasOtherInteraction) {
        const pending = jobs.data?.creations.filter((job) => job.resumable) ?? [];
        if (!pending.length) return false;
        if (pending.length !== 1) throw new Error('有多个已停止的创建任务，请选择对应卡片。');
        await resume(pending[0]!, text);
        return true;
      }
      if (['取消', '取消创建', '停止创建'].includes(normalized) && !input.hasOtherInteraction) {
        const active =
          jobs.data?.creations.filter((job) => !['published', 'cancelled'].includes(job.state)) ??
          [];
        if (!active.length) return false;
        if (active.length !== 1) throw new Error('有多个创建任务，请选择对应卡片停止。');
        await cancel(active[0]!, text);
        return true;
      }
      const publish = ['确认发布', '发布吧', '确认', '确认发布到个人库'].includes(normalized);
      const keep = ['先不发布', '仅保存草稿', '只保存草稿'].includes(normalized);
      const refine = ['继续优化', '继续修改'].includes(normalized);
      if ((!publish && !keep && !refine) || input.hasOtherInteraction) return false;
      const pending =
        jobs.data?.creations.filter((job) =>
          ['awaiting_confirmation', 'partial', 'publishing'].includes(job.state)
        ) ?? [];
      if (!pending.length) return false;
      if (pending.length !== 1) throw new Error('有多个待确认的创建结果，请选择对应卡片。');
      await decide(
        pending[0]!,
        publish ? 'publish' : refine ? 'continue_refining' : 'keep_draft',
        text
      );
      return true;
    },
    [enabled, jobs.data, input.hasOtherInteraction, decide, cancel, resume]
  );
  const prepare = useCallback(
    async (creation: SessionCreationView, artifactKeys?: string[]) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setBusyId(creation.id);
      setError(undefined);
      try {
        await apiCommand(`${base}/${encodeURIComponent(creation.id)}/prepare`, {
          expectedVersion: creation.version,
          ...(artifactKeys ? { artifactKeys } : {})
        });
        if (currentScope.current === scope) await refetch();
      } catch (cause) {
        if (currentScope.current === scope) {
          setError(sessionActionFailure(cause, '准备发布未完成，请重试。'));
          await refetch();
        }
      } finally {
        inFlight.current = false;
        if (currentScope.current === scope) setBusyId(undefined);
      }
    },
    [base, scope, refetch]
  );
  return {
    loaded: enabled && jobs.isSuccess && jobs.isFetchedAfterMount,
    requestCommands,
    commands: input.enabled ? (commands.data?.commands ?? []) : [],
    creations: enabled ? (jobs.data?.creations ?? []) : [],
    busyId,
    cancelBusyId,
    error,
    onHumanInput,
    onResume: (creation: SessionCreationView) => {
      void resume(creation).catch(() => {});
    },
    onCancel: (creation: SessionCreationView) => {
      void cancel(creation).catch(() => {});
    },
    onExecution: (creation: SessionCreationView, sandbox: boolean) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setBusyId(creation.id);
      setError(undefined);
      void apiCommand(`${base}/${encodeURIComponent(creation.id)}/execution`, {
        expectedVersion: creation.version,
        sandbox
      })
        .catch((cause) => {
          if (currentScope.current === scope)
            setError(sessionActionFailure(cause, '运行方式未保存，请重试。'));
        })
        .finally(async () => {
          inFlight.current = false;
          if (currentScope.current === scope) {
            setBusyId(undefined);
            await refetch();
          }
        });
    },
    onPrepare: (creation: SessionCreationView, artifactKeys?: string[]) => {
      void prepare(creation, artifactKeys);
    },
    onDecision: (
      creation: SessionCreationView,
      decision: 'publish' | 'keep_draft' | 'continue_refining'
    ) => {
      void decide(creation, decision).catch(() => {});
    }
  };
}
