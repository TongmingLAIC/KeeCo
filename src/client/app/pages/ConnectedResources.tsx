import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Input, Modal, Skeleton, UnifiedSearchInput } from '@keeco/components/basic';
import { EnterpriseResourceMark } from '@keeco/components/basic/EnterpriseResourceMark';
import { CatalogItem, CatalogLayout } from '@keeco/components/advanced/CatalogItem';
import { ToolApprovalDetails } from '@keeco/components/advanced/ToolApprovalDetails';
import { Bot, Cloud, RefreshCw, Send, Server } from 'lucide-react';
import type { AccountResourceCatalogEntry } from '@keeco/contracts';
import { useAccountConnection } from '@keeco/shared/hooks/useAccountConnection';
import {
  accountResourceCatalogOptions,
  accountResourceDisplay,
  isResourceConnectionAvailable,
  requestResource,
  type ResourceConnection as Connection
} from '@keeco/shared/api/accountResourceCatalog';
import './ConnectedResources.css';

export interface Receipt {
  requestId: string;
  fundingKind: string | null;
  fundingOwnerId: string | null;
  billingMode: string;
  costDecimal: string | null;
  currency: string;
  totalTokens: number;
}
export function outputText(output: unknown, depth = 0): string {
  if (typeof output === 'string') {
    if (depth < 3 && output.trim().startsWith('{')) {
      try {
        return outputText(JSON.parse(output), depth + 1) || output;
      } catch {
        /* Plain text remains plain text. */
      }
    }
    return output;
  }
  if (output && typeof output === 'object') {
    const value = output as Record<string, unknown>;
    for (const key of ['text', 'answer', 'content', 'message', 'result']) {
      if (typeof value[key] === 'string') return value[key];
    }
  }
  return '';
}

function ResourceConnection({
  connection,
  kind,
  keyword,
  active
}: {
  connection: Connection;
  kind: 'models' | 'agents';
  keyword?: string;
  active: boolean;
}) {
  const language = useInterfaceLanguage();
  const [selected, setSelected] = useState<AccountResourceCatalogEntry | null>(null);
  const [search, setSearch] = useState('');
  const effectiveSearch = keyword ?? search;
  const connected = isResourceConnectionAvailable(connection);
  const catalog = useQuery({
    ...accountResourceCatalogOptions(connection),
    enabled: connected && active
  });
  const available =
    connected &&
    !catalog.isError &&
    Boolean(
      catalog.data?.[kind].some(
        (resource) => resource.id === selected?.id && resource.source.id === selected?.source.id
      )
    );
  const term = effectiveSearch.trim().toLocaleLowerCase();
  const resources = (catalog.data?.[kind] ?? [])
    .map((resource) => accountResourceDisplay(resource, language))
    .filter((resource) =>
      [resource.name, resource.description, resource.source.name, resource.providerName].some(
        (value) => value?.toLocaleLowerCase().includes(term)
      )
    );
  return (
    <section className="connected-resources" aria-label={interfaceCopy('账号授权资源')}>
      <header>
        <Cloud size={17} aria-hidden />
        <h3>{interfaceCopy('账号授权资源')}</h3>
        <Button
          type="text"
          aria-label={interfaceCopy('刷新授权资源')}
          icon={<RefreshCw size={15} />}
          loading={catalog.isFetching}
          onClick={() => void catalog.refetch()}
        />
      </header>
      {connected && keyword === undefined && (
        <UnifiedSearchInput
          type="search"
          className="connected-resource-search"
          aria-label={
            kind === 'models' ? interfaceCopy('搜索授权模型') : interfaceCopy('搜索授权智能体')
          }
          placeholder={
            kind === 'models'
              ? interfaceCopy('搜索模型、服务商或企业')
              : interfaceCopy('搜索智能体或企业')
          }
          value={search}
          onChange={setSearch}
          allowClear
        />
      )}
      {!connected ? (
        <Alert
          type="warning"
          title={interfaceCopy('设备连接已停止')}
          description={interfaceCopy('重新通过 Web 授权后可使用远端资源，本机使用不受影响。')}
        />
      ) : catalog.isError ? (
        <Alert
          type="warning"
          title={interfaceCopy('暂时无法读取授权资源')}
          description={catalog.error.message}
        />
      ) : catalog.isPending ? (
        <Skeleton active paragraph={{ rows: 2 }} />
      ) : (
        <CatalogLayout layout="list" surface="plain">
          {resources.map((resource) => (
            <CatalogItem
              key={`${resource.source.id}:${resource.id}`}
              item={{
                title: resource.name,
                enterpriseProvided: resource.source.kind === 'organization',
                description:
                  resource.description ||
                  (kind === 'models'
                    ? resource.providerName || '使用此模型处理当前输入'
                    : '在资源所属服务执行智能体任务'),
                icon: kind === 'models' ? <Server size={20} /> : <Bot size={20} />,
                source: resource.source.name
              }}
              onOpen={() => setSelected(resource)}
            />
          ))}
          {!resources.length && (
            <StatusNotice as="p" tone="neutral" className="connected-resources-empty">
              {term
                ? interfaceCopy('没有找到匹配的授权资源。')
                : interfaceCopy('当前账号暂无获授权的{{v0}}。', {
                    v0: kind === 'models' ? interfaceCopy('模型') : interfaceCopy('智能体')
                  })}
            </StatusNotice>
          )}
        </CatalogLayout>
      )}
      {selected && (
        <ConnectedResourceDialog
          key={`${selected.source.id}:${selected.id}`}
          connectionId={connection.id}
          kind={kind}
          resource={selected}
          active={active}
          connected={connected}
          available={available}
          onClose={() => setSelected(null)}
          onRefresh={catalog.refetch}
        />
      )}
    </section>
  );
}

