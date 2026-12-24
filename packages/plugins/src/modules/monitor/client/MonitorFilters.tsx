import { pluginDialogSlots } from '@keeco/components/advanced/market/PluginWorkspaceDialog';
import { Button, Modal, Select, StatusNotice } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import type { MonitorDays } from './monitorApi';
import type { agentOptions } from './monitorFormat';
import type { Dimension } from './monitorMetrics';

export function monitorPeriod(days: MonitorDays) {
  return copy(days === 1 ? '近 1 天' : days === 7 ? '近 7 天' : '近 30 天');
}

interface FilterProps {
  days: MonitorDays;
  close(): void;
  range:
    | {
        agent: string | null;
        agents: ReturnType<typeof agentOptions>;
        apply(agent: string | null, days: MonitorDays): void;
      }
    | {
        dimension: Dimension;
        choices: { label: string; value: Dimension }[];
        apply(dimension: Dimension, days: MonitorDays): void;
      };
}

export function MonitorFilters({ days, range, close }: FilterProps) {
  const [period, setPeriod] = useState(days);
  const [agent, setAgent] = useState('agent' in range ? range.agent : null);
  const [dimension, setDimension] = useState<Dimension>(
    'dimension' in range ? range.dimension : 'period'
  );
  const comparison = 'dimension' in range;
  function apply() {
    if ('dimension' in range) range.apply(dimension, period);
    else range.apply(agent, period);
    close();
  }
  return (
    <Modal
      classNames={pluginDialogSlots}
      open
      overlaySize="compact"
      rootClassName="monitor-overlay"
      title={copy(comparison ? '对比维度' : '筛选任务')}
      onCancel={close}
      footer={
        <>
          <Button onClick={close}>{copy('取消')}</Button>
          <Button type="primary" onClick={apply}>
            {copy(comparison ? '应用对比' : '应用筛选')}
          </Button>
        </>
      }
    >
      <div className="monitor-filters">
        <p>
          {copy(comparison ? '选择任务的分组方式与统计范围。' : '只筛选当前账号可以读取的任务。')}
        </p>
        {'dimension' in range ? (
          <label>
            {copy('分组方式')}
            <Select
              aria-label={copy('分组方式')}
              value={dimension}
              options={range.choices}
              onChange={setDimension}
            />
          </label>
        ) : (
          <label>
            {copy('智能体')}
            <Select
              aria-label={copy('筛选智能体')}
              value={agent ?? ''}
              onChange={(value) => setAgent(value || null)}
              options={[
                { label: copy('全部智能体'), value: '' },
                ...(agent && !range.agents.has(agent)
                  ? [{ label: copy('所选智能体'), value: agent }]
                  : []),
                ...Array.from(range.agents, ([value, { label, count }]) => ({
                  value,
                  label: label + ' · ' + count
                }))
              ]}
            />
          </label>
        )}
        <label>
          {copy('统计范围')}
          <Select
            aria-label={copy('统计范围')}
            value={period}
            onChange={setPeriod}
            options={([1, 7, 30] as const).map((value) => ({ label: monitorPeriod(value), value }))}
          />
        </label>
        {!comparison && <p>{copy('可选近 1 天、7 天或 30 天')}</p>}
        {comparison ? (
          <StatusNotice tone="info">
            {copy('可以按时段、智能体、模型、工具、执行策略、上下文策略版本或成果分组。')}
          </StatusNotice>
        ) : (
          <Button
            presentation="inline-link"
            type="link"
            onClick={() => {
              setAgent(null);
              setPeriod(30);
            }}
          >
            {copy('查看近 30 天的全部任务')}
          </Button>
        )}
      </div>
    </Modal>
  );
}
