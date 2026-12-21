import { useEffect, useState } from 'react';
import { ListChecks } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { FeishuPermissionReport, TodoTime } from '@keeco/contracts';
import { PluginConnectionRow } from '@keeco/components/advanced/market/PluginConnectionRow';
import { Button, Modal, Select, Switch } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { notifyTodoSync, setSyncHint, syncPath, useSyncOwner } from './useFeishuTodoSync';
import './FeishuTodoSync.css';

type Field = 'title' | 'completed' | 'due';
type Values = { title: string; completed: boolean; due: TodoTime | null };
type Preview = {
  background?: boolean;
  version: string;
  local: Values;
  feishu: Values;
  merged: Values;
  conflicts: Field[];
};
type Candidate = { todoId: string; title: string; guid: string };
type LinkPreview = { version: string; guid: string; localTitle: string; remoteTitle: string };
type SyncList = {
  candidates: Candidate[];
  links: {
    id: string;
    todoId?: string;
    connectionId: string;
    guid?: string;
    checked?: number;
    background?: boolean;
    restorable?: boolean;
    status: 'synced' | 'unavailable' | 'conflict' | 'uncertain';
  }[];
};
type Props = { installation: string; report: FeishuPermissionReport | undefined };

export function FeishuTodoSync({ installation, report }: Props) {
  const owner = useSyncOwner();
  const [open, setOpen] = useState(false);
  if (!owner) return null;
  return (
    <PluginConnectionRow
      icon={ListChecks}
      name={copy('待办双向同步')}
      description={copy('逐条选择已关联飞书任务的个人待办。默认关闭。')}
    >
      <Button variant="outlined" onClick={() => setOpen(true)}>
        {copy('管理同步')}
      </Button>
      {open && (
        <Settings
          key={JSON.stringify([owner, installation, report?.selectedId])}
          owner={owner}
          installation={installation}
          report={report}
          close={() => setOpen(false)}
        />
      )}
    </PluginConnectionRow>
  );
}

