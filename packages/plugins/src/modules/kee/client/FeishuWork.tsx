import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { FeishuWorkView } from '@keeco/contracts';
import { StatusNotice } from '@keeco/components/basic';
import { apiGet } from '@keeco/shared/api/client';
import { workPath, workCommand, workError } from './feishuWorkApi';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { KeeLoadFailure } from './KeeCard';
import { FeishuWorkSettingsPanel } from './FeishuWorkSettings';
import { FeishuWorkResults } from './FeishuWorkResults';
import type { KeeBinding, KeeView } from './workspace';
import './FeishuWork.css';

type Props = {
  scope: (string | undefined)[];
  resident: KeeBinding | undefined;
  view: KeeView;
  defaultModel?: string | null;
};

export type FollowAction =
  'track' | 'later' | 'waiting' | 'dismiss' | 'done' | 'recheck' | 'ignore';
export type WorkCommand =
  | { action: 'enable'; previewId: string }
  | { action: 'pause' | 'resume' | 'remove' | 'check' }
  | { action: 'separate'; id: string; revision: number; refIndex: number }
  | {
      action: FollowAction;
      id: string;
      revision: number;
      until?: string;
    };

export type WorkProps = {
  data: FeishuWorkView;
  paused: boolean;
  issue: ReactNode;
  pending: boolean;
  send: (command: WorkCommand, options?: { onSuccess: () => void }) => void;
};

function observe(listener: () => void) {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  document.addEventListener('visibilitychange', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
    document.removeEventListener('visibilitychange', listener);
  };
}

function visibility() {
  return document.hidden ? 'hidden' : navigator.onLine ? 'active' : 'offline';
}

export function useFeishuWork({ scope, resident, view, defaultModel }: Props) {
  const state = useSyncExternalStore(observe, visibility);
  const client = useQueryClient();
  const page = resident && (view === 'settings' || view === 'session' || view === 'follow-up');
  const enabled = page && state === 'active';
  const key = ['kee-feishu-work', ...scope, resident?.homeSessionId];
  const work = useQuery({
    queryKey: [...key, enabled ? view : null],
    enabled: !!enabled,
    queryFn: ({ signal }) =>
      apiGet<FeishuWorkView>(workPath, { signal, inheritTenantScope: false }),
    gcTime: 0,
    retry: false,
    refetchInterval: (q) => (q.state.data?.running ? 3_000 : 30_000)
  });
  const change = useMutation({
    mutationKey: [...key, view],
    networkMode: 'always',
    gcTime: 0,
    mutationFn: async (command: WorkCommand) => {
      if (!work.data) throw Error('work_unavailable');
      const respond = 'id' in command;
      await workCommand<FeishuWorkView>(
        respond ? '/respond' : '',
        respond ? command : { ...command, revision: work.data.revision }
      );
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: key }),
        client.invalidateQueries({ queryKey: ['kee-items', ...scope] })
      ])
  });
  if (!resident || !page || state === 'hidden') return {};
  if (state === 'offline')
    return {
      panel: (
        <StatusNotice tone="warning">{copy('设备离线，联网后重新核对飞书工作。')}</StatusNotice>
      )
    };
  if (work.isError)
    return {
      panel: <KeeLoadFailure title={copy('无法核对飞书工作，请检查连接。')} retry={work.refetch} />
    };
  // A restored tab must re-authorize before displaying any previous findings.
  if (!work.data || !work.isFetchedAfterMount)
    return { panel: view === 'settings' ? <p role="status">{copy('正在检查飞书工作')}</p> : null };
  const data = work.data;
  if (view === 'session' && !data.settings) return {};
  const paused = resident.status === 'paused';
  const issue = change.isError && (
    <StatusNotice role="alert" tone="error">
      {workError(change.error, copy('未能确认操作结果，请检查飞书授权和当前状态后重试。'))}
    </StatusNotice>
  );
  const props = { data, paused, issue, pending: change.isPending, send: change.mutate };
  return {
    enabled: data.settings ? data.enabled : undefined,
    managedItemIds: new Set(data.managedItemIds),
    panel: (
      <div className="kee-feishu" key={JSON.stringify([...key, view])}>
        {view === 'settings' ? (
          <FeishuWorkSettingsPanel
            {...props}
            scope={JSON.stringify(scope)}
            defaultModel={defaultModel}
          />
        ) : data.settings ? (
          <FeishuWorkResults
            {...props}
            compact={view === 'session'}
            response={change.isSuccess ? change.variables : undefined}
          />
        ) : (
          <Link to="/kee?view=settings&pane=feishu">{copy('设置飞书工作')}</Link>
        )}
      </div>
    )
  };
}
