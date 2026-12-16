import { useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Button,
  ConfirmActionButton,
  ContentState,
  Disclosure,
  Input,
  StatusNotice
} from '@keeco/components/basic';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { MemoryConsoleGraphAccess } from '../public';
import './MemoryConnectionPanel.css';

interface SettingsProps {
  identity: string;
  installationId: string;
}
type Action = { action: 'authorize'; token: string } | { action: 'revoke' };

function credentialCopy(endpoint: string) {
  if (endpoint.startsWith('https://platform.tlaic.ac.cn/linkeemem-admin/api/workspaces/'))
    return {
      label: 'LinkeeMemAdmin 登录会话令牌',
      help: '填写管理员登录 LinkeeMemAdmin 时由登录接口返回的 token。会话过期后，请重新登录并在此更换令牌。'
    };
  if (endpoint.startsWith('https://platform.tlaic.ac.cn/linkeemem/admin/graph?'))
    return {
      label: 'LinkeeMem 个人库共享令牌',
      help: '填写打开 LinkeeMem 个人控制台时使用的共享令牌。'
    };
  return {
    label: '控制台 Bearer 令牌',
    help: 'KeeCo 将使用此令牌向上方地址读取完整关系图谱。'
  };
}

export function MemoryConsoleGraphSettings(props: SettingsProps) {
  const [expanded, setExpanded] = useState(false);
  return (
    <Disclosure
      className="memory-console-grant"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <Disclosure.Summary>{copy('只读控制台图谱授权')}</Disclosure.Summary>
      {expanded && <GrantSettings {...props} />}
    </Disclosure>
  );
}

