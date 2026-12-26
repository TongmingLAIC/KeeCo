import {
  createMobileNativeBridge,
  MobileNativeBridgeError,
  readNativeBridgeCarrier
} from '@keeco/contracts/mobile-native-bridge';
import {
  mobileDeviceActions,
  mobileDeviceImagePreview,
  mobileDeviceFileChunk,
  mobileDeviceFileRequest,
  type MobileDeviceFileRequest,
  personalDeviceKinds,
  type MobileDeviceAction,
  type MobileDeviceTarget,
  type MobileDeviceResult
} from '@keeco/contracts/mobile-device';
import { decodeBase64Text, encodeBase64Text } from '@keeco/contracts/base64';
import { MOBILE_ATTACHMENT_CHUNK_BYTES } from '@keeco/contracts/mobile-attachments';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  pluginFailure,
  deviceFailureFallback,
  type FailureDetail
} from '@keeco/shared/pluginUI/deviceFailures';
import { getSessionGeneration, isSessionAttemptPending } from './session';

const readinessRefusal = (error: unknown) =>
  (error instanceof MobileNativeBridgeError &&
    error.code === 'mobile_bridge_operation_unavailable') ||
  (error instanceof Error &&
    error.cause instanceof MobileNativeBridgeError &&
    error.cause.code === 'mobile_bridge_operation_unavailable');

const bridgeFailureMessages: Record<string, string> = {
  mobile_bridge_cancelled: '操作已取消。',
  mobile_bridge_deadline_exceeded: '操作等待超时，请重试。',
  mobile_bridge_operation_unavailable: '手机功能暂不可用，请返回应用后重试。',
  mobile_bridge_unavailable: '手机功能暂不可用，请返回应用后重试。',
  mobile_bridge_protocol_incompatible: '手机应用版本与当前页面不兼容，请更新后重试。'
};

/** Bridge detail text is English diagnostics; only fixed codes become UI copy. */
function localizeBridgeFailure(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  if (!code || !code.startsWith('mobile_bridge_')) return error;
  const source = bridgeFailureMessages[code] ?? '暂时无法完成操作，请稍后重试。';
  return new Error(interfaceCopy(source), { cause: error });
}

