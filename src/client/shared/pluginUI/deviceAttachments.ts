import type { MobileDeviceAction, MobileDeviceResult } from '@keeco/contracts/mobile-device';

export type AttachmentSource = 'photos' | 'file' | 'photo' | 'video' | 'audio' | 'screen' | 'scan';
export type AttachmentNotice = {
  tone: 'info' | 'warning' | 'success';
  message: string;
};
export type AttachmentBatch = {
  kind: 'batch';
  destination: 'share' | 'export';
  available(context: { multiShare: boolean; localOwner: boolean }): boolean;
  validSize?(bytes: number): boolean;
  invalid(): string;
  failed(error: unknown): string;
  completed(result: MobileDeviceResult, count: number): AttachmentNotice | undefined;
};
export type AttachmentInbox = {
  kind: 'inbox';
  event: string;
  caption(data: MobileDeviceResult['data']): string | undefined;
  unclaimed(error: unknown): boolean;
};
export type AttachmentPicker = {
  kind: 'picker';
  sources: Partial<Record<AttachmentSource, Record<string, unknown>>>;
  canImportCopy?(error: unknown): boolean;
};
export type AttachmentSave = {
  kind: 'save';
  destination: 'download' | 'savePhoto';
};
export type AttachmentReference = {
  kind: 'reference';
  scheme: string;
  isImage(path?: string): boolean;
};
export type DeviceAttachment =
  AttachmentPicker | AttachmentBatch | AttachmentInbox | AttachmentSave | AttachmentReference;
export type DeviceAttachments = Partial<Record<MobileDeviceAction, DeviceAttachment>>;
