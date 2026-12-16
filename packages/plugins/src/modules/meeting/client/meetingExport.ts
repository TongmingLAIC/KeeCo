import { uploadAgentAttachment } from '@keeco/shared/api';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

export async function exportMeetingFile(file: File, signal: AbortSignal) {
  signal.throwIfAborted();
  if (hostCapability('deviceActions')) {
    const actions = await mobileDeviceCapabilities(signal);
    signal.throwIfAborted();
    if (!actions.includes('file.export'))
      throw new Error(interfaceCopy('此设备暂不支持文件导出。'));
    const attachment = await uploadAgentAttachment(file);
    signal.throwIfAborted();
    const result = await performMobileDeviceAction(
      'file.export',
      { attachmentId: attachment.id },
      signal
    );
    signal.throwIfAborted();
    return result.status === 'completed';
  }
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  try {
    link.click();
    return true;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
