import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useSurfaceSignal } from '@keeco/shared/pluginUI/index';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, GripVertical, ListOrdered, Coins, X } from 'lucide-react';
import {
  Button,
  ChoiceCard,
  ContentState,
  FormActions,
  IconButton,
  InputNumber,
  Radio,
  Select
} from '@keeco/components/basic';
import {
  modelRoutingSettingsSchema,
  type ModelRoutingSettings as Settings
} from '@keeco/contracts';
import { apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  modelRoutingSettingsKey,
  modelRoutingSettingsPath,
  useModelRoutingSettings,
  type ModelRoutingView
} from './routingSettings';
import './modelRouting.css';

const decisionUses = [
  ['source', '资料来源预选', '根据当前输入判断是否需要查找历史会话或知识库。'],
  ['capabilities', '工具与技能筛选', '发送当前请求及候选工具和技能的摘要。'],
  ['context', '上下文与记忆筛选', '仅发送当前请求和已授权的可选记忆片段，不含完整会话。'],
  ['workflow', '工作流意图分支', '可能发送工作流节点文本和候选意图名称。'],
  ['delegation', '多 Agent 分工', '发送当前任务的分工请求。']
] as const;
type DecisionUse = (typeof decisionUses)[number][0];

function binding(settings: Settings, use: DecisionUse) {
  return use === 'source' ? settings.readSourceModel : settings.strategyModels?.[use];
}

type SettingsProps = {
  subjectId?: string;
  inactive?: boolean;
};

export function ModelRoutingSettings(props: SettingsProps) {
  return <RoutingForm key={props.subjectId} {...props} />;
}

