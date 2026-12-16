import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  Button,
  ContentState,
  Input,
  LoadFailure,
  Modal,
  Select,
  Table
} from '@keeco/components/basic';
import type {
  ModelProviderAdministrationRequest,
  ModelProviderEndpointDirectory,
  ModelProviderInterfaces,
  ModelProviderOrganizationUsage
} from '@keeco/contracts/model-service-interfaces';
import { connectionModelService } from '@keeco/contracts/omniroute/model-service-setup';
import type { ProviderView } from '@keeco/shared/api';
import { apiCommand, apiQuery } from '@keeco/shared/api/client';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

type Result = ModelProviderEndpointDirectory | ModelProviderOrganizationUsage;
type Entry = ModelProviderInterfaces['modelQueries' | 'usageQueries'][number];
type Provider = Pick<ProviderView, 'id' | 'baseUrl' | 'modelService' | 'status'>;

export function ProviderAdministration({
  provider,
  platform = false
}: {
  provider: Provider;
  platform?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (
    !hostCapability('modelOperations') ||
    provider.status !== 'active' ||
    provider.modelService?.state !== 'registered'
  )
    return null;
  const service = connectionModelService({
    baseUrl: provider.baseUrl,
    modelService: provider.modelService
  })?.service;
  if (
    !service ||
    ![...service.modelQueries, ...service.usageQueries].some(
      (q) => q.credential.purpose === 'administration'
    )
  )
    return null;
  return (
    <>
      <Button variant="outlined" onClick={() => setOpen(true)}>
        {copy('管理查询')}
      </Button>
      {open && (
        <AdministrationDialog
          key={provider.id}
          id={provider.id}
          prefix={platform ? '/api/v1/model-providers' : '/api/self/v1/maas/providers'}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

function AdministrationDialog({
  prefix,
  id,
  close
}: {
  prefix: string;
  id: string;
  close(): void;
}) {
  const [choice, setChoice] = useState<string>();
  const list = useQuery({
    queryKey: ['provider-administration', prefix, id],
    queryFn: ({ signal }) =>
      apiQuery<{ data: ModelProviderInterfaces }>(prefix + '/interfaces', {
        query: { id },
        signal
      }),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false
  });
  const info = list.data?.data;
  const options = info
    ? [...info.modelQueries, ...info.usageQueries]
        .filter(
          (q) =>
            q.credential.purpose === 'administration' && q.availability === 'credential-required'
        )
        .map((entry) => ({
          value: entry.protocol + '/' + entry.id,
          entry,
          label:
            copy(entry.interface.scope === 'organization' ? '组织用量' : '推理接入点') +
            ' · ' +
            entry.id
        }))
    : [];
  const selected = options.find((option) => option.value === choice) ?? options[0];
  return (
    <Modal open overlaySize="wide" title={copy('管理查询')} footer={null} onCancel={close}>
      {list.isError ? (
        <LoadFailure title={copy('无法读取模型操作')} onRetry={list.refetch} />
      ) : list.isPending ? (
        <ContentState busy title={copy('读取中')} />
      ) : !selected ? (
        <ContentState title={copy('暂无可用操作')} />
      ) : (
        <>
          <Select
            aria-label={copy('管理查询')}
            value={selected.value}
            options={options}
            onChange={setChoice}
          />
          <AdministrationForm key={selected.value} entry={selected.entry} prefix={prefix} id={id} />
        </>
      )}
    </Modal>
  );
}

function AdministrationForm({ entry, prefix, id }: { entry: Entry; prefix: string; id: string }) {
  const pending = useRef<AbortController | null>(null);
  const [submission, setSubmission] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [result, setResult] = useState<Result>();
  useEffect(() => () => pending.current?.abort(), []);
  const organization = entry.interface.scope === 'organization';
  const [now] = useState(Date.now);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (pending.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const field = (name: string) => String(data.get(name) ?? '').trim();
    const body: ModelProviderAdministrationRequest = organization
      ? {
          adminKey: field('adminKey'),
          from: field('from') + 'T00:00:00.000Z',
          to: field('to') + 'T00:00:00.000Z'
        }
      : {
          accessKeyId: field('accessKeyId'),
          secretAccessKey: field('secretAccessKey'),
          ...(field('projectName') && { projectName: field('projectName') })
        };
    setSubmission((n) => n + 1);
    const controller = new AbortController();
    pending.current = controller;
    setError(false);
    setBusy(true);
    setResult(undefined);
    try {
      const reply = await apiCommand<{ data: Result }>(
        prefix + (organization ? '/usage' : '/models'),
        body,
        {
          query: { id, query: entry.id },
          signal: controller.signal,
          tolerate401: true,
          redirect: 'error'
        }
      );
      if (!controller.signal.aborted) setResult(reply.data);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <>
      <p>
        <code>
          {entry.baseUrl}
          {entry.interface.path}
        </code>
      </p>
      <p>{copy('管理凭据仅用于本次查询，不会保存。')}</p>
      <form method="post" autoComplete="off" onSubmit={submit}>
        {organization ? (
          <>
            <label>
              {entry.credential.label}
              <Input
                key={submission}
                type="password"
                autoComplete="new-password"
                name="adminKey"
                required
                disabled={busy}
              />
            </label>
            <p>{copy('按 UTC 日期查询，最多 31 天。')}</p>
            <label>
              {copy('开始日期')}
              <Input
                name="from"
                type="date"
                defaultValue={new Date(now - 86400000).toISOString().slice(0, 10)}
                required
                disabled={busy}
              />
            </label>
            <label>
              {copy('结束日期（不含）')}
              <Input
                name="to"
                type="date"
                defaultValue={new Date(now).toISOString().slice(0, 10)}
                required
                disabled={busy}
              />
            </label>
          </>
        ) : (
          <>
            <label>
              Access Key ID
              <Input
                name="accessKeyId"
                key={submission}
                type="password"
                autoComplete="new-password"
                required
                disabled={busy}
              />
            </label>
            <label>
              Secret Access Key
              <Input
                name="secretAccessKey"
                key={submission}
                type="password"
                autoComplete="new-password"
                required
                disabled={busy}
              />
            </label>
            <label>
              {copy('项目名称（可选）')}
              <Input name="projectName" disabled={busy} />
            </label>
          </>
        )}
        <p>
          <Button type="primary" htmlType="submit" loading={busy}>
            {copy('查询')}
          </Button>
        </p>
      </form>
      {error && <Alert type="error" title={copy('查询失败，请检查管理凭据、权限和查询条件。')} />}
      {result?.scope === 'organization' && (
        <Table
          size="small"
          rowKey="from"
          scroll={{ x: 'max-content' }}
          dataSource={result.buckets}
          columns={[
            { title: 'UTC', dataIndex: 'from', render: (_, r) => r.from + ' – ' + r.to },
            { title: copy('输入 Token'), dataIndex: 'inputTokens' },
            { title: copy('输出 Token'), dataIndex: 'outputTokens' },
            { title: copy('缓存读取'), dataIndex: 'cacheReadTokens' },
            { title: copy('缓存写入'), dataIndex: 'cacheWriteTokens' },
            { title: copy('请求次数'), dataIndex: 'requests', render: (value) => value ?? '—' }
          ]}
        />
      )}
      {result?.scope === 'inference-endpoints' && (
        <Table
          size="small"
          rowKey="id"
          scroll={{ x: 'max-content' }}
          dataSource={result.endpoints}
          columns={[
            { title: 'ID', dataIndex: 'id' },
            { title: copy('名称'), dataIndex: 'name' },
            { title: copy('状态'), dataIndex: 'status' },
            { title: copy('模型'), dataIndex: 'model' },
            { title: copy('版本'), dataIndex: 'version' },
            { title: copy('项目'), dataIndex: 'projectName' }
          ]}
        />
      )}
    </>
  );
}
