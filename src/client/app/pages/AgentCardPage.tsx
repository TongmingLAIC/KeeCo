import { ContentState } from '@keeco/components/basic/ContentState';
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { Alert, Button, Input } from '@keeco/components/basic';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { ApiError } from '@keeco/shared/api/errors';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { invokeAgentCard, loadAgentCard } from '@keeco/shared/scan/agentCard';
import { homeRecentScope, recordHomeUsage } from '@keeco/shared/systemAppearance/homeRecentUsage';
import '@keeco/plugins/connections/client/DeviceAuthorization.css';

export default function AgentCardPage() {
  const { agentId = '' } = useParams();
  return <CardConversation key={agentId} agentId={agentId} />;
}

function CardConversation({ agentId }: { agentId: string }) {
  useInterfaceLanguage();
  const { user, status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const navigate = useNavigate();
  const card = useQuery({
    queryKey: ['shared-agent-card', agentId],
    retry: false,
    queryFn: ({ signal }) => loadAgentCard(agentId, signal)
  });
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const intent = useRef<{ userId: string; text: string; key: string } | null>(null);

  async function submit() {
    const text = prompt.trim();
    if (pending.current || !user || !text || card.data?.origin !== window.location.origin) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      if (intent.current?.userId !== user.id || intent.current.text !== text)
        intent.current = { userId: user.id, text, key: createClientIdempotencyKey('agent-card') };
      const sessionId = await invokeAgentCard(agentId, text, intent.current.key);
      recordHomeUsage(homeRecentScope(user), [
        { kind: 'agent', id: agentId, name: card.data.name, entry: 'card' }
      ]);
      navigate('/session/' + sessionId, { replace: true });
    } catch (cause) {
      setError(
        cause instanceof ApiError && cause.status === 403
          ? '当前账号没有调用权限，请联系发布者授权。'
          : '未能打开会话，请重试。相同内容不会重复提交。'
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <main className="device-authorization-page">
      <section className="device-authorization-panel">
        <p>
          {interfaceCopy('KeeCo 智能体名片')} · {window.location.host}
        </p>
        <h1>{card.data?.name ?? interfaceCopy('智能体名片')}</h1>
        {card.isPending ? (
          <ContentState busy title={interfaceCopy('正在读取名片…')} />
        ) : card.isError || card.data.origin !== window.location.origin ? (
          <>
            <Alert
              type="warning"
              title={interfaceCopy('名片不可用，请向发布者确认链接和发布状态。')}
            />
            <Button onClick={() => void card.refetch()}>{interfaceCopy('重试')}</Button>
          </>
        ) : (
          <>
            <p>{card.data.description}</p>
            <p>
              {interfaceCopy(
                '名片不包含调用权限。消息将以你在此站点的身份发送，会话保存在此站点。'
              )}
            </p>
            {status !== 'authenticated' ? (
              <Button type="primary" onClick={() => requestLogin('manual')}>
                {interfaceCopy('登录 KeeCo 继续')}
              </Button>
            ) : (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
              >
                <label htmlFor="agent-card-message">
                  {interfaceCopy('发给智能体的第一条消息')}
                </label>
                <Input.TextArea
                  id="agent-card-message"
                  value={prompt}
                  onChange={(event) => setPrompt(event.target.value)}
                  maxLength={20000}
                  rows={3}
                  disabled={busy}
                />
                {error && <Alert type="error" title={interfaceCopy(error)} />}
                <Button
                  type="primary"
                  htmlType="submit"
                  loading={busy}
                  disabled={!prompt.trim() || busy}
                >
                  {interfaceCopy('发送并打开会话')}
                </Button>
              </form>
            )}
          </>
        )}
      </section>
    </main>
  );
}