function RoutingForm({ subjectId, inactive = false }: SettingsProps) {
  const signal = useSurfaceSignal();
  const key = modelRoutingSettingsKey(subjectId);
  const client = useQueryClient();
  const query = useModelRoutingSettings(subjectId);
  const [draft, setDraft] = useState<Settings>();
  const [saved, setSaved] = useState(false);
  const [drag, setDrag] = useState<{ source: string; target: string }>();
  const save = useMutation({
    mutationFn: (input: Settings) =>
      apiCommand<ModelRoutingView>(
        modelRoutingSettingsPath,
        modelRoutingSettingsSchema.parse(input),
        {
          signal
        }
      ),
    onSuccess: (view) => {
      if (signal?.aborted) return;
      client.setQueryData(key, view);
      client.setQueryData([...key, 'choice'], {
        settings: { mode: view.settings.mode, candidates: view.settings.candidates },
        defaultKey: view.defaultKey,
        models: view.models.map(({ value, missingFeatures }) => ({ value, missingFeatures }))
      });
      setDraft(undefined);
      setSaved(true);
    }
  });
  const current = draft ?? query.data?.settings;
  if (!current || !query.data)
    return query.isError ? (
      <LoadFailure title={copy('模型路由读取失败')} onRetry={query.refetch} />
    ) : (
      <ContentState busy title={copy('正在加载模型')} />
    );
  const { models, defaultKey, decisionModels = [], settings } = query.data;
  const decisionOptions = decisionModels.map(({ value, label, provider }) => {
    const duplicate = decisionModels.some(
      (item) => item.value !== value && item.label === label && item.provider === provider
    );
    return { value, label: [label, provider, duplicate && value].filter(Boolean).join(' · ') };
  });
  const model = (id: string) => models.find((item) => item.value === id);
  const label = (id: string) => model(id)?.label ?? copy('模型已失效');
  const strategy = current.strategy ?? (query.data.settings.revision ? 'cost' : undefined);
  const active = current.mode !== 'off';
  const ids = current.candidates;
  const update = (patch: Partial<Settings>) => {
    setDraft({
      ...current,
      ...(strategy && !('readSourceModel' in patch || 'strategyModels' in patch)
        ? { strategy }
        : {}),
      ...patch
    });
    save.reset();
    setSaved(false);
  };
  const setBinding = (use: DecisionUse, value: string) => {
    if (use === 'source') return update({ readSourceModel: value || undefined });
    const strategyModels = { ...current.strategyModels };
    if (value) strategyModels[use] = value;
    else delete strategyModels[use];
    update({ strategyModels: Object.keys(strategyModels).length ? strategyModels : undefined });
  };
  const move = (id: string, target: number) => {
    const from = ids.indexOf(id);
    if (from < 0 || target < 0 || target >= ids.length || from === target) return;
    const next = [...ids];
    next.splice(from, 1);
    next.splice(target, 0, id);
    update({ candidates: next });
  };
  const targetAt = (x: number, y: number) =>
    document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-routing-key]')?.dataset.routingKey;
  const source = (m: ModelRoutingView['models'][number]) =>
    [m.modelOrigin === 'cloud-enterprise' ? copy('企业提供') : '', m.provider]
      .filter(Boolean)
      .join(' · ');
  const options = models
    .filter((m) => !ids.includes(m.value))
    .map((m) => {
      const name = [m.label, source(m)].filter(Boolean).join(' · ');
      const duplicate = models.some(
        (other) => other.value !== m.value && other.label === m.label && source(other) === source(m)
      );
      return { value: m.value, label: duplicate ? name + ' · ' + m.value : name };
    });
  const decisionOnly =
    decisionUses.some(([use]) => binding(current, use) !== binding(settings, use)) &&
    current.mode === settings.mode &&
    current.strategy === settings.strategy &&
    current.minimumSavingsRatio === settings.minimumSavingsRatio &&
    current.candidates.length === settings.candidates.length &&
    current.candidates.every((id, index) => id === settings.candidates[index]);
  const issue =
    !active || decisionOnly
      ? undefined
      : !defaultKey
        ? '请先在默认模型中选择可用模型。'
        : !strategy
          ? '请选择路由策略。'
          : !ids.length
            ? '请添加至少一个候选模型。'
            : undefined;
  return (
    <section className="model-routing" aria-label={copy('模型路由')}>
      <header>
        <h2>{copy('自动路由')}</h2>
        <p>{copy('会话指定模型时始终使用该模型。选择自动时，按这里的设置执行。')}</p>
        {inactive && (
          <StatusNotice as="p" tone="info" role="status">
            {copy('自动路由插件已停用。路由设置将在启用后生效。')}
          </StatusNotice>
        )}
      </header>
      <div className="model-routing-block">
        <h3>{copy('工作模式')}</h3>
        <Radio.Group
          aria-label={copy('工作模式')}
          value={current.mode}
          disabled={save.isPending}
          onChange={(e) => update({ mode: e.target.value })}
          className="model-routing-modes"
        >
          <ChoiceCard value="off" label={copy('关闭')} description={copy('始终使用默认模型。')} />
          <ChoiceCard
            value="observe"
            label={copy('仅观察')}
            description={copy('记录建议，实际使用默认模型。')}
          />
          <ChoiceCard
            value="auto"
            label={copy('自动')}
            description={copy('使用策略选出的模型。')}
          />
        </Radio.Group>
        <p>
          {copy('默认模型')} · <strong>{defaultKey ? label(defaultKey) : copy('尚未设置')}</strong>
        </p>
      </div>
      {active && (
        <>
          <div className="model-routing-block">
            <h3>{copy('路由策略')}</h3>
            <Radio.Group
              aria-label={copy('路由策略')}
              value={strategy}
              disabled={save.isPending}
              onChange={(e) => update({ strategy: e.target.value })}
              className="model-routing-strategies"
            >
              <ChoiceCard
                value="priority"
                icon={<ListOrdered size={18} />}
                label={copy('按我的顺序')}
                description={copy('从上到下选第一个符合条件的模型。没有合适候选时沿用默认模型。')}
              />
              <ChoiceCard
                value="cost"
                icon={<Coins size={18} />}
                label={copy('按预计费用')}
                description={copy(
                  '比较同币种的已知报价。预计节省超过阈值才切换，否则沿用默认模型。'
                )}
              />
            </Radio.Group>
            {strategy === 'cost' && (
              <label className="model-routing-threshold">
                {copy('节省阈值')}
                <InputNumber
                  aria-label={copy('节省阈值')}
                  disabled={save.isPending}
                  min={0}
                  max={100}
                  value={Number((current.minimumSavingsRatio * 100).toFixed(5))}
                  onChange={(n) => {
                    if (typeof n === 'number') update({ minimumSavingsRatio: n / 100 });
                  }}
                />{' '}
                %
              </label>
            )}
          </div>
          <div className="model-routing-block">
            <h3>{copy('候选模型')}</h3>
            <p>
              {copy(
                strategy === 'priority'
                  ? '拖动手柄或使用上下箭头调整优先级。'
                  : '只在所选候选和默认模型之间比较。'
              )}
            </p>
            <Select
              showSearch
              optionFilterProp="label"
              aria-label={copy('候选模型')}
              placeholder={copy('搜索并添加模型')}
              value={null}
              options={options}
              disabled={save.isPending || ids.length >= 32}
              onChange={(id: string) => update({ candidates: [...ids, id] })}
              notFoundContent={copy('没有可添加的模型')}
            />
            {ids.length > 0 && (
              <ol className="model-routing-list">
                {ids.map((id, i) => {
                  const item = model(id);
                  return (
                    <li
                      key={id}
                      data-routing-key={id}
                      data-drop={(drag?.target === id && drag.source !== id) || undefined}
                    >
                      {strategy === 'priority' && (
                        <>
                          <IconButton
                            type="text"
                            className="model-routing-grip"
                            label={copy('拖动调整顺序')}
                            disabled={save.isPending || ids.length < 2}
                            icon={<GripVertical size={17} />}
                            onPointerDown={(e) => {
                              if (!e.isPrimary || e.button !== 0) return;
                              e.currentTarget.setPointerCapture(e.pointerId);
                              setDrag({ source: id, target: id });
                            }}
                            onPointerMove={(e) => {
                              if (drag?.source === id) {
                                const target = targetAt(e.clientX, e.clientY);
                                if (target && target !== drag.target)
                                  setDrag({ source: id, target });
                              }
                            }}
                            onPointerUp={(e) => {
                              if (drag?.source === id) {
                                const target = targetAt(e.clientX, e.clientY);
                                if (target) move(id, ids.indexOf(target));
                                setDrag(undefined);
                              }
                            }}
                            onLostPointerCapture={() => setDrag(undefined)}
                            onPointerCancel={() => setDrag(undefined)}
                            onKeyDown={(e) => {
                              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                                e.preventDefault();
                                move(id, i + (e.key === 'ArrowUp' ? -1 : 1));
                              }
                            }}
                          />
                          <span className="model-routing-rank">{i + 1}</span>
                        </>
                      )}
                      <div className="model-routing-name">
                        <strong>{item ? label(id) : copy('模型已失效')}</strong>
                        <small>
                          {item
                            ? [
                                source(item),
                                item.missingFeatures?.length &&
                                  copy('缺少默认模型能力，路由会跳过：{{features}}', {
                                    features: item.missingFeatures.join(' / ')
                                  }),
                                strategy === 'cost' &&
                                  !item.comparablePrice &&
                                  copy('缺少可比较报价，将沿用有报价的模型或默认模型。'),
                                !item.capacityKnown &&
                                  id !== defaultKey &&
                                  copy(
                                    strategy === 'cost'
                                      ? '缺少容量数据，费用路由会跳过此候选。'
                                      : '容量未公布，执行时检查已知限制。'
                                  )
                              ]
                                .filter(Boolean)
                                .join(' · ')
                            : copy('路由会自动跳过此候选。')}
                        </small>
                      </div>
                      <div className="model-routing-actions">
                        {strategy === 'priority' && (
                          <>
                            <IconButton
                              type="text"
                              label={copy('上移')}
                              disabled={save.isPending || i === 0}
                              icon={<ArrowUp size={15} />}
                              onClick={() => move(id, i - 1)}
                            />
                            <IconButton
                              type="text"
                              label={copy('下移')}
                              disabled={save.isPending || i === ids.length - 1}
                              icon={<ArrowDown size={15} />}
                              onClick={() => move(id, i + 1)}
                            />
                          </>
                        )}
                        <IconButton
                          type="text"
                          label={copy('移除')}
                          disabled={save.isPending}
                          icon={<X size={16} />}
                          onClick={() => update({ candidates: ids.filter((key) => key !== id) })}
                        />
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </>
      )}
      {(query.data.decisionModels || decisionUses.some(([use]) => binding(settings, use))) && (
        <div className="model-routing-block">
          <h3>{copy('System One 决策模型')}</h3>
          <p>{copy('各用途默认关闭。选择模型并保存后，KeeCo 会按需将当前输入发送给所选服务。')}</p>
          <p>
            {copy(
              '决策模型独立于会话模型和自动路由。在插件中心停用 System One 后，以下用途均停止调用。'
            )}
          </p>
          {!decisionOptions.length && <p>{copy('暂无可用的 Jev 模型。')}</p>}
          {decisionUses.map(([use, title, description]) => {
            const id = binding(current, use);
            const missing = id && !decisionOptions.some((option) => option.value === id);
            return (
              <div className="model-routing-decision" key={use}>
                <div className="model-routing-name">
                  <strong>{copy(title)}</strong>
                  <small>{copy(description)}</small>
                  {missing && (
                    <StatusNotice as="p" tone="info" role="status">
                      {copy('已选模型不可用，请更换模型或关闭此项后保存。')}
                    </StatusNotice>
                  )}
                </div>
                <Select
                  showSearch
                  optionFilterProp="label"
                  aria-label={copy('{{name}}模型', { name: copy(title) })}
                  value={id ?? ''}
                  disabled={save.isPending || (!id && !decisionOptions.length)}
                  options={[
                    { value: '', label: copy(use === 'source' ? '关闭预选' : '关闭') },
                    ...(missing
                      ? [{ value: id, label: copy('已选模型不可用'), disabled: true }]
                      : []),
                    ...decisionOptions
                  ]}
                  onChange={(value: string) => setBinding(use, value)}
                />
              </div>
            );
          })}
        </div>
      )}
      {issue && (
        <StatusNotice as="p" tone="info" role="status">
          {copy(issue)}
        </StatusNotice>
      )}
      {save.isError && (
        <StatusNotice as="p" tone="error" role="alert">
          {copy('保存失败，设置或授权可能已变化。草稿已保留。')}
        </StatusNotice>
      )}
      <FormActions className="model-routing-save-actions">
        {saved && (
          <StatusNotice as="span" tone="success" role="status">
            {copy('已保存')}
          </StatusNotice>
        )}
        {draft && (
          <Button
            type="text"
            disabled={save.isPending}
            onClick={() => {
              setDraft(undefined);
              save.reset();
              void query.refetch();
            }}
          >
            {copy('放弃修改并刷新')}
          </Button>
        )}
        <Button
          type="primary"
          loading={save.isPending}
          disabled={!draft || Boolean(issue)}
          onClick={() => save.mutate(current)}
        >
          {copy('保存')}
        </Button>
      </FormActions>
    </section>
  );
}
