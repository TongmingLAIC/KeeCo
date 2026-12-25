import { optionalContribution } from './discovery';
import { UnavailableSurface } from './optionalSurface';
import type { ComponentType } from 'react';
export type ChannelPermissions = ComponentType<{ tenantId: string }>;
export const FeishuChannelPermissions =
  optionalContribution<ChannelPermissions>(
    'feishu.permissions',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/feishu.permissions.ts',
      { eager: true, import: 'default' }
    )
  ) ?? UnavailableSurface;
