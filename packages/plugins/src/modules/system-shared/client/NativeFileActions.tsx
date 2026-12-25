import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { DesktopFileDelivery, DesktopFileRecord } from '@keeco/contracts';
import { Button, Disclosure, Modal } from '@keeco/components/basic';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice, type NoticeTone } from '@keeco/components/basic/StatusNotice';
import { apiQuery, apiRequest } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { NativeFileMenuItem } from '@keeco/shared/pluginUI/fileActions';
import type { FileEntry, DesktopFileControls } from '@keeco/shared/api/types/files';
import './NativeFileActions.css';

type Action = DesktopFileDelivery['action'];
type Status = DesktopFileRecord['status'];
type Feedback = { tone: NoticeTone; message: string };

function label(action: Action, platform: string) {
  switch (action) {
    case 'open':
      return copy('用本机应用打开');
    case 'reveal':
      return copy(
        platform === 'macos'
          ? '在访达中显示'
          : platform === 'windows'
            ? '在文件资源管理器中显示'
            : '在系统文件管理器中显示'
      );
    case 'export':
      return copy('另存副本…');
    case 'share':
      return copy(platform === 'linux' ? '以邮件附件分享…' : '通过系统分享…');
  }
}

function outcome(action: Action, platform: string, status: Status): Feedback {
  switch (status) {
    case 'opened':
      return action === 'share'
        ? {
            tone: 'info',
            message: copy(
              platform === 'linux' ? '已打开邮件草稿，发送结果未知' : '已打开分享菜单，发送结果未知'
            )
          }
        : { tone: 'success', message: copy('已用本机应用打开') };
    case 'revealed':
      return {
        tone: 'success',
        message: copy(action === 'open' ? '仅定位了文件，未打开' : '已定位')
      };
    case 'exported':
      return { tone: 'success', message: copy('已保存副本') };
    case 'cancelled':
      return { tone: 'neutral', message: copy('已取消') };
    case 'conflict':
      return { tone: 'warning', message: copy('同名文件已存在，请换一个文件名。') };
    case 'changed':
      return { tone: 'warning', message: copy('原文件已变化，请重新选择。') };
    case 'denied':
      return { tone: 'warning', message: copy('未获授权或插件已停用') };
    case 'failed':
      return { tone: 'error', message: copy('未完成') };
    default:
      return { tone: 'warning', message: copy('结果待核对') };
  }
}

function FileHistory({
  entry,
  owner,
  close
}: {
  entry: FileEntry;
  owner: string;
  close: () => void;
}) {
  const language = useInterfaceLanguage();
  const { id, kind } = entry;
  const query = useQuery({
    queryKey: ['native-file-history', owner, kind, id],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) =>
      apiQuery<{ items: DesktopFileRecord[] }>('/api/v1/files/native-history', {
        query: { id, kind },
        signal
      })
  });
  const time = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'medium' });
  return (
    <Modal open title={copy('本机操作记录')} onCancel={close} footer={null} overlaySize="compact">
      <div className="native-file-history">
        <strong>{entry.name}</strong>
        {query.isPending ? (
          <ContentState busy title={copy('正在读取操作记录')} />
        ) : query.isError ? (
          <StatusNotice
            tone="error"
            actions={<Button onClick={() => void query.refetch()}>{copy('重试')}</Button>}
          >
            {copy('无法读取操作记录')}
          </StatusNotice>
        ) : !query.data.items.length ? (
          <StatusNotice tone="neutral">{copy('此设备还没有这份文件的操作记录。')}</StatusNotice>
        ) : (
          query.data.items.map((record) => {
            const action = record.operation.slice(5) as Action;
            const { platform } = record;
            const system =
              platform === 'macos' ? 'macOS' : platform === 'windows' ? 'Windows' : 'Linux';
            const result = outcome(action, platform, record.status);
            return (
              <section key={record.callId}>
                <div>
                  <strong>
                    {action === 'share'
                      ? copy(platform === 'linux' ? '以邮件附件分享' : '系统分享')
                      : action === 'export'
                        ? copy('另存副本')
                        : label(action, platform)}
                  </strong>
                  <span data-tone={result.tone}>{result.message}</span>
                </div>
                <time dateTime={record.at}>
                  {system} · {time.format(new Date(record.at))}
                </time>
                <Disclosure className="native-file-record">
                  <Disclosure.Summary>
                    <span className="native-file-record-show">{copy('查看详情')}</span>
                    <span className="native-file-record-hide">{copy('收起详情')}</span>
                  </Disclosure.Summary>
                  <dl>
                    <dt>{copy('访问范围')}</dt>
                    <dd>
                      {copy(record.permission === 'files.list' ? '列出所选目录' : '只读所选文件')} ·{' '}
                      {record.permission}
                    </dd>
                    <dt>{copy('插件')}</dt>
                    <dd>
                      {record.packageKey} {record.packageVersion && '· ' + record.packageVersion}
                    </dd>
                    {record.installationId && (
                      <>
                        <dt>{copy('安装 ID')}</dt>
                        <dd>{record.installationId}</dd>
                      </>
                    )}
                    <dt>{copy('调用 ID')}</dt>
                    <dd>{record.callId}</dd>
                  </dl>
                </Disclosure>
              </section>
            );
          })
        )}
        <small>{copy('仅显示此设备最近 20 次操作。记录不包含文件内容或本机路径。')}</small>
      </div>
    </Modal>
  );
}

