import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@keeco/components/basic';
import { PluginConfigEditor } from '@keeco/components/advanced/PluginConfigEditor';
import { apiCommand, apiRequest } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import './McpInputRequests.css';

type Pending = {
  requestId: string;
  runId: string;
  sessionId?: string;
  request: { params?: { message?: string; requestedSchema?: Record<string, unknown> } };
};
/** The peer's form is presented inside the same conversation on every host.
 * The backend scopes pending requests to the authenticated user; the run filter
 * keeps another conversation's request out of the current timeline. */
export default function McpInputRequests({
  runId,
  sessionId
}: {
  runId: string;
  sessionId?: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
  const unavailable = user?.unavailableFeatures?.includes('mcpInputs') === true;
  const query = useQuery({
    queryKey: ['mcp-input-requests', authSubjectId(user), runId, sessionId],
    enabled: !unavailable,
    // This polling query owns read recovery; do not stack the transport's
    // 30-second recovery loop on top of its explicit retry control.
    queryFn: ({ signal }) =>
      apiRequest<{ data: Pending[] }>('/api/v1/mcp/input-requests', { method: 'GET', signal }),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // A failed read needs an explicit retry. Repeated background failures
    // otherwise toggle an empty query between pending/error every second.
    refetchInterval: (q) =>
      q.state.error || q.state.errorUpdatedAt > q.state.dataUpdatedAt ? false : 1000
  });
  const missing = query.error && 'status' in query.error && query.error.status === 404;
  if (unavailable || missing) return null;
  const items =
    query.data?.data.filter(
      (item) => item.runId === runId || (sessionId && item.sessionId === sessionId)
    ) ?? [];
  // Keep the failure visible during a manual retry, including the initial
  // read with no cached data. Only a successful response clears it.
  const readFailed = query.isError || query.errorUpdatedAt > query.dataUpdatedAt;
  const failure = readFailed ? (
    <LoadFailure
      title={interfaceCopy('无法读取插件的补充输入请求。')}
      onRetry={query.refetch}
      isFetching={query.isFetching}
    />
  ) : null;
  if (!items.length) return failure;
  return (
    <section className="mcp-input-requests" aria-label={interfaceCopy('插件补充输入')}>
      {failure}
      {items.map((item) => (
        <RequestForm key={item.requestId} item={item} settled={() => query.refetch()} />
      ))}
    </section>
  );
}
function RequestForm({ item, settled }: { item: Pending; settled(): Promise<unknown> }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [value, setValue] = useState<Record<string, unknown>>({});
  const [valid, setValid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const schema = item.request.params?.requestedSchema;
  const act = async (action: 'accept' | 'decline' | 'cancel') => {
    setBusy(true);
    setError('');
    try {
      await apiCommand('/api/v1/mcp/input-requests/decide', {
        requestId: item.requestId,
        action,
        ...(action === 'accept' ? { content: value } : {})
      });
      await settled();
    } catch {
      setError('请求已变化或答复未能提交，请刷新后重试。');
    } finally {
      setBusy(false);
    }
  };
  return (
    <article>
      <strong>{interfaceCopy('插件需要补充信息')}</strong>
      <p>{item.request.params?.message ?? interfaceCopy('请确认是否继续。')}</p>
      {schema && (
        <PluginConfigEditor
          name="插件补充信息"
          schema={schema}
          initialValue={{}}
          onChange={setValue}
          onValidityChange={setValid}
        />
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      <div className="mcp-input-actions">
        <Button type="text" disabled={busy} onClick={() => void act('cancel')}>
          {interfaceCopy('取消此次请求')}
        </Button>
        <div className="keeco-decision-actions">
          <Button
            className="keeco-decision-cancel"
            disabled={busy}
            onClick={() => void act('decline')}
          >
            {interfaceCopy('拒绝提供')}
          </Button>
          <Button
            type="primary"
            disabled={busy || !valid || !schema}
            onClick={() => void act('accept')}
          >
            {interfaceCopy('提交补充信息')}
          </Button>
        </div>
      </div>
    </article>
  );
}
