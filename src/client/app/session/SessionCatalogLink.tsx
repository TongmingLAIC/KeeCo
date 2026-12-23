import type { ReactNode } from 'react';
import { Link, useInRouterContext, useLocation } from 'react-router-dom';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  bundledCatalogDisplay,
  catalogKey,
  catalogPackageName
} from '@keeco/shared/pluginUI/catalogDisplay';
import { useRemoteSession } from './SessionAccess';

function catalogLabel({ pathname, searchParams }: URL, language: string) {
  if (pathname === '/market/agents') return copy('智能体详情', {}, language);
  if (pathname === '/market/mcp') return copy('MCP 服务详情', {}, language);
  if (pathname === '/market/skills' || searchParams.get('panel') === 'skill')
    return copy('技能详情', {}, language);
  const key = searchParams.get('plugin') ?? '';
  const display = bundledCatalogDisplay(catalogKey(key.replace(/^@keeco\/plugins\//, '')));
  const name = display?.displayName ?? catalogPackageName(key) ?? display?.fallbackName;
  return name
    ? copy('{{v0}} · 插件详情', { v0: copy(name, {}, language) }, language)
    : copy('插件详情', {}, language);
}

function MarketLink({ href, children }: { href: string; children: ReactNode }) {
  const location = useLocation();
  return (
    <Link to={href} state={marketDetailOrigin(location)}>
      {children}
    </Link>
  );
}

export function SessionCatalogLink({ target, children }: { target: URL; children?: ReactNode }) {
  const language = useInterfaceLanguage();
  const remote = useRemoteSession();
  const routed = useInRouterContext();
  const href = target.pathname + target.search;
  const label = !children || children === href ? catalogLabel(target, language) : children;
  if (remote) return label;
  return routed ? <MarketLink href={href}>{label}</MarketLink> : <a href={href}>{label}</a>;
}