function GrantSettings({ identity, installationId }: SettingsProps) {
  const base = `/api/v1/standard-plugins/mcp-registrations/${encodeURIComponent(installationId)}/console-graph`;
  const client = useQueryClient();
  const state = useQuery({
    queryKey: ['linkeemem-console-grant', identity, installationId],
    queryFn: ({ signal }) => apiGet<MemoryConsoleGraphAccess>(base, { signal }),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: 'always'
  });
  const [feedback, setFeedback] = useState<{ tone: 'error' | 'success'; message: string }>();
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const resetGraph = () =>
    client.resetQueries({
      queryKey: ['linkeemem-content', identity, installationId, { view: 'graph' }]
    });
  const submit = async (input: Action) => {
    const data = state.data;
    if (!data || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFeedback(undefined);
    try {
      if (input.action === 'authorize' && data.target) {
        await apiCommand(base, {
          action: 'authorize',
          revision: data.target.revision,
          profile: data.target.profile,
          endpoint: data.target.endpoint,
          expectedId: data.grant?.id ?? null,
          token: input.token
        });
      } else if (input.action === 'revoke' && data.grant) {
        await apiCommand(base, { action: 'revoke', expectedId: data.grant.id });
      } else return;
      setFeedback({
        tone: 'success',
        message: input.action === 'revoke' ? '已撤销只读图谱授权' : '已授权读取此工作区的图谱'
      });
      void resetGraph();
      await state.refetch();
    } catch (e) {
      const changed = e instanceof ApiError && apiProblemCode(e) === 'console_grant_changed';
      setFeedback({
        tone: 'error',
        message: changed
          ? '连接或授权已变更，请重新核对工作区和读取地址。'
          : input.action === 'authorize'
            ? '无法授权读取图谱，请核对工作区、令牌和服务版本后重新输入令牌。'
            : '未能撤销图谱授权，请重试。'
      });
      if (changed) {
        void resetGraph();
        await state.refetch();
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="memory-console-grant-body">
      {feedback && (
        <StatusNotice tone={feedback.tone} role={feedback.tone === 'error' ? 'alert' : 'status'}>
          {copy(feedback.message)}
        </StatusNotice>
      )}
      {state.isError ? (
        <StatusNotice
          tone="error"
          actions={<Button onClick={() => void state.refetch()}>{copy('重试')}</Button>}
        >
          {copy('无法读取图谱授权状态')}
        </StatusNotice>
      ) : state.isPending ? (
        <ContentState busy title={copy('正在读取连接配置…')} />
      ) : (
        <GrantForm
          key={JSON.stringify([state.data.target, state.data.grant])}
          data={state.data}
          busy={busy || state.isFetching}
          submit={submit}
          retry={() => void state.refetch()}
        />
      )}
    </div>
  );
}

function GrantForm({
  data: { target, grant },
  busy,
  submit,
  retry
}: {
  data: MemoryConsoleGraphAccess;
  busy: boolean;
  submit(input: Action): Promise<void>;
  retry(): void;
}) {
  const [token, setToken] = useState('');
  const [editing, setEditing] = useState(false);
  const tokenId = useId();
  const hintId = useId();
  const displayed = target ?? grant;
  const showForm = target && (!grant?.active || editing);
  const credential = showForm ? credentialCopy(target.endpoint) : null;
  return (
    <>
      {grant && !grant.active && (
        <StatusNotice tone="warning">
          {copy('图谱授权已失效，请重新确认当前工作区和读取地址。')}
        </StatusNotice>
      )}
      {!target && (
        <StatusNotice
          tone="warning"
          actions={
            <Button disabled={busy} onClick={retry}>
              {copy('重试')}
            </Button>
          }
        >
          {copy('无法从当前连接确认图谱工作区。')}
        </StatusNotice>
      )}
      {displayed && (
        <dl className="memory-console-grant-target">
          <dt>{copy('工作区')}</dt>
          <dd>{displayed.profile || copy('个人默认库')}</dd>
          <dt>{copy('只读请求')}</dt>
          <dd>
            <code>GET {displayed.endpoint}</code>
          </dd>
          {grant && target && grant.endpoint !== target.endpoint && (
            <>
              <dt>{copy('原授权地址')}</dt>
              <dd>
                <code>GET {grant.endpoint}</code>
              </dd>
            </>
          )}
          <dt>{copy('授权状态')}</dt>
          <dd>{copy(grant ? (grant.active ? '已授权' : '已失效') : '未授权')}</dd>
        </dl>
      )}
      {credential && (
        <form
          className="memory-console-grant-form"
          onSubmit={(event) => {
            event.preventDefault();
            const value = token.trim();
            if (!value || busy) return;
            setToken('');
            void submit({ action: 'authorize', token: value });
          }}
        >
          <label htmlFor={tokenId}>{copy(credential.label)}</label>
          <Input
            id={tokenId}
            aria-describedby={hintId}
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            autoComplete="new-password"
            autoCapitalize="none"
            spellCheck={false}
            disabled={busy}
            required
          />
          <p id={hintId}>{copy(credential.help)}</p>
          <div className="memory-console-grant-actions">
            <Button htmlType="submit" type="primary" disabled={busy || !token.trim()}>
              {copy('授权读取图谱')}
            </Button>
            {editing && (
              <Button
                disabled={busy}
                onClick={() => {
                  setToken('');
                  setEditing(false);
                }}
              >
                {copy('取消')}
              </Button>
            )}
          </div>
        </form>
      )}
      {grant && (
        <div className="memory-console-grant-actions">
          {!showForm && target && (
            <Button disabled={busy} onClick={() => setEditing(true)}>
              {copy('更换控制台令牌')}
            </Button>
          )}
          <ConfirmActionButton
            disabled={busy}
            confirmTitle={copy('撤销只读图谱授权？')}
            confirmLabel={copy('撤销授权')}
            confirmContent={copy('撤销后，KeeCo 将停止使用此令牌读取该工作区的图谱。')}
            onConfirm={async () => {
              setToken('');
              await submit({ action: 'revoke' });
            }}
          >
            {copy('撤销只读图谱授权')}
          </ConfirmActionButton>
        </div>
      )}
    </>
  );
}