function Settings({
  owner,
  installation,
  report,
  close
}: Props & { owner: string; close: () => void }) {
  const client = useQueryClient();
  const language = useInterfaceLanguage();
  const [preview, setPreview] = useState<Preview & { item: Candidate }>();
  const [restore, setRestore] = useState<LinkPreview & { id: string }>();
  const [choice, setChoice] = useState<Partial<Record<Field, 'local' | 'feishu'>>>({});
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const url = syncPath(installation);
  const account = report?.account;
  const connectionId = report?.userBinding?.connectionId;
  const ready =
    connectionId &&
    connectionId === report?.selectedId &&
    account?.status === 'active' &&
    account.scopes.includes('task:task:read') &&
    account.scopes.some(
      (scope) => scope === 'task:task:writeonly' || scope === 'task:task:write'
    ) &&
    !account.disabledModules?.some((id) => id === 'tasks' || id === 'mcp-tasks-writing');
  const list = useQuery({
    queryKey: ['feishu-todo-sync', owner, installation],
    retry: false,
    queryFn: ({ signal }) => apiCommand<SyncList>(url, { action: 'list' }, { signal })
  });
  const data = list.data;
  useEffect(() => {
    if (data) setSyncHint(owner, installation, !!data.links.length);
  }, [owner, installation, data]);
  const labels = {
    title: copy('标题'),
    completed: copy('完成状态'),
    due: copy('截止时间')
  };
  const status = {
    synced: copy('已同步'),
    conflict: copy('冲突，已暂停'),
    unavailable: copy('需核对，已暂停'),
    uncertain: copy('上次写入结果未确认，已暂停')
  };
  const display = (values: Values, key: Field) => {
    if (key === 'title') return values.title;
    if (key === 'completed') return copy(values.completed ? '已完成' : '未完成');
    const due = values.due;
    if (!due) return copy('无截止时间');
    return due.kind === 'date' ? due.value : new Date(due.value).toLocaleString(language);
  };
  async function command(input: Record<string, unknown>, item?: Candidate) {
    if (busy) return;
    setBusy(true);
    setError(false);
    setChoice({});
    try {
      if (input.action === 'preview-link' && typeof input.id === 'string')
        setRestore({ ...(await apiCommand<LinkPreview>(url, input)), id: input.id });
      else if (item) setPreview({ ...(await apiCommand<Preview>(url, input)), item });
      else {
        const result = await apiCommand<{ enabled: boolean; changed?: boolean }>(url, input);
        setSyncHint(owner, installation, result.enabled);
        notifyTodoSync(client, !!result.changed);
        setPreview(undefined);
        setRestore(undefined);
      }
    } catch {
      setError(true);
      setPreview(undefined);
      setRestore(undefined);
      void list.refetch();
    } finally {
      setBusy(false);
    }
  }
  const review = (item: Candidate) => (
    <Button
      variant="outlined"
      disabled={!ready || busy}
      onClick={() => void command({ action: 'preview', todoId: item.todoId, connectionId }, item)}
    >
      {copy('核对差异')}
    </Button>
  );
  const candidates = data?.candidates.filter(
    (item) => !data.links.some((link) => link.todoId === item.todoId || link.guid === item.guid)
  );
  const canRestore =
    ready &&
    !list.isError &&
    data?.links.some(
      (link) => link.restorable && link.id === restore?.id && link.connectionId === connectionId
    );
  return (
    <Modal
      open
      mobileCentered
      overlaySize="picker"
      title={copy('待办双向同步')}
      onCancel={() => {
        if (!busy) close();
      }}
      footer={null}
    >
      <div className="feishu-todo-sync">
        {account && (
          <strong>
            {copy('飞书账号')} · {account.label} {connectionId && '· ' + connectionId.slice(-8)}
          </strong>
        )}
        <p>
          {copy(
            '在当前浏览器或桌面窗口可见时，定期同步标题、截止时间和完成状态。不会新增或删除任务。发生冲突时暂停该项。'
          )}
        </p>
        {!ready && (
          <StatusNotice as="p" tone="info">
            {copy('请选择已连接的个人账号，在访问权限中开启任务读取和 MCP 任务写入。')}
          </StatusNotice>
        )}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {copy('未能确认同步。请检查任务权限、关联和最新内容，再重新核对。')}
          </StatusNotice>
        )}
        {list.isError && <Button onClick={() => void list.refetch()}>{copy('重试')}</Button>}
        {list.isPending && <p role="status">{copy('正在读取待办…')}</p>}
        {restore && canRestore ? (
          <>
            <strong>{copy('恢复飞书任务链接')}</strong>
            <span>KeeCo · {restore.localTitle}</span>
            <span>
              {copy('飞书')} · {restore.remoteTitle}
            </span>
            <small>{restore.guid}</small>
            <p>{copy('仅补回个人待办中的原链接，飞书任务保持不变。恢复后需重新核对才能同步。')}</p>
            <div className="feishu-todo-actions">
              <Button disabled={busy} onClick={() => setRestore(undefined)}>
                {copy('返回')}
              </Button>
              <Button
                type="primary"
                loading={busy}
                onClick={() =>
                  void command({
                    action: 'restore-link',
                    id: restore.id,
                    connectionId,
                    version: restore.version
                  })
                }
              >
                {copy('确认恢复链接')}
              </Button>
            </div>
          </>
        ) : preview ? (
          <>
            <strong>{preview.item.title}</strong>
            <small>{preview.item.guid}</small>
            {(Object.keys(labels) as Field[]).map((key) => {
              const conflict = preview.conflicts.includes(key);
              const value = display(preview.local, key),
                remote = display(preview.feishu, key);
              return (
                <div className="feishu-todo-field" key={key}>
                  <strong>{labels[key]}</strong>
                  <span>KeeCo · {value}</span>
                  <span>
                    {copy('飞书')} · {remote}
                  </span>
                  {conflict ? (
                    <Select
                      aria-label={labels[key]}
                      placeholder={copy('请选择保留哪一边')}
                      disabled={busy}
                      value={choice[key]}
                      options={[
                        { value: 'local', label: copy('保留 KeeCo 的值') },
                        { value: 'feishu', label: copy('保留飞书的值') }
                      ]}
                      onChange={(side) => setChoice({ ...choice, [key]: side })}
                    />
                  ) : (
                    value !== remote && (
                      <small>
                        {copy('同步后为 {{value}}', { value: display(preview.merged, key) })}
                      </small>
                    )
                  )}
                </div>
              );
            })}
            {preview.background !== undefined && (
              <div className="feishu-todo-field">
                <div className="feishu-todo-actions">
                  <strong>{copy('允许本机后台同步')}</strong>
                  <Switch
                    aria-label={copy('允许本机后台同步')}
                    checked={preview.background}
                    disabled={busy}
                    onChange={(background) => setPreview({ ...preview, background })}
                  />
                </div>
                <small>
                  {copy('本机服务运行期间，即使关闭窗口，也会继续双向同步这一条待办。')}
                </small>
              </div>
            )}
            <div className="feishu-todo-actions">
              <Button disabled={busy} onClick={() => setPreview(undefined)}>
                {copy('返回')}
              </Button>
              <Button
                type="primary"
                loading={busy}
                disabled={!ready || preview.conflicts.some((key) => !choice[key])}
                onClick={() =>
                  void command({
                    action: 'apply',
                    todoId: preview.item.todoId,
                    connectionId,
                    version: preview.version,
                    ...(preview.background === undefined ? {} : { background: preview.background }),
                    choice
                  })
                }
              >
                {copy('确认并开启双向同步')}
              </Button>
            </div>
          </>
        ) : (
          data && (
            <>
              {data.links.map((link) => {
                const item = data.candidates.find(
                  (candidate) => candidate.todoId === link.todoId && candidate.guid === link.guid
                );
                return (
                  <div key={link.id} className="feishu-todo-pair">
                    <div>
                      <strong>{item?.title ?? copy('关联不可用')}</strong>
                      <small>
                        {status[link.status]} ·{' '}
                        {copy('账号尾号 {{id}}', { id: link.connectionId.slice(-8) })}
                        {link.background && ' · ' + copy('本机后台同步')}
                      </small>
                      {link.guid && <small>{link.guid}</small>}
                    </div>
                    <div className="feishu-todo-actions">
                      {item && link.connectionId === connectionId && review(item)}
                      {link.restorable && link.connectionId === connectionId && (
                        <Button
                          variant="outlined"
                          disabled={!ready || busy}
                          onClick={() =>
                            void command({
                              action: 'preview-link',
                              id: link.id,
                              connectionId
                            })
                          }
                        >
                          {copy('恢复飞书任务链接')}
                        </Button>
                      )}
                      <Button
                        disabled={busy}
                        onClick={() => void command({ action: 'disable', id: link.id })}
                      >
                        {copy('停止同步')}
                      </Button>
                    </div>
                  </div>
                );
              })}
              {candidates?.map((item) => (
                <div className="feishu-todo-pair" key={item.todoId}>
                  <div>
                    <strong>{item.title}</strong>
                    <small>{item.guid}</small>
                  </div>
                  {review(item)}
                </div>
              ))}
              {!data.links.length && !candidates?.length && (
                <p>
                  {copy(
                    '暂无可同步的待办。请在个人待办中添加飞书任务详情链接。共享、重复、已取消或关联不唯一的待办会跳过。'
                  )}
                </p>
              )}
            </>
          )
        )}
      </div>
    </Modal>
  );
}
