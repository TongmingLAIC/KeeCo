import { Bot } from 'lucide-react';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import skillMark from '@keeco/shared/assets/spectrum/skill-24.svg';
import mcpMark from '@keeco/shared/assets/spectrum/mcp-24.svg';
import type { PluginPackage } from './pluginLibraryPresentation';

export function PluginMark({ pkg }: { pkg: PluginPackage }) {
  const member = pkg.components.length === 1 ? pkg.components[0] : undefined;
  const kind = member?.kind;
  if (kind === 'agent' && !pkg.icon && !member?.icon) return <Bot size={18} aria-hidden />;
  const mark =
    kind === 'mcp-server'
      ? mcpMark
      : kind === 'agent-skill' || kind === 'skill'
        ? skillMark
        : undefined;
  return <CapabilityCatalogMark category="plugins" src={pkg.icon ?? member?.icon ?? mark} />;
}
