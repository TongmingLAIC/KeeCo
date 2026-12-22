import type { CSSProperties } from 'react';
import { Files } from 'lucide-react';
import { inlineMarkUrl } from '../productBrand';
import { ProjectIcon } from './ProjectIcon';
import './NavigationIcon.css';

export type NavigationIconName =
  | 'about'
  | 'account'
  | 'agents'
  | 'api-keys'
  | 'applications'
  | 'automation'
  | 'billing'
  | 'capabilities'
  | 'connected-materials'
  | 'console'
  | 'creator'
  | 'dark'
  | 'device'
  | 'download'
  | 'favorites'
  | 'files'
  | 'help'
  | 'home'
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
  | 'token-usage'
  | 'workflows'
  | 'workspace-sidebar';

const assets = import.meta.glob<string>('./navigation/*.svg', {
  eager: true,
  import: 'default',
  query: '?url&inline'
});

export function NavigationIcon({
  name,
  active = false,
  size = 24
}: {
  name: NavigationIconName;
  active?: boolean;
  size?: number;
}) {
  const inline = name === 'projects' || name === 'files';
  const mark = name === 'workspace-sidebar' ? inlineMarkUrl : undefined;
  const style = {
    '--navigation-icon-size': `${size}px`,
    '--navigation-icon-default': inline
      ? 'none'
      : `url("${mark ?? assets[`./navigation/${name}.svg`]}")`,
    '--navigation-icon-active': inline
      ? 'none'
      : `url("${mark ?? assets[`./navigation/${name}-active.svg`]}")`
  } as CSSProperties;
  return (
    <span
      aria-hidden="true"
      className="keeco-navigation-icon"
      data-icon={name}
      data-active={active || undefined}
      style={style}
    >
      {name === 'projects' && <ProjectIcon size={size} />}
      {name === 'files' && <Files size={size} />}
    </span>
  );
}
