import type { CSSProperties } from 'react';
import { ProjectIcon } from './ProjectIcon';
import './NavigationIcon.css';

export type NavigationIconName =
  | 'about'
  | 'agents'
  | 'applications'
  | 'automation'
  | 'capabilities'
  | 'connected-materials'
  | 'console'
  | 'dark'
  | 'device'
  | 'download'
  | 'favorites'
  | 'help'
  | 'home'
  | 'kee'
  | 'knowledge'
  | 'light'
  | 'local-files'
  | 'mcp'
  | 'memory'
  | 'menu'
  | 'models'
  | 'notifications'
  | 'platform'
  | 'plugins'
  | 'projects'
  | 'resources'
  | 'search'
  | 'session-output'
  | 'settings'
  | 'shared-materials'
  | 'skills'
  | 'system'
  | 'templates'
  | 'workflows';

const assets = import.meta.glob<string>('./navigation/*.svg', {
  eager: true,
  import: 'default',
  query: '?url&no-inline'
});

export function NavigationIcon({
  name,
  active = false,
  collapsed = false,
  size = 24
}: {
  name: NavigationIconName;
  active?: boolean;
  collapsed?: boolean;
  size?: number;
}) {
  const project = name === 'projects';
  const activeState = name === 'home' && collapsed ? 'collapsed' : 'active';
  const style = {
    '--navigation-icon-size': `${size}px`,
    '--navigation-icon-default': project ? 'none' : `url("${assets[`./navigation/${name}.svg`]}")`,
    '--navigation-icon-active': project
      ? 'none'
      : `url("${assets[`./navigation/${name}-${activeState}.svg`]}")`
  } as CSSProperties;
  return (
    <span
      aria-hidden="true"
      className="keeco-navigation-icon"
      data-icon={name}
      data-active={active || undefined}
      data-state={active && activeState === 'collapsed' ? activeState : undefined}
      style={style}
    >
      {project && <ProjectIcon size={size} />}
    </span>
  );
}
