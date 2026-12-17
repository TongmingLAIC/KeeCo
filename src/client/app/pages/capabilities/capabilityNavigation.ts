import { capabilitySections } from '../../workspace/capabilitySections';

export function capabilityMarketPath(pathname: string) {
  return pathname.replace(/^\/settings\/capabilities\//, '/market/');
}
export function capabilitySettingsHref(
  category: string,
  selection: {
    external?: string;
    tab?: string;
    directoryProject?: string;
    directorySession?: string;
  },
  returnTo?: string
) {
  const key = capabilitySections.some((item) => item.key === category && item.key !== 'creator')
    ? category
    : 'plugins';
  const params = new URLSearchParams();
  Object.entries(selection).forEach(([name, value]) => {
    if (value) params.set(name, value);
  });
  const destination = safeCapabilityReturn(returnTo);
  if (destination) params.set('returnTo', destination);
  return `/settings/capabilities/${key}${params.size ? `?${params}` : ''}`;
}
export function safeCapabilityReturn(value: string | null | undefined): string | undefined {
  if (
    !value ||
    !/^\/market(?:\/(?:agents|plugins|skills|mcp|workflows|creator))?(?:[?#]|$)/.test(value)
  )
    return;
  return value;
}
export function capabilityDetailHref(
  category: string,
  selection: { external?: string },
  returnTo?: string | null
) {
  const saved = safeCapabilityReturn(returnTo);
  const url = new URL(saved ?? `/market/${category}`, 'http://keeco.local');
  ['app', 'installation', 'external', 'tab', 'returnTo'].forEach((key) =>
    url.searchParams.delete(key)
  );
  Object.entries(selection).forEach(([key, value]) => {
    if (value) url.searchParams.set(key, value);
  });
  return url.pathname + url.search + url.hash;
}

export {
  capabilityHref,
  pluginMemberHref,
  registeredMcpHref
} from '@keeco/shared/pluginUI/catalogLinks';
