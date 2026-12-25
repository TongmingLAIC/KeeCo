import { deviceOwners } from '@keeco/plugins/composition/system-ui';
import {
  mobileDeviceFiles,
  mobileDevicePayloads,
  mobileFileOperationScopes,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import type {
  AttachmentBatch,
  AttachmentInbox,
  AttachmentPicker,
  AttachmentReference,
  AttachmentSave,
  AttachmentSource,
  DeviceAttachment,
  DeviceAttachments
} from '@keeco/shared/pluginUI/deviceAttachments';
import { devicePresentations } from '@keeco/shared/pluginUI/devicePresentations';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction,
  readDeviceImagePreview
} from '@keeco/shared/api/mobileDevice';

type Picker = Pick<AttachmentPicker, 'kind' | 'canImportCopy'> & {
  action: MobileDeviceAction;
  input: Record<string, unknown>;
};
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
  saves: Partial<Record<AttachmentSave['destination'], MobileDeviceAction>>;
  references: Map<string, AttachmentReference & { action: MobileDeviceAction }>;
};

const plugins = import.meta.glob<DeviceAttachments>(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/attachments.tsx',
  { import: 'default', eager: true }
);
const contribution = devicePresentations<DeviceAttachment>(plugins);
const fileActions = new Set<MobileDeviceAction>(mobileDeviceFiles);
const fileScopes: Partial<Record<MobileDeviceAction, string>> = mobileFileOperationScopes;

function resolve(platform: keyof typeof deviceOwners) {
  const result: Attachments = { sources: {}, batches: {}, saves: {}, references: new Map() };
  for (const action of Object.keys(deviceOwners[platform]) as MobileDeviceAction[]) {
    const entry = contribution(action, platform);
    if (!entry) continue;
    if (entry.kind === 'save') {
      if (result.saves[entry.destination])
        throw new Error('Duplicate attachment destination: ' + entry.destination);
      result.saves[entry.destination] = action;
    } else if (entry.kind === 'reference') {
      if (!fileActions.has(action) || result.references.has(entry.scheme))
        throw new Error('Invalid attachment reference: ' + entry.scheme);
      result.references.set(entry.scheme, { ...entry, action });
    } else if (entry.kind === 'batch') {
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
        const { canImportCopy } = entry;
        if (
          result.sources[source] ||
          !mobileDevicePayloads['device.start'].safeParse({
            action,
            input,
            ...(canImportCopy ? { importCopy: true } : {})
          }).success
        )
          throw new Error('Invalid attachment source: ' + source);
        result.sources[source] = { kind: 'picker', action, input, canImportCopy };
      }
    }
  }
  return result;
}

export const deviceAttachments = { android: resolve('android'), ios: resolve('ios') };
export const currentDeviceAttachments = () =>
  androidPresentation() ? deviceAttachments.android : deviceAttachments.ios;

export async function canSaveDeviceAttachment(
  destination: AttachmentSave['destination'],
  signal: AbortSignal
) {
  const action = currentDeviceAttachments().saves[destination];
  return !!action && (await mobileDeviceCapabilities(signal)).includes(action);
}

export function saveDeviceAttachment(
  destination: AttachmentSave['destination'],
  attachmentId: string
) {
  const action = currentDeviceAttachments().saves[destination];
  if (!action) throw new Error(interfaceCopy('手机功能不可用。'));
  return performMobileDeviceAction(action, { attachmentId });
}

function validPreview(
  action: MobileDeviceAction,
  input: { ref: string; path?: string }
): action is Parameters<typeof readDeviceImagePreview>[0] {
  return mobileDevicePayloads['device.start'].safeParse({ action, input, preview: true }).success;
}

function deviceReference(src: string) {
  const match =
    /^#([a-z]+)\/([\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12})(?:\/([^?#]+))?$/.exec(
      src
    );
  if (!match) return;
  const [, scheme, ref, encoded] = match;
  if (!scheme || !ref) return;
  const entry = currentDeviceAttachments().references.get(scheme);
  if (!entry) return;
  const { action, isImage } = entry;
  try {
    const input = encoded ? { ref, path: decodeURIComponent(encoded) } : { ref };
    if (validPreview(action, input)) return { action, input, image: isImage(input.path) };
  } catch {
    return;
  }
}

export function deviceFileReference(src: string) {
  const source = deviceReference(src);
  if (source?.input.path && fileScopes[source.action] === 'granted-file')
    return { ref: source.input.ref, path: source.input.path };
}

export const isDeviceImage = (src: string) => !!deviceReference(src)?.image;
export const deviceImages = {
  async readBlob(src: string, signal: AbortSignal) {
    const source = deviceReference(src);
    if (!source?.image) throw new Error(interfaceCopy('图片无法显示'));
    return readDeviceImagePreview(source.action, source.input, signal);
  }
};
