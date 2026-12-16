import type { SessionExtensionOwner } from '@keeco/shared/pluginUI/sessionExtensions';
import { officeWriteOperations } from '../write-operations';

const documentWrites = new Set<string>(officeWriteOperations);

function writesDocument(tool: string, operation?: string) {
  if (tool === 'office.use' || tool === 'session.office' || tool === 'plugin.keeco-office')
    return !operation || documentWrites.has(operation);
  return tool.startsWith('office.') && documentWrites.has(tool.slice('office.'.length));
}

export function officeWriteActivity(owner: SessionExtensionOwner) {
  if (!owner.sessionId) return;
  return (
    owner.toolActivity?.(writesDocument) ??
    (owner.hasWorkspaceView?.('keeco.office', 'write:') ? 'restore' : undefined)
  );
}
