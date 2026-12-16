import { RecordOverlayTitle } from '../RecordOverlayTitle';
import { Building2, TriangleAlert } from 'lucide-react';
import {
  App,
  Button,
  Modal,
  ConfirmActionButton,
  UnifiedSearchInput,
  QueryState,
  Segmented,
  Space,
  StatusTag,
  Tag
} from '@keeco/components/basic';
import { Brain, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';

import { DataTable } from '@keeco/components';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { type CatalogView, type GrantView } from '@keeco/shared/api';
import {
  DEFAULT_MODEL_PRICE_DISPLAY_UNIT,
  MODEL_PRICE_DISPLAY_OPTIONS,
  formatModelTokenPrice,
  modelhubDisplayMeta,
  resolveModelPoolSource,
  type ModelPriceDisplayUnit
} from '@keeco/shared/domain';
import {
  useCatalog,
  useCreateGrant,
  useDeleteGrant,
  useGrants,
  useTeams
} from '@keeco/shared/hooks';

/** 团队模型池面板：供团队与成员页的团队抽屉使用。 */
export function TeamModelsPanel({ teamId }: { teamId: string }) {
  const { message } = App.useApp();

  const catalogQuery = useCatalog();
  const grantsQuery = useGrants();
  const teamsQuery = useTeams();
  const createGrant = useCreateGrant();
  const deleteGrant = useDeleteGrant();
  const [priceDisplayUnit, setPriceDisplayUnit] = useState<ModelPriceDisplayUnit>(
    DEFAULT_MODEL_PRICE_DISPLAY_UNIT
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState('');

  const catalog = useMemo(
    () => (catalogQuery.data ?? []).filter((c) => c.status === 'enabled'),
    [catalogQuery.data]
  );
  const teams = useMemo(() => teamsQuery.data ?? [], [teamsQuery.data]);
  // 本团队直接配置的模型池（scope='team' 且 subject_id=当前团队 的启用 grant）。
  const teamGrantsByCatalogId = useMemo(() => {
    const result = new Map<string, GrantView>();
    for (const grant of grantsQuery.data ?? []) {
      if (grant.scope !== 'team' || grant.subjectId !== teamId) continue;
      if (grant.status !== 'enabled') continue;
      result.set(grant.modelCatalogId, grant);
    }
    return result;
  }, [grantsQuery.data, teamId]);
  // 继承来源：沿祖先链找最近配置层；未配置则回落租户全局池。
  const configuredTeamIds = useMemo(() => {
    const out = new Set<string>();
    for (const grant of grantsQuery.data ?? []) {
      if (grant.scope === 'team' && grant.status === 'enabled') out.add(grant.subjectId);
    }
    return out;
  }, [grantsQuery.data]);
  const poolSource = useMemo(
    () => resolveModelPoolSource(teams, teamId, configuredTeamIds),
    [teams, teamId, configuredTeamIds]
  );
  const inheritedFrom = poolSource && poolSource.id !== teamId ? poolSource : undefined;
  // 当前实际生效的池：本团队配置 > 继承层配置 > 租户全局池。
  const effectivePoolCatalogIds = useMemo(() => {
    if (!poolSource) return null; // 回落租户全局池
    const out = new Set<string>();
    for (const grant of grantsQuery.data ?? []) {
      if (
        grant.scope === 'team' &&
        grant.subjectId === poolSource.id &&
        grant.status === 'enabled'
      ) {
        out.add(grant.modelCatalogId);
      }
    }
    return out;
  }, [grantsQuery.data, poolSource]);

  const poolModels = useMemo(
    () =>
      effectivePoolCatalogIds === null
        ? catalog.filter((model) =>
            (grantsQuery.data ?? []).some(
              (grant) =>
                grant.scope === 'tenant' &&
                grant.status === 'enabled' &&
                grant.subjectId === model.tenantId &&
                grant.modelCatalogId === model.id
            )
          )
        : catalog.filter((c) => effectivePoolCatalogIds.has(c.id)),
    [catalog, effectivePoolCatalogIds, grantsQuery.data]
  );
  const candidateModels = useMemo(
    () => catalog.filter((c) => !teamGrantsByCatalogId.has(c.id)),
    [catalog, teamGrantsByCatalogId]
  );

  const needle = query.trim().toLocaleLowerCase();
  const candidates = needle
    ? candidateModels.filter((model) =>
        [model.displayName, model.modelId].some((value) =>
          value?.toLocaleLowerCase().includes(needle)
        )
      )
    : candidateModels;

  const handleAdd = async (model: CatalogView) => {
    try {
      await createGrant.mutateAsync({
        modelCatalogId: model.id,
        scope: 'team',
        subjectId: teamId
      });
      message.success(`已将 ${model.displayName || model.modelId} 加入团队模型池`);
    } catch (err) {
      message.error((err as Error).message || '加入团队模型池失败');
    }
  };

  const handleRemove = async (model: CatalogView) => {
    const grant = teamGrantsByCatalogId.get(model.id);
    if (!grant) return;
    try {
      await deleteGrant.mutateAsync(grant.id);
      message.success(`已从团队模型池移除 ${model.displayName || model.modelId}`);
    } catch (err) {
      message.error((err as Error).message || '移除失败');
      throw err;
    }
  };

  const renderName = (record: CatalogView) => {
    const modelDisplay = modelhubDisplayMeta(record, catalog);
    return (
      <span className="team-models-name">
        <Brain size={16} aria-hidden />
        <span>{modelDisplay.name}</span>
        {modelDisplay.providerLabel && <Tag>{modelDisplay.providerLabel}</Tag>}
      </span>
    );
  };
  const renderPrices = (record: CatalogView) => (
    <div className="team-models-prices">
      <span className="team-models-price">
        输入{' '}
        {formatModelTokenPrice(
          record.inputPriceCentsPer1k,
          record.inputPriceCurrency ?? record.priceCurrency,
          priceDisplayUnit
        )}
      </span>
      <span className="team-models-price">
        输出{' '}
        {formatModelTokenPrice(
          record.outputPriceCentsPer1k,
          record.outputPriceCurrency ?? record.priceCurrency,
          priceDisplayUnit
        )}
      </span>
      <span className="team-models-price">
        隐式命中{' '}
        {formatModelTokenPrice(
          record.implicitCacheHitPriceCentsPer1k,
          record.cachePriceCurrency ?? record.priceCurrency,
          priceDisplayUnit
        )}
      </span>
      <span className="team-models-price">
        显式读取{' '}
        {formatModelTokenPrice(
          record.explicitCacheReadPriceCentsPer1k,
          record.cachePriceCurrency ?? record.priceCurrency,
          priceDisplayUnit
        )}
      </span>
      <span className="team-models-price">
        显式创建{' '}
        {formatModelTokenPrice(
          record.explicitCacheCreate5mPriceCentsPer1k,
          record.inputPriceCurrency ?? record.priceCurrency,
          priceDisplayUnit
        )}
      </span>
    </div>
  );
  const unit = <PriceColumnTitle value={priceDisplayUnit} onChange={setPriceDisplayUnit} />;
  const modelColumns = (actions: (record: CatalogView) => ReactNode) => [
    {
      title: unit,
      key: 'model',
      render: (_v: unknown, record: CatalogView) => (
        <div className="team-models-mobile">
          <div className="team-models-mobile-heading">
            {renderName(record)}
            <StatusTag value={record.status} />
            {actions(record)}
          </div>
          {renderPrices(record)}
        </div>
      )
    }
  ];

  return (
    <DetailSection
      title={
        teamGrantsByCatalogId.size > 0
          ? '团队模型池（本团队配置）'
          : inheritedFrom
            ? `团队模型池（继承自 ${inheritedFrom.name}）`
            : '团队模型池（继承企业模型池）'
      }
      description={
        teamGrantsByCatalogId.size > 0
          ? '本团队及未单独配置的下级团队使用此池；移除全部模型后回到继承上一层。个人独授不受影响。'
          : inheritedFrom
            ? `本团队未单独配置，沿用「${inheritedFrom.name}」的模型池；加入模型后建立本团队独立池。`
            : '本团队及上级均未单独配置，沿用企业模型池；加入模型后建立本团队独立池。'
      }
      extra={
        <Button type="primary" icon={<Plus size={16} />} onClick={() => setPickerOpen(true)}>
          从企业模型池挑选
        </Button>
      }
    >
      <QueryState
        isLoading={catalogQuery.isLoading || grantsQuery.isLoading || teamsQuery.isLoading}
        error={catalogQuery.error ?? grantsQuery.error ?? teamsQuery.error}
        data={poolModels}
        isEmpty={(d) => d.length === 0}
        onRetry={() => {
          catalogQuery.refetch();
          grantsQuery.refetch();
          teamsQuery.refetch();
        }}
        emptyDescription="暂无可用模型，可从企业模型池挑选加入"
      >
        {(data) => (
          <DataTable<CatalogView>
            rowKey="id"
            dataSource={data}
            pagination={false}
            columns={modelColumns((record) => {
              const ownGrant = teamGrantsByCatalogId.get(record.id);
              if (!ownGrant) {
                return (
                  <Tag bordered={false}>
                    {inheritedFrom ? `继承自 ${inheritedFrom.name}` : '企业模型池'}
                  </Tag>
                );
              }
              return (
                <ConfirmActionButton
                  confirmTitle={
                    <RecordOverlayTitle icon={TriangleAlert} tone="danger">
                      从团队模型池移除？
                    </RecordOverlayTitle>
                  }
                  confirmContent={
                    <>
                      <p>
                        移除后，若本团队模型池变空，成员将继承上一级模型池。个人独立授权不受影响。
                      </p>
                      <FieldGrid
                        columns={1}
                        items={[
                          {
                            label: '团队',
                            value: teams.find((team) => team.id === teamId)?.name ?? teamId
                          },
                          { label: '模型', value: record.displayName || record.modelId }
                        ]}
                      />
                    </>
                  }
                  confirmLabel="确认移除"
                  onConfirm={() => handleRemove(record)}
                  size="small"
                  type="text"
                  danger
                  icon={<Trash2 size={14} />}
                  loading={deleteGrant.isPending}
                >
                  移除
                </ConfirmActionButton>
              );
            })}
          />
        )}
      </QueryState>

      <Modal
        title={<RecordOverlayTitle icon={Building2}>从企业模型池挑选模型</RecordOverlayTitle>}
        className="enterprise-foreground enterprise-model-picker"
        open={pickerOpen}
        onCancel={() => {
          setPickerOpen(false);
          setQuery('');
        }}
        footer={null}
        overlaySize="standard"
        destroyOnHidden
      >
        <UnifiedSearchInput value={query} onChange={setQuery} placeholder="搜索模型" />
        <QueryState
          isLoading={catalogQuery.isLoading}
          error={catalogQuery.error}
          data={candidates}
          isEmpty={(d) => d.length === 0}
          onRetry={() => catalogQuery.refetch()}
          emptyDescription={needle ? '没有匹配的模型' : '企业模型池中的模型已全部加入团队'}
        >
          {(data) => (
            <DataTable<CatalogView>
              rowKey="id"
              dataSource={data}
              pagination={{ pageSize: 8, hideOnSinglePage: true, showSizeChanger: false }}
              columns={modelColumns((record) => (
                <Button
                  size="small"
                  color="primary"
                  icon={<Plus size={14} />}
                  loading={createGrant.isPending}
                  onClick={() => handleAdd(record)}
                >
                  加入
                </Button>
              ))}
            />
          )}
        </QueryState>
      </Modal>
    </DetailSection>
  );
}

function PriceColumnTitle({
  value,
  onChange
}: {
  value: ModelPriceDisplayUnit;
  onChange: (value: ModelPriceDisplayUnit) => void;
}) {
  return (
    <Space size={8}>
      <span>单价</span>
      <Segmented<ModelPriceDisplayUnit>
        size="small"
        value={value}
        options={MODEL_PRICE_DISPLAY_OPTIONS}
        onChange={(next) => onChange(next as ModelPriceDisplayUnit)}
      />
    </Space>
  );
}
