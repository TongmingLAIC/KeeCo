import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { providerCatalogModel } from '@keeco/contracts/provider-catalog-model';
import type { ModelProviderFoundationModel } from '@keeco/contracts/model-service-interfaces';
import { Button, Select } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { selfMaasCatalogApi, type SelfMaasProviderView } from '@keeco/shared/api';
import { arkModelConnectionApi } from './api';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

const image = { protocol: 'openai.images.generations', type: 'image', label: '图像' } as const;
const video = { protocol: 'ark.video', type: 'video', label: '视频' } as const;
const audio = { protocol: 'ark.audio.generations', type: 'audio', label: '音频' } as const;
const embedding = {
  protocol: 'ark.multimodal.embeddings',
  type: 'embedding',
  label: '多模态向量'
} as const;

function capability(model: ModelProviderFoundationModel) {
  if (model.domain === 'ImageGeneration') return image;
  if (model.domain === 'VideoGeneration') return video;
  if (model.domain === 'Audio' && model.id.startsWith('doubao-seed-audio-')) return audio;
  if (model.domain === 'Embedding' && model.id.startsWith('doubao-embedding-vision-'))
    return embedding;
}

export function ArkFoundationDirectory({
  provider,
  disabled
}: {
  provider: SelfMaasProviderView;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ kind: 'success' | 'error'; text: string }>();
  const queryClient = useQueryClient();
  const directory = useQuery({
    queryKey: ['ark-foundation-models', provider.id],
    queryFn: arkModelConnectionApi.foundationModels.bind(null, provider.id),
    enabled: open,
    retry: false
  });
  const choices = (directory.data?.data.models ?? []).flatMap((model) => {
    const operation = capability(model);
    return operation ? [{ model, operation }] : [];
  });
  const selected = choices.find(({ model }) => model.id === choice);

  async function add() {
    if (!selected || saving) return;
    setSaving(true);
    setResult(undefined);
    try {
      const { model, operation } = selected;
      await selfMaasCatalogApi.create(
        providerCatalogModel({
          providerId: provider.id,
          providerKey: provider.providerKey ?? provider.id,
          upstreamModelId: model.id,
          displayName: model.name,
          protocol: operation.protocol,
          type: operation.type
        })
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.selfMaas.models });
      void queryClient.invalidateQueries({ queryKey: queryKeys.selfModels });
      setChoice(undefined);
      setResult({
        kind: 'success',
        text: interfaceCopy('已添加 {{model}}。', { model: model.name ?? model.id })
      });
    } catch {
      setResult({
        kind: 'error',
        text: interfaceCopy('未能添加模型。请检查是否已经添加，再重试。')
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="provider-model-list-section"
      aria-label={interfaceCopy('方舟媒体和向量模型')}
    >
      <div className="provider-model-list-heading">
        <span>{interfaceCopy('方舟媒体和向量模型')}</span>
        <Button
          htmlType="button"
          size="small"
          variant="outlined"
          loading={directory.isFetching}
          disabled={disabled || saving}
          onClick={() => (open ? void directory.refetch() : setOpen(true))}
        >
          {interfaceCopy(open ? '刷新目录' : '浏览模型')}
        </Button>
      </div>
      {choices.length > 0 && (
        <div className="model-setup-model-row">
          <Select
            className="model-setup-model-select"
            aria-label={interfaceCopy('方舟基础模型')}
            placeholder={interfaceCopy('选择一个模型')}
            value={choice}
            onChange={setChoice}
            disabled={disabled || saving}
            showSearch={{ optionFilterProp: 'label' }}
            options={choices.map(({ model, operation }) => ({
              value: model.id,
              label: `${interfaceCopy(operation.label)} · ${model.id}`
            }))}
          />
          <Button
            htmlType="button"
            loading={saving}
            disabled={!selected || disabled}
            onClick={() => void add()}
          >
            {interfaceCopy('添加模型')}
          </Button>
        </div>
      )}
      {directory.isError && (
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy('读取方舟目录失败，请检查连接后重试。')}
        </StatusNotice>
      )}
      {directory.isSuccess && !choices.length && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('目录没有返回可添加的媒体或向量模型。')}
        </StatusNotice>
      )}
      {result && (
        <StatusNotice as="p" tone={result.kind} role={result.kind === 'error' ? 'alert' : 'status'}>
          {result.text}
        </StatusNotice>
      )}
    </section>
  );
}
