/** One captured frame, decoded and digested, with CDP layout metadata. */
export interface ScreencastCapture {
  readonly bytes: Uint8Array;
  readonly mimeType: 'image/png' | 'image/jpeg';
  readonly byteSize: number;
  /** sha256:<hex> over the frame bytes. */
  readonly digest: string;
  readonly capturedAt: string;
  readonly motion?: true;
  /** CSS layout viewport at capture (the logical coordinate space). */
  readonly deviceWidth: number;
  readonly deviceHeight: number;
  readonly surfaceRevision?: number;
  readonly transformRevision?: number;
}

export interface CaptureInput {
  readonly ready: Promise<void>;
  finish(settleImmediately?: boolean): void;
}

export interface ScreencastHandle {
  /** Stop casting and detach the CDP session; idempotent. */
  stop(): Promise<void>;
  /** Request a settled paint after a viewport change, even on a static page. */
  refresh?(onlyIfStale?: boolean): Promise<void>;
  /** Reserve compositor-only capture during an input. Release after the last event. */
  beginInput?(kind?: 'scroll'): CaptureInput;
}

export type SessionChange = { resourceId: string; kind: 'started' | 'stopped' };
