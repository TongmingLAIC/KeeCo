import './HealthSettings.css';
import { useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { Select, StatusNotice, Switch } from '@keeco/components/basic';
import { getSessionGeneration, isSessionAttemptPending } from '@keeco/shared/api/session';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { formatFullDateTime } from '@keeco/shared/format';
import { healthUnit } from '@keeco/plugins/libraries/devices/health';
import { healthMetrics as metrics } from './HealthMetrics';
import { registerPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';
import {
  Action,
  Buttons,
  Fact,
  Facts,
  Note,
  type Value,
  type DeviceSettingsProps
} from '../../client/DeviceControls';

type Metric = keyof typeof metrics;
const periods = { today: '今天', yesterday: '昨天', week: '过去 7 天' };
type Period = keyof typeof periods;
function windowFor(period: Period) {
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(midnight);
  yesterday.setDate(midnight.getDate() - 1);
  return {
    startAt: (period === 'week'
      ? new Date(now.getTime() - 7 * 86400000)
      : period === 'yesterday'
        ? yesterday
        : midnight
    ).toISOString(),
    endAt: (period === 'yesterday' ? midnight : now).toISOString()
  };
}
type Reading = {
  time: ReturnType<typeof windowFor>;
  data: Value<'health.steps' | 'health.summary'>;
};

export function HealthSettings({
  actions,
  ...props
}: DeviceSettingsProps & { permissionDenied?: string }) {
  const available = (Object.keys(metrics) as Metric[]).filter((key) =>
    actions.includes(key === 'steps' ? 'health.steps' : 'health.summary')
  );
  if (!available.length) return null;
  return <HealthQuery {...props} available={available} />;
}

function HealthQuery({
  target,
  available,
  busy,
  generation,
  permissionDenied,
  invoke
}: Pick<DeviceSettingsProps, 'target' | 'busy' | 'generation' | 'invoke'> & {
  permissionDenied?: string;
  available: Metric[];
}) {
  const client = useQueryClient();
  const [metric, setMetric] = useState<Metric>(available[0]!);
  const [period, setPeriod] = useState<Period>('today');
  const [includeSources, setIncludeSources] = useState(false);
  const [result, setResult] = useState<Reading>();
  const [notice, setNotice] = useState<string>();
  const [pending, setPending] = useState(false);
  const [stopped, setStopped] = useState(false);
  const active = useRef<AbortController | null>(null);
  const { installationId, ownerId } = target;
  const locked = busy || pending || stopped;
  function clear() {
    setResult(undefined);
    setNotice(undefined);
  }
  useLayoutEffect(() => {
    const stop = () => {
      active.current?.abort();
      active.current = null;
    };
    const dispose = registerPluginDeactivation({ installationId }, async () => {
      stop();
      clear();
      setStopped(true);
      setPending(false);
      return () => setStopped(false);
    });
    // Health values are ephemeral. Do not put them in query state, navigation or history.
    const hide = () => {
      if (document.hidden) clear();
    };
    document.addEventListener('visibilitychange', hide);
    return () => {
      stop();
      dispose();
      document.removeEventListener('visibilitychange', hide);
    };
  }, [installationId]);

  async function read() {
    if (
      locked ||
      active.current ||
      isSessionAttemptPending() ||
      generation !== getSessionGeneration()
    )
      return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    clear();
    const current = () =>
      !controller.signal.aborted &&
      !isSessionAttemptPending() &&
      generation === getSessionGeneration() &&
      !document.hidden;
    try {
      const time = windowFor(period);
      const action = metric === 'steps' ? 'health.steps' : 'health.summary';
      const response = await invoke(
        action,
        {
          ...time,
          ...(metric === 'steps' ? {} : { kind: metric }),
          ...(includeSources ? { includeSources: true } : {})
        },
        controller.signal
      );
      if (!current()) return;
      if (response.status === 'cancelled') {
        setNotice(copy('已取消查询'));
        return;
      }
      const parsed = mobileDeviceValues[action].safeParse(response.data);
      if (
        response.status !== 'completed' ||
        !parsed.success ||
        parsed.data.unit !== healthUnit(metric) ||
        (!includeSources && (parsed.data.sources || parsed.data.sourcesTruncated))
      ) {
        setNotice(copy('无法核实本次查询结果。'));
        return;
      }
      setResult({ time, data: parsed.data });
    } catch (error) {
      if (!current()) return;
      if (error instanceof Error && error.cause === 'permission_denied' && permissionDenied) {
        setNotice(copy(permissionDenied));
      } else {
        setNotice(error instanceof Error ? error.message : copy('无法读取健康数据。'));
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending(false);
        void client.invalidateQueries({ queryKey: ['mobile-device', 'accesses', ownerId] });
      }
    }
  }

  return (
    <section className="mobile-plugin-members mobile-device-access mobile-personal-settings">
      <h3>{copy('仅在本机查看')}</h3>
      <Facts>
        <div>
          <span>{copy('指标')}</span>
          <Select<Metric>
            aria-label={copy('指标')}
            className="mobile-personal-input"
            virtual={false}
            disabled={locked}
            value={metric}
            options={available.map((value) => ({ value, label: copy(metrics[value].label) }))}
            onChange={(value) => {
              clear();
              setMetric(value);
            }}
          />
        </div>
        <div>
          <span>{copy('时间范围')}</span>
          <Select<Period>
            aria-label={copy('时间范围')}
            className="mobile-personal-input"
            virtual={false}
            disabled={locked}
            value={period}
            options={Object.entries(periods).map(([value, label]) => ({
              value,
              label: copy(label)
            }))}
            onChange={(value) => {
              clear();
              setPeriod(value);
            }}
          />
        </div>
        <div>
          <span>{copy('显示数据来源')}</span>
          <Switch
            className="mobile-health-switch"
            aria-label={copy('显示数据来源')}
            checked={includeSources}
            disabled={locked}
            onChange={(checked) => {
              clear();
              setIncludeSources(checked);
            }}
          />
        </div>
        <Buttons>
          <Action disabled={locked} onClick={() => void read()}>
            {pending ? '等待手机确认' : '查看汇总'}
          </Action>
          {result && (
            <Action secondary onClick={clear} disabled={pending}>
              {'清除显示'}
            </Action>
          )}
        </Buttons>
      </Facts>
      <Note>结果不发给会话或模型。记录不含读数和来源名称。</Note>
      {notice && <StatusNotice tone="warning">{notice}</StatusNotice>}
      {result && (
        <div role="status">
          <Facts title={copy('本次结果')}>
            <Fact label={metrics[metric].label}>
              {result.data.value === undefined
                ? copy('没有可见数据')
                : new Intl.NumberFormat(
                    undefined,
                    result.data.value > 0 && result.data.value < 0.01
                      ? { maximumSignificantDigits: 2 }
                      : { maximumFractionDigits: 2 }
                  ).format(result.data.value) +
                  ' ' +
                  copy(metrics[metric].unitLabel)}
            </Fact>
            <Fact label="开始时间">{formatFullDateTime(result.time.startAt)}</Fact>
            <Fact label="结束时间">{formatFullDateTime(result.time.endAt)}</Fact>
            {result.data.sources?.map((source) => (
              <Fact key={source} label="数据来源">
                <bdi dir="auto">{source}</bdi>
              </Fact>
            ))}
          </Facts>
          {result.data.value === undefined ? (
            <Note>没有可见数据无法说明是否已授权，也不能当作零。</Note>
          ) : includeSources && (!result.data.sources || result.data.sourcesTruncated) ? (
            <Note>系统未提供完整来源。</Note>
          ) : null}
        </div>
      )}
    </section>
  );
}
