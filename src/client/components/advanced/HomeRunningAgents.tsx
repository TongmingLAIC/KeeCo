import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button } from '@keeco/components/basic';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Bot, ArrowUpRight, Info } from 'lucide-react';
import {
  externalAgentNames,
  type RunningAgentGroup,
  type RunningAgentsSnapshot
} from '@keeco/contracts';
import { PickerPopover } from '@keeco/components/basic/PickerPopover';
import { apiCommand } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { externalAgentIcons } from '../../shared/assets/logos/coding-agents';
import './HomeRunningAgents.css';

function RunningAgent({ agent, inline = false }: { agent: RunningAgentGroup; inline?: boolean }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const keyboard = useRef(false);
  const firstLink = useRef<HTMLAnchorElement | HTMLButtonElement>(null);
  const navigate = useNavigate();
  const [opening, setOpening] = useState<string>();
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  const first = (node: HTMLAnchorElement | HTMLButtonElement | null) => {
    firstLink.current = node;
    if (node && keyboard.current && open) {
      node.focus();
      keyboard.current = false;
    }
  };
  async function openNative(nativeRef: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setOpening(nativeRef);
    setError('');
    try {
      const result = await apiCommand<{ sessionId: string }>('/api/v1/running-agents/open', {
        provider: agent.key,
        nativeRef
      });
      close();
      navigate(`/session/${encodeURIComponent(result.sessionId)}`);
    } catch {
      setError(interfaceCopy('会话打开失败，请重试'));
    } finally {
      inFlight.current = false;
      setOpening(undefined);
    }
  }
  useEffect(() => {
    if (!open || !keyboard.current) return;
    const frame = requestAnimationFrame(() => firstLink.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const close = () => {
    setOpen(false);
    keyboard.current = false;
  };
  const content = (
    <div
      className="home-agent-popover"
      role={inline ? 'group' : 'dialog'}
      aria-label={interfaceCopy('{{name}}的执行任务', { name: agent.name })}
      onKeyDown={(event) => {
        if (!inline && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
          trigger.current?.focus();
        }
      }}
    >
      <div className="home-agent-popover-heading">
        <strong>{agent.name}</strong>
        <span>{interfaceCopy('{{count}} 项任务', { count: agent.taskCount })}</span>
      </div>
      {error && (
        <StatusNotice as="p" tone="error" className="home-agent-scope" role="alert">
          {error}
        </StatusNotice>
      )}
      <ul className="home-agent-session-list">
        {agent.sessions.map((session, index) => (
          <li key={session.sessionId ?? session.nativeRef}>
            {session.sessionId ? (
              <Link
                ref={index === 0 ? first : undefined}
                to={`/session/${encodeURIComponent(session.sessionId)}`}
                onClick={close}
              >
                <span>{session.title}</span>
                {session.taskCount > 1 && (
                  <span className="home-agent-session-count">
                    {interfaceCopy('{{count}} 项任务', { count: session.taskCount })}
                  </span>
                )}
                <ArrowUpRight className="home-agent-navigation-icon" size={14} aria-hidden />
              </Link>
            ) : (
              <Button
                ref={index === 0 ? first : undefined}
                htmlType="button"
                aria-busy={opening === session.nativeRef}
                aria-disabled={!!opening}
                onClick={() => void openNative(session.nativeRef!)}
              >
                <span>{session.title}</span>
                <span className="home-agent-session-count">
                  {interfaceCopy(opening === session.nativeRef ? '正在打开…' : '原应用')}
                </span>
                <ArrowUpRight className="home-agent-navigation-icon" size={14} aria-hidden />
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
  if (inline) return content;
  return (
    <PickerPopover
      open={open}
      onOpenChange={setOpen}
      trigger={['hover', 'click']}
      mouseEnterDelay={0.15}
      mouseLeaveDelay={0.2}
      placement="bottomLeft"
      afterOpenChange={(visible) => {
        if (visible && keyboard.current) firstLink.current?.focus();
      }}
      content={content}
    >
      <Button
        ref={trigger}
        htmlType="button"
        className="home-agent-tile"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={interfaceCopy('{{name}}，{{count}} 项执行任务', {
          name: agent.name,
          count: agent.taskCount
        })}
        onKeyDown={(event) => {
          if (['Enter', ' ', 'ArrowDown'].includes(event.key)) {
            keyboard.current = true;
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              if (open) {
                firstLink.current?.focus();
                keyboard.current = false;
              } else setOpen(true);
            }
          }
          if (event.key === 'Escape') close();
        }}
      >
        <span className="home-agent-avatar">
          {agent.key === 'keeco' ? (
            <Bot size={30} aria-hidden />
          ) : (
            <img src={externalAgentIcons[agent.key]} alt="" />
          )}
          <span className="home-agent-count" aria-hidden>
            {agent.taskCount}
          </span>
        </span>
        <span className="home-agent-name">{agent.name}</span>
      </Button>
    </PickerPopover>
  );
}
export function HomeRunningAgents({
  agents,
  inline = false,
  maxSessions
}: {
  agents: RunningAgentGroup[];
  inline?: boolean;
  maxSessions?: number;
}) {
  let remaining = maxSessions ?? Infinity;
  const visibleAgents = agents.flatMap((agent) => {
    if (remaining <= 0) return [];
    const sessions = agent.sessions.slice(0, remaining);
    remaining -= sessions.length;
    return sessions.length ? [{ ...agent, sessions }] : [];
  });
  return (
    <div className={inline ? 'home-agent-records' : 'home-agent-grid'}>
      {(maxSessions === undefined ? agents : visibleAgents).map((agent) => (
        <RunningAgent key={agent.key} agent={agent} inline={inline} />
      ))}
    </div>
  );
}

export function HomeRunningAgentScope({
  originalApps
}: {
  originalApps: RunningAgentsSnapshot['originalApps'];
}) {
  const [open, setOpen] = useState(false);
  if (!originalApps.length) return null;
  return (
    <PickerPopover
      open={open}
      onOpenChange={setOpen}
      trigger={['hover', 'focus', 'click']}
      placement="bottomRight"
      content={
        <div className="home-agent-popover">
          {originalApps.map((app) => (
            <StatusNotice as="p" tone="warning" key={app.provider} className="home-agent-scope">
              {externalAgentNames[app.provider]} ·{' '}
              {interfaceCopy(
                app.state === 'ready'
                  ? app.coverage === 'connected-instance'
                    ? '已连接实例'
                    : '已连接'
                  : app.state === 'unsupported'
                    ? '暂不支持实时状态'
                    : '实时状态未连接'
              )}
            </StatusNotice>
          ))}
        </div>
      }
    >
      <Button
        htmlType="button"
        className="home-agent-scope-button"
        aria-label={interfaceCopy('智能体状态来源')}
        aria-expanded={open}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false);
        }}
      >
        <Info size={15} aria-hidden />
      </Button>
    </PickerPopover>
  );
}