function pauseRead(signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, 250);
    function abort() {
      window.clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** What the device can do now, and whether another app has shared something that is waiting. */
export async function describeMobileDevice(signal?: AbortSignal): Promise<{
  actions: MobileDeviceAction[];
  shared: boolean;
  canOpenFiles?: boolean;
  multiShare?: boolean;
  assistantPending?: boolean;
  communicationSignalsPaused?: boolean;
  signalInboxActive?: boolean;
}> {
  const carrier = readNativeBridgeCarrier(globalThis);
  if (!carrier) return { actions: [], shared: false };
  const bridge = createMobileNativeBridge({ carrier });
  const options = signal ? { signal } : {};
  const until = Date.now() + 5000;
  let result: {
    actions?: unknown;
    shared?: unknown;
    canOpenFiles?: unknown;
    multiShare?: unknown;
    assistantPending?: unknown;
    communicationSignalsPaused?: unknown;
    signalInboxActive?: unknown;
    status?: unknown;
  };
  for (;;) {
    await waitForMobileForeground(signal);
    try {
      const { description } = await bridge.describe(options);
      if (description.capabilities.verified_mobile_runtime) {
        result = (await bridge.request('device.describe', {}, options)) as typeof result;
        if (result?.status !== 503) break;
      }
    } catch (error) {
      if (!readinessRefusal(error)) throw localizeBridgeFailure(error);
    }
    if (Date.now() >= until) return { actions: [], shared: false };
    await pauseRead(signal);
  }
  return {
    actions: Array.isArray(result?.actions)
      ? result.actions.filter(
          (name): name is MobileDeviceAction =>
            typeof name === 'string' && Object.hasOwn(mobileDeviceActions, name)
        )
      : [],
    shared: result?.shared === true,
    ...(result?.canOpenFiles === true ? { canOpenFiles: true } : {}),
    ...(typeof result?.signalInboxActive === 'boolean'
      ? { signalInboxActive: result.signalInboxActive }
      : {}),
    ...(result?.assistantPending === true ? { assistantPending: true } : {}),
    ...(result?.communicationSignalsPaused === true ? { communicationSignalsPaused: true } : {}),
    multiShare: result?.multiShare === true
  };
}

export async function mobileDeviceCapabilities(
  signal?: AbortSignal
): Promise<MobileDeviceAction[]> {
  return (await describeMobileDevice(signal)).actions;
}

export async function performMobileDeviceAction(
  action: MobileDeviceAction,
  input: Record<string, unknown>,
  signal?: AbortSignal,
  target?: MobileDeviceTarget
): Promise<MobileDeviceResult> {
  signal?.throwIfAborted();
  mobileDeviceActions[action].parse(input);
  // Returning from Settings or the installer can wake the WebView before the
  // host. Only these passive reads can be started again after a refusal.
  const passive =
    action === 'accesses.read' ||
    action === 'access.read' ||
    action === 'scope.read' ||
    action === 'launcher.status' ||
    action === 'systemSearch.status' ||
    personalDeviceKinds.some((kind) => action === kind + '.status');
  if (!passive) return performOnce(action, input, signal, target);
  const generation = getSessionGeneration();
  const until = Date.now() + 3000;
  const check = () => {
    signal?.throwIfAborted();
    if (isSessionAttemptPending() || generation !== getSessionGeneration())
      throw new Error(interfaceCopy('账号已切换，请重新操作。'));
  };
  for (;;) {
    await waitForMobileForeground(signal);
    check();
    try {
      const result = await performOnce(action, input, signal, target);
      check();
      return result;
    } catch (error) {
      const code = error instanceof Error ? error.cause : undefined;
      if (
        Date.now() >= until ||
        (!readinessRefusal(error) &&
          code !== 'device_read_not_ready' &&
          code !== 'foreground_required' &&
          code !== 'device_busy')
      )
        throw error;
      await pauseRead(signal);
    }
  }
}

type OriginalFileJob = {
  file?: MobileDeviceFileRequest;
  check(): void;
  reader?: { offset: number; append(reply: MobileDeviceResult): boolean };
};

export type DeviceFileLocation = { ref: string; path: string };
export type DeviceFile = Pick<
  NonNullable<MobileDeviceResult['file']>,
  'digest' | 'name' | 'writable' | 'canOpen'
> & { blob: Blob };

let previewQueue = Promise.resolve();
const invalidFile = () => new Error(interfaceCopy('文件暂时无法读取'));

function originalFileJob<T>(signal: AbortSignal, work: (check: () => void) => Promise<T>) {
  const carrier = readNativeBridgeCarrier(globalThis);
  if (!carrier) throw invalidFile();
  const generation = getSessionGeneration();
  const check = () => {
    signal.throwIfAborted();
    if (
      isSessionAttemptPending() ||
      generation !== getSessionGeneration() ||
      readNativeBridgeCarrier(globalThis) !== carrier
    )
      throw new Error(interfaceCopy('手机账户尚未就绪，请返回 KeeCo 检查登录状态。'));
  };
  check();
  const task = previewQueue.then(async () => {
    await waitForMobileForeground(signal);
    check();
    return work(check);
  });
  previewQueue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}

async function readOriginal(
  action: 'photo.fetch' | 'folder.fetch',
  input: unknown,
  signal: AbortSignal,
  image: boolean
) {
  if (action !== 'photo.fetch' && action !== 'folder.fetch') throw invalidFile();
  const parsed = mobileDeviceActions[action].safeParse(input);
  if (!parsed.success) throw invalidFile();
  return originalFileJob(signal, async (check) => {
    type Chunk = NonNullable<MobileDeviceResult['file' | 'preview']>;
    let info: Chunk | undefined;
    let bytes: Uint8Array<ArrayBuffer> | undefined;
    const reader: NonNullable<OriginalFileJob['reader']> = {
      offset: 0,
      append(reply) {
        const result = image
          ? mobileDeviceImagePreview.safeParse(reply.preview)
          : mobileDeviceFileChunk.safeParse(reply.file);
        if (!result.success) throw invalidFile();
        const part = result.data;
        const chunk = part.data ? decodeBase64Text(part.data) : new Uint8Array();
        info ??= part;
        if (
          part.name !== info.name ||
          part.mediaType !== info.mediaType ||
          part.sizeBytes !== info.sizeBytes ||
          ('digest' in part &&
            (!('digest' in info) ||
              part.digest !== info.digest ||
              part.writable !== info.writable ||
              part.canOpen !== info.canOpen)) ||
          part.offset !== this.offset ||
          (!chunk.length && part.sizeBytes !== 0) ||
          chunk.length > MOBILE_ATTACHMENT_CHUNK_BYTES ||
          encodeBase64Text(chunk) !== part.data ||
          part.nextOffset !== this.offset + chunk.length ||
          part.nextOffset > part.sizeBytes ||
          part.done !== (part.nextOffset === part.sizeBytes)
        )
          throw invalidFile();
        bytes ??= new Uint8Array(part.sizeBytes);
        bytes.set(chunk, this.offset);
        this.offset = part.nextOffset;
        return part.done;
      }
    };
    const result = await performOnce(action, parsed.data, signal, undefined, {
      check,
      reader,
      ...(image ? {} : { file: { mode: 'read' } })
    });
    check();
    if (result.status === 'cancelled') throw new Error(interfaceCopy('操作已取消。'));
    if (result.status !== 'completed' || !bytes || !info) throw invalidFile();
    return { blob: new Blob([bytes], { type: info.mediaType }), info };
  });
}

export async function readDeviceImagePreview(
  action: 'photo.fetch' | 'folder.fetch',
  input: unknown,
  signal: AbortSignal
) {
  return (await readOriginal(action, input, signal, true)).blob;
}

export async function readDeviceFile(
  input: DeviceFileLocation,
  signal: AbortSignal
): Promise<DeviceFile> {
  const { blob, info } = await readOriginal('folder.fetch', input, signal, false);
  if (!('digest' in info)) throw invalidFile();
  const { name, digest, writable, canOpen } = info;
  return { blob, name, digest, writable, canOpen };
}

export async function updateDeviceFile(
  input: DeviceFileLocation,
  file: Exclude<MobileDeviceFileRequest, { mode: 'read' }>,
  signal: AbortSignal
) {
  const request = mobileDeviceFileRequest.safeParse(file);
  const location = mobileDeviceActions['folder.fetch'].parse(input);
  if (!request.success || request.data.mode === 'read') throw invalidFile();
  return originalFileJob(signal, async (check) => {
    const result = await performOnce('folder.fetch', location, signal, undefined, {
      file: request.data,
      check
    });
    check();
    if (result.status === 'cancelled') throw new Error(interfaceCopy('操作已取消。'));
    if (file.mode === 'open' && result.status === 'opened') return;
    if (
      file.mode === 'replace' &&
      result.status === 'completed' &&
      result.digest &&
      /^[0-9a-f]{64}$/.test(result.digest)
    )
      return result.digest;
    throw invalidFile();
  });
}

export function importMobileFileCopy(signal: AbortSignal) {
  signal.throwIfAborted();
  return performOnce('file.pick', {}, signal, undefined, undefined, true);
}

async function performOnce(
  action: MobileDeviceAction,
  input: Record<string, unknown>,
  signal?: AbortSignal,
  target?: MobileDeviceTarget,
  original?: OriginalFileJob,
  importCopy = false
): Promise<MobileDeviceResult> {
  const carrier = readNativeBridgeCarrier(globalThis);
  if (!carrier) throw new Error('手机功能不可用。');
  const bridge = createMobileNativeBridge({ carrier });
  let started: { id?: string; status?: number; code?: string };
  try {
    started = (await bridge.request(
      'device.start',
      {
        action,
        input,
        ...(importCopy ? { importCopy: true } : {}),
        ...(target ? { target } : {}),
        ...(original?.file ? { file: original.file } : original ? { preview: true } : {})
      },
      // A late start still needs its job ID for cancellation.
      signal && !original ? { signal } : {}
    )) as { id?: string; status?: number; code?: string };
  } catch (error) {
    throw localizeBridgeFailure(error);
  }
  if (
    !started?.id &&
    (started?.status === 503 || (started?.status === 409 && started.code === 'device_unavailable'))
  )
    throw new Error('无法打开手机功能，请返回应用后重试。', { cause: 'device_read_not_ready' });
  if (!started?.id) throw new Error('无法打开手机功能，请返回应用后重试。');
  try {
    original?.check();
    const deadline = Date.now() + 5 * 60 * 1000;
    let resumeUntil: number | undefined;
    while (Date.now() < deadline) {
      await waitForMobileForeground(signal);
      signal?.throwIfAborted();
      original?.check();
      if (Date.now() >= deadline) break;
      let result: MobileDeviceResult | { status: 503 };
      try {
        result = (await bridge.request(
          'device.poll',
          { id: started.id, ...(original?.reader ? { offset: original.reader.offset } : {}) },
          signal ? { signal } : {}
        )) as MobileDeviceResult | { status: 503 };
        original?.check();
        if (result?.status === 503) {
          resumeUntil ??= Date.now() + 10000;
          if (Date.now() >= resumeUntil)
            throw new Error(interfaceCopy('手机账户尚未就绪，请返回 KeeCo 检查登录状态。'));
          await pauseRead(signal);
          continue;
        }
        resumeUntil = undefined;
      } catch (error) {
        // A system picker can return before the host has revalidated the account.
        // Poll the existing, owner-bound job only. Never repeat the initiating command.
        if (!readinessRefusal(error)) throw localizeBridgeFailure(error);
        resumeUntil ??= Date.now() + 10000;
        if (Date.now() >= resumeUntil)
          throw new Error(interfaceCopy('手机账户尚未就绪，请返回 KeeCo 检查登录状态。'), {
            cause: error
          });
        await pauseRead(signal);
        continue;
      }
      if (
        !result ||
        !['pending', 'cancelled', 'completed', 'opened', 'failed'].includes(result.status)
      )
        throw new Error('手机操作已失效，请重试。');
      if (result.status === 'failed') {
        const message = deviceErrorMessage(result.code, action, { input, data: result.data });
        if (original?.file?.mode === 'replace' && result.code === 'target_changed')
          throw Object.assign(new Error(message, { cause: result.code }), { status: 409 });
        throw new Error(message, { cause: result.code });
      }
      if (original?.reader && result.status === 'completed' && !original.reader.append(result))
        continue;
      if (result.status !== 'pending') return result;
      await pauseRead(signal);
    }
    throw new Error('操作等待超时，请重试。');
  } finally {
    await bridge.request('device.cancel', { id: started.id }).catch(() => undefined);
  }
}

const operationFailures: Record<string, string> = {
  file_original_unavailable: '无法持续读取原件，请重新选择文件或选择导入副本。',
  write_unverified: '已提交，但无法核实保存结果。请先在系统中检查，避免重复添加。',
  job_session_expired: '任务授权已失效，请返回 KeeCo 核对当前账户。',
  authentication_unavailable: '当前无法验证身份，请检查设备锁屏密码设置',
  authentication_failed: '设备身份验证失败，请重新验证',
  target_changed: '操作对象已变更，请重新核对'
};

export function deviceOperationFailure(
  code: unknown,
  action?: string,
  detail?: FailureDetail
): string | undefined {
  if (typeof code !== 'string') return;
  return (
    pluginFailure(code, action, detail) ??
    (Object.hasOwn(operationFailures, code) ? interfaceCopy(operationFailures[code]!) : undefined)
  );
}

export function deviceErrorMessage(
  code?: string,
  action?: MobileDeviceAction,
  detail?: FailureDetail
): string {
  const message =
    deviceOperationFailure(code, action, detail) ?? deviceFailureFallback('bridge', code);
  if (message) return message;
  switch (code) {
    case 'permission_denied':
      return '未获得所需系统权限，请在系统设置中允许后重试。';
    case 'foreground_required':
      return '请返回 KeeCo 后重试。';
    case 'device_busy':
      return '请先完成当前手机操作。';
    case 'file_unavailable_or_too_large':
    case 'media_unavailable_or_too_large':
      return '无法读取文件，请选择不超过 16 MB 的文件。';
    case 'unsupported_os':
      return '当前系统版本不支持此操作。';
    default:
      return '手机操作未完成，请重试。';
  }
}

/** Park while the system picker or another app is foreground; no background polling. */
export function waitForMobileForeground(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!document.hidden) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      document.removeEventListener('visibilitychange', changed);
      signal?.removeEventListener('abort', aborted);
    };
    const changed = () => {
      if (!document.hidden) {
        cleanup();
        resolve();
      }
    };
    const aborted = () => {
      cleanup();
      reject(signal?.reason ?? new Error('操作已取消'));
    };
    document.addEventListener('visibilitychange', changed);
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) aborted();
    else changed();
  });
}
