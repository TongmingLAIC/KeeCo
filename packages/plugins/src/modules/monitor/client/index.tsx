import type { Plugin } from '@keeco/cordis';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { Activity, ArrowUpRight, EyeOff, MessageSquare, ShieldCheck } from 'lucide-react';
import { monitorPackage, monitorProjection } from '../public.js';
import './index.css';

export { monitorProjection };

function MonitorSurface() {
  const { user, status } = useAuth();
  const owner = authSubjectId(user);
  if (status !== 'authenticated' || !owner) return null;
  return (
    <SlotOutlet
      name="plugin.settings"
      entryKey="monitor"
      bundledPluginKey={monitorProjection.key}
      owner={{ scopeKey: JSON.stringify([authSubjectKind(user), owner, user?.tenantId]) }}
      fallback={<p role="status">{copy('插件已停用或暂不可用')}</p>}
    />
  );
}

function InactiveTrajectory() {
  const [params] = useSearchParams();
  if (!params.get('runId') || !params.get('sessionId')) return null;
  return (
    <StatusNotice role="status">{copy('启用 KeeCo Monitor 后可查看任务的执行轨迹。')}</StatusNotice>
  );
}

function MonitorGuide({ active }: { active: boolean }) {
  const location = useLocation();
  const [params] = useSearchParams();
  const to = capabilityHref(params, { panel: null, plugin: monitorPackage }, '/market/plugins');
  return (
    <section className="monitor-guide">
      <header>
        <h2>{copy('使用方法')}</h2>
        {active && (
          <Link to={to} state={location.state}>
            <ArrowUpRight size={16} aria-hidden />
            {copy('打开监测')}
          </Link>
        )}
      </header>
      {(
        [
          [
            MessageSquare,
            copy('从回复进入'),
            copy('在助手回复下选择「更多操作 → 查看执行过程」，直接定位这条回复。')
          ],
          [
            Activity,
            copy('浏览任务'),
            copy('按近 1 天、7 天或 30 天查看自己的任务。加载更早的记录时，自动刷新会暂停。')
          ],
          [
            ShieldCheck,
            copy('数据范围'),
            copy(
              '任务概览仅统计你可读取的本人任务。完整记录不可用时，回复入口只展示会话中可见的事件。查看费用需要本人用量权限。'
            )
          ],
          [
            EyeOff,
            copy('隐私保护'),
            copy('时间线不显示提示词、模型推理正文和工具参数。停用后面板关闭，原有记录保留。')
          ]
        ] as const
      ).map(([Icon, label, body]) => (
        <div key={label}>
          <Icon size={20} aria-hidden />
          <div>
            <strong>{label}</strong>
            <p>{body}</p>
          </div>
        </div>
      ))}
    </section>
  );
}

export const monitorCatalogDetail: CatalogDetailProvider = ({ pkg, active, management }) => {
  if (pkg.packageKey !== monitorPackage) return;
  if (active && !management) return { runtimeView: <MonitorSurface /> };
  return {
    ...(active && { runtimeView: <MonitorSurface /> }),
    body: (
      <>
        {!active && <InactiveTrajectory />}
        <MonitorGuide active={active} />
      </>
    )
  };
};

export function createMonitorUIPlugin(): Plugin.Object {
  return {
    name: 'keeco-monitor-ui',
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.register(
        { name: 'plugin.settings', key: 'monitor' },
        async () => (await import('./MonitorPanel')).default
      );
    }
  };
}