export function useNativeFileActions(list?: DesktopFileControls | null) {
  const { user } = useAuth();
  const owner = JSON.stringify([authSubjectId(user), user?.tenantId]);
  const client = useQueryClient();
  const enabled = Boolean(readHostBridge() && list?.nativeOpen);
  const delivery = list?.nativeDelivery;
  const platform = delivery?.platform ?? '';
  const [selected, select] = useState<{ owner: string; entry: FileEntry }>();
  const [feedback, setFeedback] = useState<Feedback>();
  const pending = useRef(false);
  async function invoke({ id, kind }: FileEntry, action: Action) {
    if (pending.current) return;
    pending.current = true;
    setFeedback({ tone: 'loading', message: copy('正在等待系统处理') });
    try {
      const response = await apiRequest<{ result: Status }>('/api/v1/files/open-native', {
        body:
          action === 'open' || action === 'reveal'
            ? { kind, id, reveal: action === 'reveal' }
            : { kind, id, action }
      });
      setFeedback(outcome(action, platform, response.result));
    } catch (error) {
      setFeedback({
        tone: 'error',
        message: error instanceof Error ? error.message : copy('操作未完成，请先核对本机操作记录。')
      });
    } finally {
      pending.current = false;
      if (delivery)
        void client.invalidateQueries({ queryKey: ['native-file-history', owner, kind, id] });
    }
  }
  function menu(entry?: FileEntry): NativeFileMenuItem[] {
    if (!entry || !enabled) return [];
    const actions: Action[] = delivery?.actions ?? ['open', 'reveal'];
    const items: NativeFileMenuItem[] = actions
      .filter((action) => entry.kind !== 'folder' || action === 'reveal')
      .map((action) => ({
        key: 'native-' + action,
        label: label(action, platform),
        disabled: feedback?.tone === 'loading',
        onClick: () => void invoke(entry, action)
      }));
    if (delivery) {
      if (items.length) items.push({ type: 'divider' });
      items.push({
        key: 'native-history',
        label: copy('本机操作记录'),
        onClick: () => select({ entry, owner })
      });
    }
    return items;
  }
  return {
    enabled,
    menu,
    feedback: enabled && feedback && (
      <StatusNotice
        as="span"
        tone={feedback.tone}
        role={feedback.tone === 'error' ? 'alert' : 'status'}
      >
        {feedback.message}
      </StatusNotice>
    ),
    dialog: enabled && selected?.owner === owner && (
      <FileHistory entry={selected.entry} owner={owner} close={() => select(undefined)} />
    )
  };
}
