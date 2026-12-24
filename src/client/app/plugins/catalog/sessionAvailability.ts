import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { ExecutionPluginCatalogItemView } from '@keeco/shared/api/types';
import { isCommandSelection } from './catalogCommands';
import type { PluginDisplayDocument } from './display';

export function isSessionPluginVisible(item: ExecutionPluginCatalogItemView) {
  return (
    item.selectable &&
    !!item.selection &&
    (item.at === true || item.defaultForSession === true || isCommandSelection(item.selection))
  );
}

export function isSessionPluginChoice(item: ExecutionPluginCatalogItemView) {
  return !item.defaultForSession && isSessionPluginVisible(item);
}

/** Admission is computed by the same server catalog as the session chooser. */
export function pluginAvailability(document: PluginDisplayDocument): {
  value: 'available' | 'unavailable';
  reason?: string;
} {
  const { context } = document;
  if (context.installation === 'not-installed')
    return { value: 'unavailable', reason: interfaceCopy('尚未安装') };
  if (
    context.installation === 'installed_disabled' ||
    document.lifecycle?.action === 'enable' ||
    ['disabled', 'inactive'].includes(context.health ?? '')
  )
    return { value: 'unavailable', reason: interfaceCopy('已停用') };
  if (context.configuration === 'required')
    return { value: 'unavailable', reason: interfaceCopy('需要配置') };
  if (context.admissionReason === 'enterprise_grant_required')
    return {
      value: 'unavailable',
      reason: interfaceCopy('当前企业未授权此账号在会话中使用该插件，请联系管理员。')
    };
  if (context.admission === 'session_unavailable')
    return { value: 'unavailable', reason: interfaceCopy('当前会话无法使用此插件') };
  if (context.health === 'available') return { value: 'available' };
  // Installation and an executable install/manage action are not a health check.
  return { value: 'unavailable', reason: interfaceCopy('尚未确认插件可用，请检查连接与配置。') };
}
