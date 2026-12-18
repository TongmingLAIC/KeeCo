import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Alert, Button, Select, Space } from '@keeco/components/basic';
import { apiCommand, apiQuery } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Link } from 'react-router-dom';

interface Settings {
  embeddingModelId: string | null;
  revision: number;
  models: { id: string; name: string }[];
  status: 'unconfigured' | 'configured' | 'unavailable';
}
const endpoint = '/api/v1/data/settings';
export function DataSettings({ close }: { close?: () => void } = {}) {
  const { user } = useAuth();
  return (
    <DataSettingsForm key={authSubjectId(user)} subjectId={authSubjectId(user)} close={close} />
  );
}
function DataSettingsForm({
  subjectId,
  close
}: {
  subjectId?: string;
  close?: (() => void) | undefined;
}) {
  useInterfaceLanguage();
  const inputId = useId();
  const client = useQueryClient();
  const queryKey = ['data-settings', subjectId];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiQuery<Settings>(endpoint, { signal }),
    enabled: Boolean(subjectId)
  });
  const [draft, setDraft] = useState<{ embeddingModelId: string | null; revision: number }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  if (query.isLoading) return <ContentState busy title={interfaceCopy('正在加载设置')} />;
  if (query.error || !query.data)
    return (
      <Alert
        type="error"
        title={interfaceCopy('无法读取设置')}
        action={
          <Button type="text" onClick={() => void query.refetch()}>
            {interfaceCopy('重试')}
          </Button>
        }
      />
    );
  const current = query.data;
  const value = draft?.embeddingModelId ?? (draft ? null : current.embeddingModelId);
  const options = current.models.map((model) => ({ value: model.id, label: model.name }));
  if (value && !options.some((option) => option.value === value))
    options.push({ value, label: interfaceCopy('已保存模型（当前不可用）') });
  const save = async () => {
    if (!draft) return;
    setPending(true);
    setError(undefined);
    setSaved(false);
    try {
      const next = await apiCommand<Pick<Settings, 'embeddingModelId' | 'revision'>>(
        endpoint,
        draft
      );
      client.setQueryData(queryKey, {
        ...current,
        ...next,
        status: next.embeddingModelId ? 'configured' : 'unconfigured'
      });
      setDraft(undefined);
      setSaved(true);
    } catch (cause) {
      setError(
        (cause as { status?: number }).status === 409
          ? interfaceCopy('设置已在其他窗口更新。重新加载后再保存。')
          : cause instanceof Error
            ? cause.message
            : interfaceCopy('保存失败')
      );
    } finally {
      setPending(false);
    }
  };
  return (
    <Space
      className={close ? 'data-settings-form' : undefined}
      classNames={{ item: 'data-settings-field' }}
      orientation="vertical"
      style={{ width: '100%' }}
    >
      <label htmlFor={inputId}>{interfaceCopy('语义检索模型')}</label>
      <Select
        id={inputId}
        aria-label={interfaceCopy('语义检索模型')}
        style={{ width: '100%' }}
        allowClear
        showSearch
        optionFilterProp="label"
        disabled={pending}
        value={value ?? undefined}
        options={options}
        placeholder={interfaceCopy('未配置')}
        notFoundContent={interfaceCopy('没有可用的 embedding 模型')}
        onChange={(embeddingModelId: string | undefined) => {
          setDraft({
            embeddingModelId: embeddingModelId ?? null,
            revision: draft?.revision ?? current.revision
          });
          setSaved(false);
          setError(undefined);
        }}
      />
      {current.status === 'unconfigured' && !draft ? (
        <span>{interfaceCopy('语义检索未配置，词法检索可用。')}</span>
      ) : null}
      {!current.models.length ? <Link to="/market/models">{interfaceCopy('管理模型')}</Link> : null}
      {current.status === 'unavailable' ? (
        <Alert
          type="warning"
          title={interfaceCopy('已保存模型当前不可用，请选择其他模型或清除配置。')}
        />
      ) : null}
      <span>{interfaceCopy('更改对新任务生效；运行中的任务保留原配置。')}</span>
      {error ? (
        <Alert
          type="error"
          title={error}
          action={
            <Button
              type="text"
              disabled={pending}
              onClick={async () => {
                const result = await query.refetch();
                if (!result.error) {
                  setDraft(undefined);
                  setError(undefined);
                }
              }}
            >
              {interfaceCopy('重新加载')}
            </Button>
          }
        />
      ) : null}
      {close && (
        <StatusNotice tone="warning">
          {interfaceCopy('建立索引会调用模型并可能产生费用。保存设置不会自动建立索引。')}
        </StatusNotice>
      )}
      <div className={close ? 'plugin-workspace-actions' : undefined}>
        {close && (
          <Button disabled={pending} onClick={close}>
            {interfaceCopy('取消')}
          </Button>
        )}
        <Button
          type="primary"
          loading={pending}
          disabled={!draft || pending}
          onClick={() => void save()}
        >
          {interfaceCopy('保存')}
        </Button>
      </div>
      {saved ? (
        <StatusNotice as="span" tone="success" role="status">
          {interfaceCopy('已保存')}
        </StatusNotice>
      ) : null}
    </Space>
  );
}
