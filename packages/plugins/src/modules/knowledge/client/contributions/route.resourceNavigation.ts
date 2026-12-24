import { Files, FolderOpen, LayoutGrid, Monitor } from 'lucide-react';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import type { ResourceNavigation } from '@keeco/shared/pluginUI/resourceNavigation';

const useSources: ResourceNavigation = ({ area, current, params, native }) => {
  const devices = useHostFeature('lanSessions');
  if (!native || area !== 'knowledge') return;
  const query = params.get('q')?.slice(0, 200);
  const sections = [
    { key: 'knowledge', label: '资料来源', icon: LayoutGrid },
    { key: 'files', label: '本机文件', icon: Files },
    { key: 'projects', label: '项目', icon: FolderOpen },
    ...(devices ? [{ key: 'devices', label: '设备', icon: Monitor }] : [])
  ].map((section) => {
    const next = new URLSearchParams();
    if (section.key !== 'knowledge') next.set('sources', section.key);
    if (query) next.set('q', query);
    return { ...section, href: '/knowledge' + (next.size ? '?' + next : '') };
  });
  const selected =
    current === 'knowledge'
      ? (sections.find((item) => item.key === params.get('sources'))?.key ?? current)
      : current;
  return { sections, selected };
};

export default { value: useSources };
