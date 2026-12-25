import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { NativeAgentSource } from '@keeco/contracts';
import { externalAgentProfile } from '@keeco/shared/assets/logos/coding-agents';
import { logoMarkUrl } from '@keeco/shared/productBrand';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import './NativeAgentBadge.css';

export function NativeAgentBadge({
  source,
  iconOnly = false,
  fallback
}: {
  source: NativeAgentSource | undefined;
  iconOnly?: boolean;
  fallback?: 'keeco' | 'agent' | 'automation';
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (!source && !fallback) return null;
  if (fallback === 'automation')
    return (
      <small
        className="native-agent-badge"
        aria-hidden={iconOnly || undefined}
        title={interfaceCopy('定时任务')}
      >
        <spectrumIcons.calendar size={14} />
        {iconOnly ? null : interfaceCopy('定时任务')}
      </small>
    );
  const profile = source
    ? externalAgentProfile(source.provider)
    : fallback === 'keeco'
      ? { name: 'KeeCo', avatarUrl: logoMarkUrl }
      : { name: interfaceCopy('智能体会话'), avatarUrl: undefined };
  return (
    <small
      className="native-agent-badge"
      aria-hidden={iconOnly || undefined}
      aria-label={iconOnly ? undefined : interfaceCopy('来源：{{v0}}', { v0: profile.name })}
      title={profile.name}
    >
      {profile.avatarUrl ? (
        <img src={profile.avatarUrl} width={14} height={14} alt="" />
      ) : (
        <spectrumIcons.agent size={14} />
      )}
      {iconOnly ? null : profile.name}
    </small>
  );
}
