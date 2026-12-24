import type {
  ApprovalPresentation,
  CallPresentation
} from '@keeco/shared/pluginUI/callPresentation';
import { record } from '@keeco/shared/pluginUI/callValues';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { currentCapabilityId } from '@keeco/contracts';
export const shellApproval: ApprovalPresentation = {
  describe({ view }) {
    const file = record(view.input);
    if (currentCapabilityId(view.identity) === 'shell.run' && typeof file?.script === 'string') {
      const cwd = typeof file.cwd === 'string' ? file.cwd : interfaceCopy('根目录');
      const hosts = Array.isArray(file.httpsHosts)
        ? file.httpsHosts.join(', ')
        : interfaceCopy('离线');
      return {
        action: view.label,
        target: cwd,
        category: 'command',
        inheritMode: true,
        reason: interfaceCopy('脚本将在当前会话的工作范围内执行，文件改动会直接保存。'),
        changes: [interfaceCopy('网络') + ' · ' + hosts],
        more: 0,
        fileContent: file.script,
        contentLabel: interfaceCopy('脚本')
      };
    }
  }
};

export const shellCalls: CallPresentation = {
  tools: {
    'shell.execute': { category: 'command' },
    'shell.run': { category: 'command' },
    'shell.wait': { category: 'command' },
    'shell.stop': { category: 'command' }
  }
};
