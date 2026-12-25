import { Dropdown, IconButton, type MenuProps } from '@keeco/components/basic';
import { PluginUninstallConfirmation } from './PluginUninstallConfirmation';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { PluginDetailMenuLink } from '@keeco/shared/pluginUI/catalogDetail';
import { hostNavigate } from '@keeco/shared/pluginUI/hostNavigate';
import { useQueryClient } from '@tanstack/react-query';
import { BookOpen, Ellipsis, MessageCircle, Pin, PinOff, Settings2, Trash2 } from 'lucide-react';
import { useState, type Ref } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { useWorkspacePluginShortcut } from '../plugins/useWorkspacePluginShortcut';
import { standardPluginActionFailure } from '../plugins/catalog/standardFailure';
import type { CatalogInstall } from './capabilityInventory';
import { pluginInstallActive } from './pluginEnablement';
import {
  refreshPluginInstallations,
  removablePlugin,
  revokePluginInstallation
} from './pluginInstallationActions';
import {
  activePackageInstall,
  packageExamples,
  type PluginPackage
} from './pluginLibraryPresentation';

export function PluginMarketActions({
  name,
  pkg,
  installations = [],
  busy,
  onDetail,
  detailLabel = copy('查看详情'),
  triggerRef,
  onManage,
  manageLabel,
  shortcut,
  needsSessionGrant = false,
  hideTrial = false,
  menuLinks = []
}: {
  name: string;
  pkg: PluginPackage;
  installations?: CatalogInstall[] | undefined;
  busy: boolean;
  onDetail(): void;
  detailLabel?: string;
  triggerRef?: Ref<HTMLButtonElement | HTMLAnchorElement>;
  onManage?: () => void;
  manageLabel?: string;
  shortcut?: ReturnType<typeof useWorkspacePluginShortcut>;
  needsSessionGrant?: boolean;
  /** The card carries its own `使用` button, so the menu drops its trial entry. */
  hideTrial?: boolean;
  menuLinks?: readonly PluginDetailMenuLink[] | undefined;
}) {
  const go = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const client = useQueryClient();
  const [target, setTarget] = useState<CatalogInstall | null>(null);
  const trial =
    !needsSessionGrant && activePackageInstall(pkg, installations) && packageExamples(pkg)[0];
  const removable =
    pkg.builtin === 'memory' || pkg.resource ? [] : installations.filter(removablePlugin);
  const canRemove = (row: CatalogInstall) =>
    !busy &&
    !pluginInstallActive(row.installation.observedState) &&
    (!row.control || row.control.phase === 'idle') &&
    (row.installation.controlVersion ?? 0) > 0;
  const targetCurrent =
    target &&
    removable.find(
      (row) =>
        row.installation.id === target.installation.id &&
        row.installation.controlVersion === target.installation.controlVersion &&
        row.revision.digest === target.revision.digest
    );
  const removalLabel = (row: CatalogInstall) => {
    if (installations.length === 1 && row.revision.digest === pkg.digest) return copy('卸载');
    const version = row.revision.originalVersion ?? row.revision.digest;
    const sameVersion = removable.filter(
      (other) => (other.revision.originalVersion ?? other.revision.digest) === version
    );
    return [copy('卸载'), version, sameVersion.length > 1 ? row.installation.id : '']
      .filter(Boolean)
      .join(' · ');
  };
  const menu = (requestConfirmation?: () => void) => {
    const items: MenuProps['items'] = [
      trial && !hideTrial
        ? {
            key: 'try',
            label: copy('试用'),
            icon: <MessageCircle size={16} />,
            disabled: busy,
            onClick: () => {
              if (!hostNavigate('/session', { launchPrompt: trial }))
                go('/session', { state: { launchPrompt: trial } });
            }
          }
        : null,
      { key: 'detail', label: detailLabel, icon: <BookOpen size={16} />, onClick: onDetail },
      onManage
        ? { key: 'manage', label: manageLabel, icon: <Settings2 size={16} />, onClick: onManage }
        : null,
      ...menuLinks.map(({ key, label, icon, to }) => ({
        key,
        label,
        icon,
        onClick: () => go(to, { state: marketDetailOrigin(location) })
      })),
      shortcut
        ? {
            key: 'shortcut',
            icon: shortcut.checked ? <PinOff size={16} /> : <Pin size={16} />,
            label: shortcut.checked ? copy('从工作台左下角移除') : copy('在工作台左下角显示'),
            disabled: busy,
            onClick: () => shortcut.onChange(!shortcut.checked)
          }
        : null,
      removable.length ? { type: 'divider' } : null,
      ...removable.map((row) => ({
        key: row.installation.id,
        label: removalLabel(row),
        icon: <Trash2 size={16} />,
        danger: true,
        disabled: !canRemove(row),
        title: pluginInstallActive(row.installation.observedState)
          ? copy('请先停用插件，再卸载。')
          : removalLabel(row),
        onClick: () => {
          setTarget(row);
          requestConfirmation?.();
        }
      }))
    ];
    return (
      <Dropdown trigger={['click']} placement="bottomRight" menu={{ items }}>
        <IconButton
          ref={triggerRef}
          label={copy('{{v0}}的更多操作', { v0: name })}
          icon={<Ellipsis size={18} />}
          aria-haspopup="menu"
        />
      </Dropdown>
    );
  };
  if (!removable.length) return menu();
  return (
    <PluginUninstallConfirmation
      localFilesRemovable={Boolean(targetCurrent && targetCurrent.localFilesRemovable)}
      renderTrigger={menu}
      confirmationTone="danger"
      confirmTitle={copy('卸载「{{name}}」？', { name })}
      confirmLabel={copy('卸载')}
      confirmContent={
        <>
          {target && (installations.length > 1 || target.revision.digest !== pkg.digest) && (
            <p>{removalLabel(target)}</p>
          )}
          {targetCurrent ? (
            <>
              <p>{copy('此插件将不再可用于新任务。已有任务的执行绑定不会替换。')}</p>
              {targetCurrent.installation.observedState === 'installed_disabled' && (
                <dl className="capability-import-facts">
                  <div>
                    <dt>{copy('当前状态')}</dt>
                    <dd>{copy('已停用')}</dd>
                  </div>
                </dl>
              )}
            </>
          ) : (
            copy('安装状态已变化。请按刷新后的状态继续操作。')
          )}
        </>
      }
      disabled={!targetCurrent || !canRemove(targetCurrent)}
      describeError={standardPluginActionFailure}
      onConfirm={async (removeLocalFiles) => {
        if (!targetCurrent || !canRemove(targetCurrent)) return;
        try {
          await revokePluginInstallation(targetCurrent, removeLocalFiles);
        } finally {
          await refreshPluginInstallations(client, [
            'standard-plugin-management',
            authSubjectId(user),
            user?.tenantId,
            pkg.packageKey
          ]);
        }
      }}
    />
  );
}
