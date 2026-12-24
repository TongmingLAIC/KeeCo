import type { ReactNode } from 'react';
import { Package } from 'lucide-react';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import './PluginVersionSection.css';

export function PluginVersionSection({
  version,
  installedVersion,
  status,
  actions,
  children
}: {
  version?: string | null | undefined;
  installedVersion?: string | null | undefined;
  status?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="plugin-version-section" aria-label={copy('版本与安装')}>
      <div className="plugin-version-row">
        <div className="plugin-version-info">
          <Package size={18} aria-hidden />
          <strong>{copy('版本与安装')}</strong>
          {installedVersion && (
            <span>
              {copy('安装版本')} {installedVersion}
            </span>
          )}
          {version && version !== installedVersion && (
            <span>
              {installedVersion && copy('目标版本') + ' '}
              {version}
            </span>
          )}
          {status}
        </div>
        {actions && <div className="plugin-version-actions">{actions}</div>}
      </div>
      {children}
    </section>
  );
}