/** The remote request gets conversation content only from this dialog's input. */
export function ConnectedResourceDialog({
  connectionId,
  kind,
  resource,
  active = true,
  connected,
  available,
  onClose,
  onRefresh
}: {
  connectionId: string;
  kind: 'models' | 'agents';
  resource: AccountResourceCatalogEntry;
  active?: boolean;
  connected: boolean;
  available: boolean;
  onClose: () => void;
  onRefresh: () => unknown;
}) {
  const selected = accountResourceDisplay(resource, useInterfaceLanguage());
  const [prompt, setPrompt] = useState('');
  const [closing, setClosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [executionId, setExecutionId] = useState<string | null>(null);
  const execution = useQuery({
    queryKey: ['account-resource-execution', connectionId, executionId],
    queryFn: () =>
      requestResource<{
        approvals?: { callId: string; name: string; arguments: unknown; requestDigest: string }[];
        status: string;
        output: unknown;
        receipts: Receipt[];
        failure?: { message?: string };
      }>(connectionId, 'result', { executionId }),
    enabled: connected && executionId !== null,
    retry: false,
    refetchInterval: (query) =>
      query.state.error ||
      ['succeeded', 'failed', 'canceled'].includes(query.state.data?.status ?? '')
        ? false
        : 2000
  });
  const running = Boolean(
    connected &&
    executionId &&
    !execution.isError &&
    !['succeeded', 'failed', 'canceled'].includes(execution.data?.status ?? '')
  );
  useEffect(() => {
    if (execution.data?.status === 'succeeded') setText(outputText(execution.data.output));
    if (execution.data?.receipts) setReceipts(execution.data.receipts);
    if (execution.data?.status === 'failed') setError('智能体执行未完成，可在任务记录中查看原因。');
    if (execution.data?.status === 'canceled') setError('此任务已停止。');
  }, [execution.data]);
  const send = async () => {
    if (!available || !prompt.trim() || busy || running) return;
    setBusy(true);
    setError('');
    setText('');
    setReceipts([]);
    setExecutionId(null);
    try {
      const resource = { tenantId: selected.source.id, resourceId: selected.id };
      if (kind === 'models') {
        const result = await requestResource<{ text: string; receipts: Receipt[] }>(
          connectionId,
          'model',
          { ...resource, messages: [{ role: 'user', text: prompt.trim() }] }
        );
        setText(outputText(result.text));
        setReceipts(result.receipts);
      } else {
        const result = await requestResource<{ executionId: string }>(connectionId, 'agent', {
          ...resource,
          prompt: prompt.trim()
        });
        setExecutionId(result.executionId);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '资源调用未完成。');
      void onRefresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={
        <span className="connected-resource-title">
          <EnterpriseResourceMark enterprise={selected.source.kind === 'organization'} />
          <span>{selected.name}</span>
        </span>
      }
      open={active && !closing}
      overlaySize="wide"
      footer={null}
      onCancel={() => {
        if (!busy && !running) setClosing(true);
      }}
      afterClose={() => {
        if (closing) onClose();
      }}
      destroyOnHidden
    >
      <div className="connected-resource-workspace">
        <div className="connected-resource-source">
          <Cloud size={16} aria-hidden />
          <strong>{selected.source.name}</strong>
          {selected.providerName && <span>{selected.providerName}</span>}
          <span>{interfaceCopy('远端执行 · 仅发送本次输入')}</span>
        </div>
        <p className="connected-resource-note">
          {interfaceCopy(
            '本机已有会话、文件和记忆不会自动附带。费用按实际调用资源的授权来源记账。'
          )}
        </p>
        {!available && (
          <Alert
            type="warning"
            title={interfaceCopy('此资源当前不可用')}
            description={interfaceCopy('设备授权、成员关系或资源授权可能已变化，请刷新资源列表。')}
          />
        )}
        {(error || execution.isError) && (
          <Alert type="error" title={error || execution.error?.message} />
        )}
        <label className="connected-resource-label" htmlFor="connected-resource-prompt">
          {interfaceCopy('输入内容')}
        </label>
        <Input.TextArea
          id="connected-resource-prompt"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          autoSize={{ minRows: 4, maxRows: 10 }}
          maxLength={12000}
          disabled={busy || running}
          placeholder={
            kind === 'models'
              ? interfaceCopy('输入要交给此模型的问题…')
              : interfaceCopy('描述要交给此智能体的任务…')
          }
        />
        <div className="connected-resource-submit">
          <span>
            {execution.data?.approvals?.length
              ? interfaceCopy('等待你确认本次操作')
              : busy || running
                ? interfaceCopy('正在执行，请勿重复提交')
                : null}
          </span>
          {running && (
            <Button
              type="text"
              loading={busy}
              onClick={() => {
                setBusy(true);
                void requestResource(connectionId, 'cancel', { executionId })
                  .then(() => execution.refetch())
                  .catch((cause) =>
                    setError(cause instanceof Error ? cause.message : '停止请求未完成。')
                  )
                  .finally(() => setBusy(false));
              }}
            >
              {interfaceCopy('停止任务')}
            </Button>
          )}
          <Button
            type="primary"
            icon={<Send size={16} />}
            loading={busy || running}
            disabled={!available || !prompt.trim()}
            onClick={() => void send()}
          >
            {interfaceCopy('发送')}
          </Button>
        </div>
        {execution.data?.approvals?.map((approval) => (
          <section
            key={approval.callId}
            className="connected-resource-result"
            aria-label={interfaceCopy('待确认操作')}
          >
            <ToolApprovalDetails
              key={approval.requestDigest}
              heading={interfaceCopy('智能体请求执行：')}
              tool={approval.name}
              input={approval.arguments}
            />
            <p>{interfaceCopy('仅确认这一次操作，仍受企业授权和资源策略约束。')}</p>
            <div className="keeco-decision-actions">
              {(['rejected', 'approved'] as const).map((decision) => (
                <Button
                  key={decision}
                  className={decision === 'rejected' ? 'keeco-decision-cancel' : undefined}
                  type={decision === 'approved' ? 'primary' : 'text'}
                  disabled={!available || busy}
                  onClick={() => {
                    setBusy(true);
                    void requestResource(connectionId, 'approval', {
                      executionId,
                      callId: approval.callId,
                      requestDigest: approval.requestDigest,
                      decision
                    })
                      .then(() => execution.refetch())
                      .catch((cause) =>
                        setError(cause instanceof Error ? cause.message : '确认未完成，请重试。')
                      )
                      .finally(() => setBusy(false));
                  }}
                >
                  {decision === 'approved' ? interfaceCopy('允许本次操作') : interfaceCopy('拒绝')}
                </Button>
              ))}
            </div>
          </section>
        ))}
        {text && (
          <section className="connected-resource-result" aria-label={interfaceCopy('执行结果')}>
            <h4>{interfaceCopy('结果')}</h4>
            <div>
              <ReactMarkdown components={{ img: ({ alt }) => <span>{alt}</span> }}>
                {text}
              </ReactMarkdown>
            </div>
          </section>
        )}
        {receipts.length > 0 && (
          <section
            className="connected-resource-receipts"
            aria-label={interfaceCopy('本次费用来源')}
          >
            <h4>{interfaceCopy('本次用量')}</h4>
            {receipts.map((receipt) => (
              <div key={receipt.requestId}>
                <span>
                  {interfaceCopy('扣减来源：')}
                  {receipt.fundingKind === 'enterprise'
                    ? interfaceCopy('企业')
                    : receipt.fundingKind === 'account'
                      ? interfaceCopy('个人账号')
                      : interfaceCopy('待确认')}{' '}
                  ·{' '}
                  {receipt.fundingOwnerId === selected.source.id
                    ? selected.source.name
                    : receipt.fundingKind === 'account'
                      ? interfaceCopy('本人账号')
                      : interfaceCopy('待确认')}
                </span>
                <span>
                  {receipt.totalTokens} tokens ·{' '}
                  {receipt.costDecimal === null
                    ? receipt.billingMode === 'provider-direct'
                      ? interfaceCopy('供应商直接计费')
                      : interfaceCopy('费用待确认')
                    : `${receipt.currency === 'CNY' ? '¥' : receipt.currency + ' '}${receipt.costDecimal.includes('.') ? receipt.costDecimal.replace(/0+$/, '').replace(/\.$/, '') : receipt.costDecimal}`}
                </span>
              </div>
            ))}
          </section>
        )}
      </div>
    </Modal>
  );
}
export function ConnectedResources({
  kind,
  keyword,
  active = true
}: {
  kind: 'models' | 'agents';
  keyword?: string;
  active?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const query = useAccountConnection();
  if (query.data?.mode !== 'local') return null;
  return (
    <>
      {query.data.connections.map((connection) => (
        <ResourceConnection
          key={`${connection.id}:${kind}`}
          connection={connection}
          kind={kind}
          keyword={keyword}
          active={active}
        />
      ))}
    </>
  );
}
