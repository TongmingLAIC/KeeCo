import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ContentState, IconButton } from '../../basic';
import { useMobilePageChrome } from '../../mobile/MobileShell';
import { ChevronLeft, Undo2 } from 'lucide-react';
import { useLocation, useNavigate, type Location } from 'react-router-dom';
import { useRouteReturn } from '@keeco/shared/hooks/useRouteReturn';
import './MarketDetailBack.css';
import { WindowToolbar } from '../WindowToolbar';

function originLabel(path: string, search?: string) {
  if (path.startsWith('/session/')) return interfaceCopy('返回会话');
  if (path === '/settings/capabilities/plugins') return interfaceCopy('返回插件设置');
  if (path === '/settings/device-data') return interfaceCopy('返回手机数据');
  if (path === '/market/plugins') {
    const params = new URLSearchParams(search);
    if (params.has('plugin'))
      return interfaceCopy(params.has('panel') ? '返回上一详情' : '返回插件详情');
  }
  if (path.endsWith('/detail') || ['/market/skill', '/market/plugin'].includes(path))
    return interfaceCopy('返回上一详情');
  return interfaceCopy('返回目录');
}

/** Keep resource drill-downs in the same store window and restore their originating tab. */
export function useMarketDetailBack(onBack: (() => void) | undefined, label?: string) {
  useInterfaceLanguage();
  const location = useLocation();
  const navigate = useNavigate();
  const { previous, back } = useRouteReturn();
  const returnTo = previous ?? location.state?.marketReturnTo;
  const path = typeof returnTo?.pathname === 'string' ? returnTo.pathname : '';
  const fromSession = /^\/session\/[\w-]+$/.test(path);
  const fromSettings = /^\/settings\/(capabilities\/(plugins|skills|mcp|agents)|device-data)$/.test(
    path
  );
  const hasOrigin =
    (/^\/market(?:\/[\w-]+)*\/?$/.test(path) || fromSettings || fromSession) &&
    (returnTo.search == null ||
      (typeof returnTo.search === 'string' && /^(?:\?[^#]*)?$/.test(returnTo.search)));
  const title =
    hasOrigin && (location.state?.marketReturnTo || fromSettings || fromSession)
      ? originLabel(path, returnTo.search)
      : (label ?? interfaceCopy('返回目录'));
  const goBack = () => {
    if (back()) return;
    if (hasOrigin)
      navigate(
        {
          pathname: returnTo.pathname,
          search: returnTo.search,
          hash:
            typeof returnTo.hash === 'string' && returnTo.hash.startsWith('#') ? returnTo.hash : ''
        },
        {
          replace: true,
          state: returnTo.state
        }
      );
    else onBack?.();
  };
  return { label: title, onBack: goBack };
}

function DetailBackButton({ label, onBack }: { label: string; onBack: () => void }) {
  return <IconButton label={label} icon={<ChevronLeft size={20} aria-hidden />} onClick={onBack} />;
}

export function MarketDetailBack({
  onBack,
  label,
  placement = 'toolbar'
}: {
  onBack: () => void;
  label?: string;
  /** `heading` sits beside the detail title, like the template document back control. */
  placement?: 'toolbar' | 'heading';
}) {
  const back = useMarketDetailBack(onBack, label);
  if (placement === 'heading') return <DetailBackButton {...back} />;
  return (
    <WindowToolbar className="market-detail-navigation" aria-label={interfaceCopy('详情导航')}>
      <IconButton label={back.label} icon={<Undo2 size={17} aria-hidden />} onClick={back.onBack} />
    </WindowToolbar>
  );
}

export function MarketDetailLoading({
  onBack,
  label,
  title
}: {
  onBack: () => void;
  label: string;
  title: string;
}) {
  const back = useMarketDetailBack(onBack, label);
  const { hoisted, chrome } = useMobilePageChrome({ back });
  return (
    <div className="market-detail-loading">
      {hoisted ? chrome : <DetailBackButton {...back} />}
      <ContentState layout="fill" busy title={title} />
    </div>
  );
}

export function marketDetailOrigin(location: Location) {
  return {
    marketReturnTo: {
      pathname: location.pathname,
      search: location.search,
      ...(location.hash && { hash: location.hash }),
      state: location.state
    }
  };
}
