import type { ComponentType } from 'react';
import type { Plugin } from '@keeco/cordis';
import type { SlotOwner } from '@keeco/client-ui';
import { History } from 'lucide-react';
import { localizedAssetField } from '@keeco/contracts';
import { i18n } from '@keeco/shared/i18n';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { permissionCommandDefinition } from '@keeco/plugins/permission-control/command-definition';
import { ApprovalCard } from './ApprovalCard';
import { PermissionLevel } from './PermissionLevel';
import { PermissionLevels } from './PermissionLevels';
import { PermissionRecordLink, permissionRecordsPath } from './PermissionRecordLink';
export { TaskPermissionAction } from './TaskPermissionAction';

export const permissionCatalogDetail: CatalogDetailProvider = ({ pkg, active, installed }) => {
  if (pkg.hostKey !== 'permission-control') return;
  return {
    sections: [
      {
        key: 'permission-levels',
        children: <PermissionLevels canChange={installed} />
      },
      {
        key: 'permission-command',
        label: copy('会话指令'),
        children: (
          <ul className="plugin-features">
            <li>
              <strong>{permissionCommandDefinition.command}</strong>
              <p>
                {localizedAssetField(permissionCommandDefinition, 'description', i18n.language)}
              </p>
            </li>
          </ul>
        )
      }
    ],
    menuLinks: active
      ? [
          {
            key: 'permission-records',
            label: copy('查看授权记录'),
            to: permissionRecordsPath(),
            icon: <History size={16} aria-hidden />
          }
        ]
      : []
  };
};

export function createPermissionRecordsUIPlugin(
  loadActivity: () => Promise<ComponentType<SlotOwner<'permission.records'>>>
): Plugin.Object {
  return {
    name: 'keeco-permission-records-ui',
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.register(
        { name: 'permission.records', key: 'link' },
        async () => PermissionRecordLink
      );
      ctx.slots.register({ name: 'permission.records', key: 'activity' }, loadActivity);
    }
  };
}

export function registerPermissionViews(
  register: <N extends 'session.approval-card' | 'session.composer.permission-level'>(
    name: N,
    View: ComponentType<SlotOwner<N>>
  ) => void
) {
  register('session.approval-card', ApprovalCard);
  register('session.composer.permission-level', PermissionLevel);
}
