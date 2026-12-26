import type { MouseEventHandler, ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { BookOpen, CheckCheck, Folder, Layers } from 'lucide-react';
import { Button, ListItemButton } from '@keeco/components/basic';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { marketRootPath } from '@keeco/shared/menu/marketRoutes';
import { peerHomePath } from '@keeco/shared/menu/homeDevice';
import nextIcon from '@keeco/shared/assets/mobile/chevronRight.svg';
import type { SessionComposerSurface } from '../session/SessionComposerAdapter';
import { MobileHomeActions } from './MobileHomeActions';

const projectShortcutHref = '/session?navigation=projects';
const shortcuts = [
  ['项目', projectShortcutHref, Layers],
  ['文件', applicationCatalog.files.href, Folder],
  ['知识', applicationCatalog.knowledge.href, BookOpen],
  ['能力中心', marketRootPath, null]
] as const;

export function MobileHomeTools({
  ready,
  deviceId,
  selecting,
  guard
}: {
  ready: boolean;
  deviceId?: string;
  selecting?: boolean;
  guard: MouseEventHandler<HTMLAnchorElement>;
}) {
  return (
    <div className="mobile-home-tools" inert={selecting}>
      <MobileHomeActions presentation="launch" ready={ready} deviceId={deviceId} />
      <nav className="mobile-home-shortcuts" aria-label={interfaceCopy('首页快捷入口')}>
        {shortcuts.map(([label, href, Icon]) => {
          const content = (
            <>
              <span>
                {Icon ? (
                  <Icon size={22} strokeWidth={1.8} aria-hidden />
                ) : (
                  <NavigationIcon name="capabilities" size={31} />
                )}
              </span>
              {interfaceCopy(label)}
            </>
          );
          if (deviceId && label !== '项目') {
            return (
              <span
                key={href}
                role="link"
                aria-disabled="true"
                title={interfaceCopy('仅在本机可用')}
              >
                {content}
              </span>
            );
          }
          return (
            <Link
              key={href}
              to={deviceId ? peerHomePath(deviceId, 'projects') : href}
              onClick={guard}
            >
              {content}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}

export function MobileRecents({
  waitingCount,
  confirmed,
  selecting,
  onSelect,
  actions,
  children
}: {
  waitingCount: number;
  confirmed?: boolean;
  selecting?: boolean;
  onSelect?: (() => void) | undefined;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [params, setParams] = useSearchParams();
  const grouped = params.get('homeView') === 'grouped';
  const waitingOnly = params.get('homeView') === 'waiting';
  function filter(waiting: boolean) {
    const next = new URLSearchParams(params);
    if (waiting) next.set('homeView', 'waiting');
    else next.delete('homeView');
    setParams(next, { replace: true });
  }
  return (
    <section className="mobile-home-recents" aria-label={interfaceCopy('最近会话')}>
      <header inert={selecting}>
        <h2>
          {waitingOnly || grouped ? (
            <Button type="text" inline onClick={() => filter(false)}>
              {interfaceCopy('最近会话')}
            </Button>
          ) : (
            interfaceCopy('最近会话')
          )}
        </h2>
        {(waitingCount > 0 || waitingOnly) && (
          <Button
            type="text"
            className="mobile-home-waiting"
            aria-pressed={waitingOnly}
            onClick={() => filter(!waitingOnly)}
          >
            <span>
              {interfaceCopy('等你确认')}
              <span>{waitingCount}</span>
            </span>
          </Button>
        )}
        {actions}
        {(waitingOnly || grouped || onSelect) && (
          <Button
            type="text"
            className="mobile-home-select"
            onClick={waitingOnly || grouped ? () => filter(false) : onSelect}
          >
            {interfaceCopy(waitingOnly || grouped ? '取消' : '多选')}
          </Button>
        )}
      </header>
      {children}
      {waitingOnly && confirmed && (
        <div className="mobile-home-confirmed" role="status">
          <CheckCheck size={22} aria-hidden />
          {interfaceCopy('已处理所有待确认的会话')}
          <Button mobileAction="secondary" onClick={() => filter(false)}>
            {interfaceCopy('查看全部会话')}
          </Button>
        </div>
      )}
    </section>
  );
}

const suggestions = [
  ['file-sheet', '检查发布清单', '找出彩排前还要确认的事项'],
  ['calendar', '安排发布会彩排', '创建日程并核对时间地点'],
  ['meeting-notes', '整理会议纪要', '提炼结论和负责人的行动项']
] as const;

export function NewConversation({
  surface
}: {
  surface: Pick<SessionComposerSurface, 'projectPicker' | 'ready' | 'preparePrompt' | 'value'>;
}) {
  return (
    <section className="mobile-new-conversation">
      {surface.projectPicker}
      <header>
        <h2>{interfaceCopy('今天想先做什么？')}</h2>
        <p>{interfaceCopy('选择一项任务，或从下方开始输入')}</p>
      </header>
      {suggestions.map(([icon, title, prompt]) => (
        <ListItemButton
          key={icon}
          variant="row"
          disabled={!surface.ready}
          onClick={() =>
            surface.preparePrompt(
              [surface.value, interfaceCopy(title), interfaceCopy(prompt)]
                .filter(Boolean)
                .join('\n')
            )
          }
        >
          <span>
            <SpectrumIcon name={icon} size={22} fitArtwork />
          </span>
          <span>
            <strong>{interfaceCopy(title)}</strong>
            <small>{interfaceCopy(prompt)}</small>
          </span>
          <img src={nextIcon} alt="" />
        </ListItemButton>
      ))}
    </section>
  );
}
