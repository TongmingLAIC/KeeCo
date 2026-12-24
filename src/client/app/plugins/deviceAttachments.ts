import { deviceOwners } from '@keeco/plugins/composition/system-ui';
import {
  mobileDeviceActions,
  mobileDeviceFiles,
  mobileFileOperationScopes,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import type {
  AttachmentBatch,
  AttachmentInbox,
  AttachmentSource,
  DeviceAttachment,
  DeviceAttachments
} from '@keeco/shared/pluginUI/deviceAttachments';
import { devicePresentations } from './devicePresentations';

type Picker = { kind: 'picker'; action: MobileDeviceAction; input: Record<string, unknown> };
type Inbox = AttachmentInbox & { action: MobileDeviceAction; input?: never };
type Batch = AttachmentBatch & { action: MobileDeviceAction };
export type AttachmentRequest =
  | Picker
  | Inbox
  | (Batch & {
      input: { attachmentId: string; additionalAttachmentIds: string[] };
    });
type Attachments = {
  sources: Partial<Record<AttachmentSource, Picker>>;
  inbox?: Inbox;
  batches: Partial<Record<Batch['destination'], Batch>>;
};

const plugins = import.meta.glob<DeviceAttachments>(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/attachments.tsx',
  { import: 'default', eager: true }
);
const contribution = devicePresentations<DeviceAttachment>(plugins);
const fileActions = new Set<MobileDeviceAction>(mobileDeviceFiles);
const fileScopes: Partial<Record<MobileDeviceAction, string>> = mobileFileOperationScopes;

function resolve(platform: keyof typeof deviceOwners) {
  const result: Attachments = { sources: {}, batches: {} };
  for (const action of Object.keys(deviceOwners[platform]) as MobileDeviceAction[]) {
    const entry = contribution(action, platform);
    if (!entry) continue;
    if (entry.kind === 'batch') {
      if (fileScopes[action] !== 'attachment')
        throw new Error('Invalid attachment destination: ' + action);
      if (result.batches[entry.destination])
        throw new Error('Duplicate attachment destination: ' + entry.destination);
      result.batches[entry.destination] = { ...entry, action };
    } else if (entry.kind === 'inbox') {
      // Only incoming-share actions can run automatically when a local composer is visible.
      if (result.inbox || fileScopes[action] !== 'incoming-share')
        throw new Error('Invalid attachment inbox: ' + action);
      result.inbox = { ...entry, action };
    } else {
      if (!fileActions.has(action) || fileScopes[action] === 'incoming-share')
        throw new Error('Invalid attachment picker: ' + action);
      for (const source of Object.keys(entry.sources) as AttachmentSource[]) {
        const input = entry.sources[source]!;
        if (result.sources[source] || !mobileDeviceActions[action].safeParse(input).success)
          throw new Error('Invalid attachment source: ' + source);
        result.sources[source] = { kind: 'picker', action, input };
      }
    }
  }
  return result;
}

export const deviceAttachments = { android: resolve('android'), ios: resolve('ios') };
