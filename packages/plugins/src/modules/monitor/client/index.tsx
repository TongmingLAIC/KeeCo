import { SessionEntry } from '@keeco/components/advanced/market/PluginSessionWorkspace';
import type { Plugin } from '@keeco/cordis';
import { Button } from '@keeco/components/basic';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { Link, useLocation, useSearchParams, useNavigate } from 'react-router-dom';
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

function MonitorAccess() {
  const [params] = useSearchParams();
  return (
    <SessionEntry
      title={copy('当前账号')}
      subtitle={copy('展示当前账号有权查看的任务和调用记录。')}
      action={copy('插件设置')}
      to={capabilityHref(params, { panel: 'settings' }, '/market/plugins')}
    />
  );
}
function OpenMonitor() {
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  return (
    <Button
      type="primary"
      onClick={() =>
        navigate(
          capabilityHref(
            params,
            { panel: null, calls: null, monitorView: null, plugin: monitorPackage },
            '/market/plugins'
          ),
          { state: location.state }
        )
      }
    >
      {copy('打开 Monitor')}
    </Button>
  );
}

function MonitorGuide({ active, management }: { active: boolean; management: boolean }) {
  const location = useLocation();
  const [params] = useSearchParams();
  const to = (monitorView: string | null) =>
    capabilityHref(
      params,
      { panel: null, calls: null, monitorView, plugin: monitorPackage },
      '/market/plugins'
    );
  return (
    <section className="monitor-guide">
      <h2>{copy('监测视图')}</h2>
      <nav aria-label={copy('监测视图')} className="monitor-guide-cards">
        {(
          [
            [
              Activity,
              '任务概览',
              '按近 1 天、7 天或 30 天查看自己的任务。加载更早的记录时，自动刷新会暂停。',
              null
            ],
            [EyeOff, '效率诊断', '定位失败步骤并查看重试原因。', 'diagnostics'],
            [ShieldCheck, '对比趋势', '按时段、模型、智能体或工具比较执行表现。', 'comparison']
          ] as const
        ).map(([Icon, title, body, view]) => {
          const content = (
            <>
              <strong>
                <Icon size={18} aria-hidden />
                {copy(title)}
              </strong>
              <p>{copy(body)}</p>
            </>
          );
          return active ? (
            <Link to={to(view)} key={title} state={location.state}>
              {content}
            </Link>
          ) : (
            <div key={title}>{content}</div>
          );
        })}
      </nav>
      {(!active || management) && <h2>{copy('连接与授权')}</h2>}
      <div className="monitor-guide-auth">
        <ShieldCheck size={20} aria-hidden />
        <div>
          <strong>{copy('当前账号')}</strong>
          <p>
            {copy(
              '任务概览仅统计你可读取的本人任务。完整记录不可用时，回复入口只展示会话中可见的事件。查看费用需要本人用量权限。'
            )}
          </p>
        </div>
        {active && management && (
          <Link
            to={capabilityHref(params, { panel: 'settings' }, '/market/plugins')}
            state={location.state}
          >
            {copy('插件设置')} <ArrowUpRight size={16} aria-hidden />
          </Link>
        )}
      </div>
      <h2>{copy('使用方法')}</h2>
      {(
        [
          [
            MessageSquare,
            copy('从回复进入'),
            copy('在助手回复下选择「更多操作 → 查看执行过程」，直接定位这条回复。')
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

export const monitorCatalogDetail: CatalogDetailProvider = ({
  pkg,
  active,
  management,
  search
}) => {
  if (pkg.packageKey !== monitorPackage) return;
  const details =
    search?.get('monitorView') === 'about' && !search.has('runId') && !search.has('itemId');
  if (active && !management && !details) return { runtimeView: <MonitorSurface /> };
  return {
    ...(!management && {
      overview: {
        summary: copy('追踪任务耗时、模型调用和工具执行结果。'),
        featureLinks: [null, 'model', 'tool'].map((calls) =>
          capabilityHref(
            search ?? new URLSearchParams(),
            { plugin: monitorPackage, panel: null, monitorView: null, calls },
            '/market/plugins'
          )
        )
      },
      ...(active && { accounts: <MonitorAccess /> })
    }),
    ...(active && { primaryAction: <OpenMonitor /> }),
    ...(active && management && { runtimeView: <MonitorSurface /> }),
    body: (
      <>
        {!active && <InactiveTrajectory />}
        <MonitorGuide active={active} management={management} />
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
