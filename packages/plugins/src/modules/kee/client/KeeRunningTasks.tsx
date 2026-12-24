import { useId } from 'react';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { formatFullDateTime } from '@keeco/shared/format';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  HomeRunningAgents,
  HomeRunningAgentScope
} from '@keeco/components/advanced/HomeRunningAgents';
import type { useRunningAgents } from '@keeco/shared/hooks/useRunningAgents';
import './KeeRunningTasks.css';

export default function KeeRunningTasks({
  running,
  count
}: {
  running: ReturnType<typeof useRunningAgents>;
  count: number;
}) {
  useInterfaceLanguage();
  const heading = useId();
  const snapshot = !running.isError ? running.data : undefined;

  return (
    <section className="kee-running-tasks" aria-labelledby={heading}>
      <div className="kee-running-tasks-header">
        <h2 id={heading}>{copy('正在运行')}</h2>
        <span className="kee-running-tasks-summary" role="status">
          {count > 0 && copy('{{count}} 项任务正在运行', { count })}
        </span>
        {snapshot && (
          // The panel refreshes every few seconds; the snapshot's read time is the
          // only anchor for how current "正在运行" is.
          <time className="kee-running-tasks-observed" dateTime={snapshot.observedAt}>
            {copy('更新于 {{time}}', { time: formatFullDateTime(snapshot.observedAt) })}
          </time>
        )}
        {snapshot && <HomeRunningAgentScope originalApps={snapshot.originalApps} />}
      </div>
      {running.isError ? (
        <LoadFailure
          title={copy('执行状态读取失败')}
          onRetry={running.refetch}
          isFetching={running.isFetching}
        />
      ) : running.isPending ? (
        <p role="status" className="kee-running-tasks-state">
          {copy('正在读取执行状态')}
        </p>
      ) : snapshot?.agents.length ? (
        <HomeRunningAgents agents={snapshot.agents} inline />
      ) : (
        <p className="kee-running-tasks-state">{copy('暂无正在运行的任务')}</p>
      )}
    </section>
  );
}
