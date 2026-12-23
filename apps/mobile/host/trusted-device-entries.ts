import { serviceAddress, withoutVerificationCode } from './device-messages.js';
import { deviceHandoffs } from './device-handoffs.js';
import {
  requestFactKeys,
  systemDevicePlugins,
  untrusted,
  type DeviceFeatures,
  type DeviceActionRule
} from '@keeco/plugins/composition/system-device';
import type { PluginComponentBinding } from '@keeco/contracts';
import { mobileDeviceDiscovery } from './mobile-device-discovery.js';
import {
  supportedDeviceActions,
  folderActions,
  type DeviceBundleAdmission
} from './trusted-device-bundles.js';
import { scopeSummary, type DeviceScopeStore } from './device-scopes.js';
import type { DeviceSignalStore } from './device-signals.js';
import type { DeviceAccessLog, DeviceOperation } from './device-access-log.js';
import type { DeviceDomain, DeviceOperations } from './device-operations.js';
import { newEntityId } from '@keeco/ids';
import { encodeBase64Text } from '@keeco/contracts/base64';
import {
  mobileContact,
  mobileCalendarEvent,
  mobileAlbumCount,
  mobilePrintSubmission,
  mobileDeviceActions,
  mobileDeviceApprovable,
  mobileAgentReads,
  mobileDevicePageSize,
  mobileDeviceCursor,
  mobileDeviceExternal,
  mobileDeviceFiles,
  mobileDeviceLabels,
  mobileDevicePersonal,
  mobileLauncherPersonal,
  personalDeviceKinds,
  isPersonalDeviceHandoff,
  type PersonalDeviceKind as PersonalKind,
  mobileDevicePayloads,
  mobileDeviceReads,
  mobileDeviceReference,
  mobileDeviceScoped,
  mobileDeviceScopes,
  mobileDeviceSensitivity,
  mobileDeviceSignalPull,
  mobileDeviceSignalSources,
  mobileDeviceSuperseded,
  mobileDeviceValues,
  mobileHandoffFeedback,
  mobileMinimumLevel,
  mobileFileExportProgress,
  mobileDeviceWrites,
  mobileFailureCode,
  mobileFileOperationScopes,
  mobileTrackedActions,
  type MobileDeviceAction,
  type MobileDeviceSignalSource,
  type MobileDeviceResult,
  type MobileOperationReceipt
} from '@keeco/contracts/mobile-device';
import type { BuiltinToolContribution } from '@keeco/plugins/catalog';
import type { RunRecord } from '@keeco/agent-runtime/portable';
import type { TrustedDeviceFacility } from '../src/trusted-device.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import {
  importDeviceSelection,
  directDeviceResult,
  type DirectDeviceState,
  type NativeDeviceReply,
  type SelectionStorage
} from './device-selection.js';

const LIMIT = 16 * 1024 * 1024;
const TTL = 5 * 60 * 1000;
type Actor = { ownerId: string; tenantId: string; userId: string };
export type DeviceStores = {
  scopes: DeviceScopeStore;
  signals: DeviceSignalStore;
  accesses: DeviceAccessLog;
  platform?: 'ios' | 'android';
  uiAvailability: () => Promise<(domain: DeviceDomain, installedOnly?: boolean) => boolean>;
  recordOperation?: (runId: string, operation: DeviceOperation, at: Date) => Promise<void>;
  /** Tells the person that subscribed content arrived. */
  arrived?: (owner: Actor, count: number) => Promise<void>;
};
/** The read whose plugin and scope govern each signal source. */
const signalReads = {
  sms: 'sms.read',
  calls: 'calls.read',
  notifications: 'systemNotifications.read'
} as const satisfies Record<MobileDeviceSignalSource, MobileDeviceAction>;
const signalSources = Object.keys(mobileDeviceSignalSources) as MobileDeviceSignalSource[];
type Job = {
  native?: number;
  pickerLease?: symbol;
  linkOriginals?: boolean;
  direct?: DirectDeviceState & { lease: symbol };
  personalLease?: { ownerId: string };
  folderLease?: symbol;
  publicationRef?: string;
  checkResult?: (result: Readonly<MobileDeviceResult>) => void;
  media?: RegExp | 'text';
  limits: Record<string, unknown>;
  actor: Actor;
  created: number;
  action: MobileDeviceAction;
  result?: MobileDeviceResult;
  countOnly?: boolean;
  includeAlbums?: boolean;
  offeredFiles?: number;
  jobRef?: string;
  busy: boolean;
  plugin: Awaited<ReturnType<DeviceBundleAdmission>>;
  operation?: {
    scope: Record<string, unknown>;
    receipt: Omit<MobileOperationReceipt, 'status'>;
    releasedStatus?: MobileOperationReceipt['status'];
    releasedFailure?:
      | 'nfc_session_expired'
      | 'nfc_unverified'
      | 'file_export_incomplete'
      | 'write_unverified'
      | GrantFailure;
    saved?: Promise<void>;
  };
  page?: ReadPage;
};
type ReadPage = {
  key: string;
  action: MobileDeviceAction;
  query: string;
  created: number;
  cursor?: string;
};
function readCount(result: MobileDeviceResult) {
  if (result.status !== 'completed') return;
  const data = result.data;
  if (data) {
    if (
      'exported' in data ||
      ('outcome' in data && (data.outcome === 'added' || data.outcome === 'exists'))
    )
      return;
    if ('unit' in data) return data.value === undefined ? 0 : 1;
    if ('pending' in data) return data.pending ? 1 : 0;
    if ('jobs' in data) return data.jobs.length;
    if ('calls' in data) return data.calls.length;
    if ('files' in data) return data.files.length;
    if ('alarms' in data) return data.alarms.length;
    if ('notifications' in data) return data.notifications.length;
    if ('sessions' in data) return data.sessions.length;
    if ('devices' in data) return data.devices.length;
  }
  return (
    result.attachmentIds?.length ??
    result.events?.length ??
    result.records?.length ??
    (result.data ||
    result.contact ||
    result.attachmentId ||
    result.preview ||
    result.file ||
    result.digest
      ? 1
      : undefined)
  );
}

const launcherPersonal = (action: MobileDeviceAction) =>
  (mobileLauncherPersonal as readonly MobileDeviceAction[]).includes(action);
const personalKind = (action: MobileDeviceAction) =>
  personalDeviceKinds.find((kind) => action.startsWith(kind + '.'));
const personalExpired = {
  devicePolicy: 'policy_session_expired',
  nfcTag: 'nfc_session_expired',
  wifiSetup: 'wifi_session_expired',
  wifiNetwork: 'wifi_session_expired',
  ble: 'ble_session_expired',
  magnifier: 'magnifier_session_expired',
  phoneApp: 'communication_session_expired',
  messageApp: 'communication_session_expired',
  carrier: 'carrier_session_expired',
  screenTime: 'screen_time_session_expired',
  assistant: 'assistant_session_expired',
  screening: 'screening_session_expired',
  installer: 'installer_session_expired',
  dialer: 'dialer_session_expired'
} as const satisfies Record<PersonalKind, string>;

const downloadActions = new Set<MobileDeviceAction>([
  'downloads.start',
  'downloads.list',
  'downloads.cancel'
]);
const selectionFor = (action: MobileDeviceAction) => {
  if (action === 'photos.read' || action === 'albums.read' || action === 'photo.fetch')
    return 'photos';
  if (action === 'contacts.read') return 'contacts';
  return undefined;
};
function isGrant(action: MobileDeviceAction) {
  return action === 'access.request' || action === 'access.minimum' || action === 'access.expand';
}
type GrantFailure = 'permission_denied' | 'device_unavailable' | 'device_operation_failed';
function grantFailure(job: Job, result: NativeDeviceReply): GrantFailure | undefined {
  if (!isGrant(job.action) || result.status !== 'completed')
    return result.code === 'permission_denied' ? 'permission_denied' : 'device_operation_failed';
  const parsed = mobileDeviceValues[job.action].safeParse(result.data);
  const scope = job.operation?.scope;
  if (!scope || !parsed.success || parsed.data.permission !== scope.permission || result.code)
    return 'device_operation_failed';
  const row = parsed.data;
  scope.state = row.state;
  if (row.limitedTo) scope.limitedTo = row.limitedTo;
  if (
    row.state === 'granted' ||
    (row.state === 'limited' &&
      (job.action === 'access.request' ||
        (job.action === 'access.minimum' &&
          scope.requestedLevel &&
          row.limitedTo === scope.requestedLevel)))
  )
    return;
  return row.state === 'unavailable' ? 'device_unavailable' : 'permission_denied';
}
const accountBound = new Set<MobileDeviceAction>([
  'access.select',
  'access.minimum',
  'access.expand',
  ...downloadActions,
  'print.jobs',
  'print.cancel',
  'share.receive',
  'provider.publish',
  'provider.list',
  'provider.remove',
  'alarm.cancel',
  'alarms.read',
  'notification.schedule',
  'notifications.read',
  'notification.cancel',
  'appAlarms.read',
  'appAlarm.cancel'
]);

// Legacy tool evidence may contain unmasked messages or raw device fields.
// Never offer those persisted bytes as a fresh result after an upgrade.
const resultPolicy: Partial<Record<MobileDeviceAction, number>> = {
  'sms.read': 1,
  'mms.read': 1,
  'notifications.read': 1,
  'status.read': 1
};

/** Keep the authorization bounds for readback without retaining queries, contact
 * details, notification contents, identifiers or arbitrary action arguments. */
function operationScope(
  action: MobileDeviceAction,
  input: Record<string, unknown>,
  limits: Record<string, unknown>,
  continuation: boolean,
  rule: DeviceActionRule | undefined
) {
  const resource = mobileFileOperationScopes[action as keyof typeof mobileFileOperationScopes];
  const scope: Record<string, unknown> = resource ? { resource } : { ...limits };
  if (resultPolicy[action]) scope.resultPolicy = resultPolicy[action];
  for (const key of [
    'startAt',
    'endAt',
    'limit',
    'seconds',
    'kind',
    'countOnly',
    'includeAlbums',
    'includeSources'
  ]) {
    if (Object.hasOwn(input, key)) scope[key] = input[key];
  }
  const facts = rule?.audit?.(input);
  if (facts) {
    for (const key of requestFactKeys) {
      const value = facts[key];
      if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number')
        scope[key] = value;
    }
  }
  if (
    ['files.export', 'mail.compose', 'print.pdf'].includes(action) &&
    Array.isArray(input.additionalAttachmentIds)
  )
    scope.total = 1 + input.additionalAttachmentIds.length;
  if (isGrant(action) || action === 'access.select') scope.permission = input.permission;
  if (action === 'access.expand') {
    scope.from = input.from;
    scope.requestedLevel =
      input.from === 'read' ? 'write' : input.from === 'write' ? 'read' : 'precise';
  }
  if (input.chooseOnDevice === true) scope.chooseOnDevice = true;
  if (continuation) scope.continuation = true;
  return scope;
}

function validMedia(job: Job, type: string) {
  if (job.media instanceof RegExp) return job.media.test(type);
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu.test(type);
}

/** What a run took from the device. It never holds the content that was read. */
export type DeviceAccess = {
  domain: DeviceDomain;
  action: MobileDeviceAction;
  scope: Record<string, unknown>;
  count: number;
  truncated?: true;
  sensitivity?: 'L1' | 'L2';
  callId?: string;
};
/** Account isolation and artifact access live here; native only presents bounded system UI. */
export function openTrustedDevice(
  facility: TrustedDeviceFacility,
  storage: SelectionStorage,
  resolve: () => Promise<TrustedLocalOwnerView | null>,
  now: () => number = Date.now,
  /** Resolves true only when the person approved this exact call in KeeCo. */
  authorizeTool?: (
    run: RunRecord,
    tool: string,
    input: Record<string, unknown>,
    callId?: string
  ) => Promise<boolean>,
  admitPlugin?: DeviceBundleAdmission,
  declared: DeviceOperations = new Map(),
  recordAccess?: (run: RunRecord, access: DeviceAccess) => Promise<void>,
  stores?: DeviceStores
) {
  const { attachments } = storage;
  const jobs = new Map<string, Job>();
  const pages = new Map<string, ReadPage>();
  let closed = false;
  const native = <T>(
    operation: Parameters<TrustedDeviceFacility['call']>[0],
    input: unknown = {}
  ): T => {
    const reply = JSON.parse(facility.call(operation, JSON.stringify(input)));
    if (
      operation === 'read' &&
      (reply.error === 'folder_unavailable' || reply.error === 'folder_session_expired')
    )
      throw new Error(reply.error);
    if (reply.error) throw new Error('device_unavailable');
    return reply.value as T;
  };
  const actor = async (): Promise<Actor> => {
    const account = await resolve();
    if (closed || !account?.scope || account.scope.status !== 'active')
      throw new Error('device_account_unavailable');
    return {
      ownerId: account.ownerId,
      tenantId: account.scope.tenantId,
      userId: account.scope.userId
    };
  };
  const check = async (expected: Actor) => {
    const live = await actor();
    if (
      live.ownerId !== expected.ownerId ||
      live.tenantId !== expected.tenantId ||
      live.userId !== expected.userId
    )
      throw new Error('device_account_changed');
  };
  const finish = async (job: Job, result: MobileDeviceResult) => {
    const operation = job.operation;
    if (!stores || !operation || result.status === 'pending') return;
    // Polling can repeat, and a client always cancels its handle after consuming the result.
    const status = operation.releasedStatus ?? result.status;
    const receipt: MobileOperationReceipt = { ...operation.receipt, status };
    if (job.jobRef) {
      receipt.jobRef = job.jobRef;
      if (status === 'completed' && result.data) {
        const data = result.data;
        if ('jobs' in data && data.jobs[0]) receipt.jobState = data.jobs[0].state;
        if ('ref' in data && 'state' in data) receipt.jobState = data.state;
      }
    }
    if (status === 'failed') {
      const parsed = mobileFailureCode.safeParse(operation.releasedFailure ?? result.code);
      receipt.failureCode = parsed.success ? parsed.data : 'device_operation_failed';
    }
    operation.saved ??= (async () => {
      const entry: DeviceOperation = {
        action: job.action,
        scope: operation.scope,
        count:
          status === 'opened' && job.offeredFiles
            ? job.offeredFiles
            : job.action === 'files.export' && result.data && 'exported' in result.data
              ? result.data.exported
              : (readCount(result) ?? 0),
        ...(result.cursor ||
        result.truncated ||
        (result.data && 'truncated' in result.data && result.data.truncated)
          ? { truncated: true }
          : {}),
        receipt
      };
      const at = new Date(now());
      await stores.accesses.add(job.actor.ownerId, entry, at);
      if (receipt.source.kind === 'run')
        await stores.recordOperation?.(receipt.source.runId, entry, at);
    })();
    await operation.saved;
  };
  const releaseNative = (job: Job) => {
    if (job.native === undefined) return;
    const status = native<unknown>('release', { id: job.native });
    delete job.native;
    return status;
  };
  // An intent can complete before the first poll. Both paths record only what the receiver acknowledged.
  const settledStatus = (action: MobileDeviceAction, status: MobileOperationReceipt['status']) => {
    const rule = ruleFor(action);
    if (status === 'completed') {
      if (isPersonalDeviceHandoff(action) || action === 'access.select') return 'opened';
      if (rule?.completedAs)
        return typeof rule.completedAs === 'function'
          ? rule.completedAs(features)
          : rule.completedAs;
    }
    if (
      status === 'opened' &&
      (action === 'access.minimum' ||
        action === 'access.expand' ||
        launcherPersonal(action) ||
        action === 'usb.pick' ||
        rule?.requiresCompletion ||
        (personalKind(action) && !isPersonalDeviceHandoff(action)))
    )
      return 'failed';
    return status;
  };
  const needsWriteVerification = (action: MobileDeviceAction) =>
    [
      'event.create',
      'event.update',
      'event.delete',
      'home.set',
      'settings.set',
      'reminder.create',
      'reminder.complete',
      'reminder.location',
      'notification.schedule',
      'photo.save',
      'contact.create',
      'contact.update',
      'contact.delete'
    ].includes(action);
  const release = (id: string, job: Job) => {
    // A native permission callback can finish before the first web poll. Release alone
    // cannot distinguish a grant from a declined dialog on older bridges.
    let grantError: GrantFailure | undefined = 'device_operation_failed';
    if (!job.result && job.operation && isGrant(job.action) && job.native !== undefined) {
      try {
        grantError = grantFailure(job, native<NativeDeviceReply>('poll', { id: job.native }));
      } catch {
        /* Still release an unreadable result. */
      }
    }
    const status = releaseNative(job);
    jobs.delete(id);
    if (job.direct?.mode === 'replace' && job.operation && !job.operation.saved) {
      if (status === 'completed') job.operation.releasedStatus = 'completed';
      if (status === 'write_unverified') {
        job.operation.releasedStatus = 'failed';
        job.operation.releasedFailure = 'write_unverified';
      }
    }
    if (
      !job.result &&
      job.operation &&
      isGrant(job.action) &&
      grantError &&
      (status === 'completed' || status === 'failed')
    ) {
      job.operation.releasedStatus = 'failed';
      job.operation.releasedFailure = grantError;
      return;
    }
    if (job.operation && !job.result) {
      if (needsWriteVerification(job.action) && status === 'write_unverified') {
        job.operation.releasedStatus = 'failed';
        job.operation.releasedFailure = status;
        return;
      }
      // Release has no verified file count. A picker can have saved copies before the bridge closed.
      if (
        job.action === 'files.export' &&
        job.offeredFiles &&
        status !== 'cancelled' &&
        status !== 'failed'
      ) {
        job.operation.releasedStatus = 'failed';
        job.operation.releasedFailure = 'file_export_incomplete';
        return;
      }
      if (
        job.action === 'nfcTag.write' &&
        (status === 'completed' || status === 'failed' || status === 'nfc_session_expired')
      ) {
        job.operation.releasedStatus = 'failed';
        job.operation.releasedFailure =
          status === 'nfc_session_expired' ? status : 'nfc_unverified';
        return;
      }
      if (status === 'completed' && ruleFor(job.action)?.releaseAsHandoff) {
        job.operation.releasedStatus = 'opened';
        return;
      }
    }
    // A system handoff or write can settle before the client polls. Discarded reads
    // still count as cancelled: releasing a picker must never import its payload.
    if (
      job.operation &&
      !job.result &&
      (status === 'opened' ||
        status === 'cancelled' ||
        status === 'failed' ||
        (status === 'completed' &&
          (!Object.hasOwn(mobileDeviceSensitivity, job.action) ||
            job.action === 'settings.set' ||
            job.action === 'provider.publish' ||
            job.action === 'provider.remove') &&
          !(mobileDeviceFiles as readonly string[]).includes(job.action)))
    )
      job.operation.releasedStatus = settledStatus(job.action, status);
  };
  const prune = async () => {
    for (const [id, job] of jobs)
      if (!job.busy && now() - job.created > TTL) {
        release(id, job);
        if (!job.result || job.action === 'signals.read') await finish(job, { status: 'failed' });
      }
    for (const [key, page] of pages) if (now() - page.created > TTL) pages.delete(key);
  };
  const ios = stores?.platform === 'ios';
  const ruleFor = (action: MobileDeviceAction) => {
    const owner = declared.get(action);
    return owner && systemDevicePlugins[owner.domain]?.actions?.[action];
  };
  const schemaFor = (action: MobileDeviceAction) =>
    ruleFor(action)?.schema?.(features) ?? mobileDeviceActions[action];
  // A source has its own installation and subscription, independent of the inbox tool.
  // Pin both across a native pull or a staged read, even if the same user re-enables it.
  const scopeChanges = new Map<string, symbol>();
  // OS selections apply to the app, including across a change of KeeCo account.
  // Two different sets of photos can both report the same "limited" status.
  const selectionVersions: Record<'photos' | 'contacts', string> = {
    photos: newEntityId(),
    contacts: newEntityId()
  };
  const signalEvidence = new Map<
    string,
    { created: number; runId: string; validate: Job['plugin'] }
  >();
  const boundSession = (owner: Actor) =>
    ownerSession?.ownerId === owner.ownerId && Date.parse(ownerSession.expiresAt) > now()
      ? ownerSession
      : undefined;
  const signalPluginActive = (
    available: Awaited<ReturnType<DeviceStores['uiAvailability']>>,
    action: MobileDeviceAction = 'signals.read'
  ) => {
    const domain = declared.get(action)?.domain;
    return !!domain && available(domain, true);
  };
  const signalGrant = (source: MobileDeviceSignalSource) => {
    const grant = described().signalGrants?.[source];
    return typeof grant === 'string' && grant.length > 0 ? grant : undefined;
  };
  const signalAccess = async (
    owner: Actor,
    source: MobileDeviceSignalSource,
    scope: Record<string, unknown>
  ) => {
    if (!stores || !admitPlugin || scope.subscribed !== true) return;
    if (source === 'notifications' && (!Array.isArray(scope.apps) || !scope.apps.length)) return;
    const key = owner.ownerId + ':' + source;
    const generation = scopeChanges.get(key);
    const grant = capabilities.signalsSession ? signalGrant(source) : undefined;
    if (capabilities.signalsSession) {
      if (!boundSession(owner)) return;
      await stores.signals.reconcileGrant(owner.ownerId, source, grant);
      if (!grant) return;
    }
    const pin = await admitPlugin(signalReads[source]).catch(() => undefined);
    if (!pin) return;
    const valid = async () => {
      const live = await pin().catch(() => undefined);
      if (live?.ownerId !== owner.ownerId) return false;
      const current = await stores.scopes.read(owner.ownerId, source);
      return (
        !closed &&
        scopeChanges.get(key) === generation &&
        (!capabilities.signalsSession ||
          (!!boundSession(owner) && signalGrant(source) === grant)) &&
        JSON.stringify(current) === JSON.stringify(scope)
      );
    };
    return (await valid()) ? valid : undefined;
  };
  const start = async (
    action: MobileDeviceAction,
    raw: unknown,
    expected?: PluginComponentBinding,
    approved = false,
    run?: RunRecord,
    callId?: string,
    manual?: ReturnType<(typeof mobileDevicePayloads)['device.start']['parse']>
  ) => {
    const { target, preview, file } = manual ?? {};
    const local = !!manual && !run && !expected && !approved;
    const rule = ruleFor(action);
    const input = schemaFor(action).parse(raw);
    const mode = preview ? 'preview' : file?.mode;
    const directLease = mode ? directGeneration : undefined;
    if (mode && (run || approved || expected)) throw new Error('device_personal_only');
    if (
      file &&
      (!capabilities.directFiles ||
        action !== 'folder.fetch' ||
        preview ||
        (mode === 'replace' && stores?.platform !== 'ios') ||
        (mode === 'open' && stores?.platform !== 'android'))
    )
      throw new Error('device_unavailable');
    if (
      isGrant(action) ||
      action === 'access.select' ||
      action === 'scope.read' ||
      action === 'scope.write'
    ) {
      const value =
        isGrant(action) || action === 'access.select'
          ? 'permission' in input && input.permission
          : 'domain' in input && input.domain;
      if (typeof value !== 'string' || !declared.get(action)?.requestable?.includes(value))
        throw new Error('device_unavailable');
    }
    const exportLease = action === 'files.export' ? folderGeneration : undefined;
    const folderLease = folderActions.has(action) ? folderGeneration : undefined;
    if ('includeAlbums' in input && input.includeAlbums && !photoBreakdown)
      throw new Error('device_unavailable');
    const nativeInput: Record<string, unknown> = {
      ...input,
      ...(preview || (local && action === 'folder.list') ? { preview: true } : {}),
      // The native side takes instants as epoch milliseconds: startAt becomes startMs, at becomes atMs.
      ...Object.fromEntries(
        Object.entries(input)
          .filter(([key, value]) => /(^a|A)t$/u.test(key) && typeof value === 'string')
          .map(([key, value]) => [`${key.slice(0, -2) || 'at'}Ms`, Date.parse(value as string)])
      ),
      ...(Object.hasOwn(mobileDeviceReads, action)
        ? { limit: (input as { limit?: number }).limit ?? mobileDevicePageSize }
        : {})
    };
    if (file)
      nativeInput.file =
        file.mode === 'replace'
          ? {
              mode: file.mode,
              expectedDigest: file.expectedDigest,
              data: encodeBase64Text(new TextEncoder().encode(file.text))
            }
          : file;
    if (rule?.nativeTimeWindow) {
      delete nativeInput.startAt;
      delete nativeInput.endAt;
      if (!run) nativeInput.onDeviceOnly = true;
    }
    await prune();
    const owner = await actor();
    const manualPicker = local && action === 'file.pick';
    const pickerLease = manualPicker ? directGeneration : undefined;
    const linkOriginals = manualPicker && !manual.importCopy;
    if (!admitPlugin) throw new Error('device_plugin_unavailable');
    if (target && target.ownerId !== owner.ownerId) throw new Error('device_account_changed');
    const personal = personalKind(action);
    const localControl = launcherPersonal(action) || action === 'usb.pick';
    if (localControl && (run || !target)) throw new Error('device_personal_only');
    if (personal && (run || !personalBindings.has(personal)))
      throw new Error('device_personal_only');
    const binding = await admitPlugin(action, expected);
    const admission = await binding();
    if (admission.ownerId !== owner.ownerId) throw new Error('device_account_changed');
    if (target && admission.binding.installationId !== target.installationId)
      throw new Error('device_plugin_changed');
    const domain = mobileDeviceScoped[action];
    const selection = selectionFor(action);
    const selecting = action === 'access.select';
    const minimum = action === 'access.minimum';
    const requestedLevel =
      minimum && 'permission' in input && stores?.platform
        ? mobileMinimumLevel(stores.platform, input.permission)
        : undefined;
    if (minimum && !requestedLevel) throw new Error('device_unavailable');
    const expanding = action === 'access.expand';
    if (expanding && stores?.platform !== 'android') throw new Error('device_unavailable');
    if ((selecting || isGrant(action)) && run) throw new Error('device_personal_only');
    const change =
      (selecting || isGrant(action)) &&
      'permission' in input &&
      (input.permission === 'photos' || input.permission === 'contacts')
        ? input.permission === 'photos'
          ? 'photos'
          : 'contacts'
        : undefined;
    if (
      (change || selection) &&
      [...jobs.values()].some(
        (job) =>
          (job.action === 'access.select' || isGrant(job.action)) &&
          !job.result &&
          (selecting || job.operation?.scope.permission === (change ?? selection))
      )
    )
      throw new Error('device_busy');
    const scopeKey = selection ?? (domain && owner.ownerId + ':' + domain);
    const version = selection
      ? selectionVersions[selection]
      : scopeKey && scopeChanges.get(scopeKey);
    const plugin = scopeKey
      ? async () => {
          const live = await binding();
          if ((selection ? selectionVersions[selection] : scopeChanges.get(scopeKey)) !== version)
            throw new Error('device_scope_changed');
          return live;
        }
      : binding;
    let limits: Record<string, unknown> = {};
    let outsideScope = false;
    if (domain) {
      // A domain with a scope is not read when the scope cannot be: the person's limit is the bound.
      if (!stores) throw new Error('device_scope_unavailable');
      const selected =
        domain === 'calendar' || domain === 'notifications'
          ? await stores.scopes.readSelection(owner.ownerId, domain)
          : undefined;
      limits = mobileDeviceScopes[domain].parse(
        selected?.limits ?? (await stores.scopes.read(owner.ownerId, domain))
      );
      if (typeof limits.days === 'number')
        nativeInput.startMs = Math.max(
          typeof nativeInput.startMs === 'number' ? nativeInput.startMs : 0,
          now() - limits.days * 86400000
        );
      if (limits.serviceOnly) nativeInput.serviceOnly = true;
      if (Array.isArray(limits.calendars)) nativeInput.calendars = limits.calendars;
      if (limits.approximate) nativeInput.approximate = true;
      if (domain === 'notifications') {
        const apps = Array.isArray(limits.apps) ? limits.apps : [];
        const asked = (input as { app?: string }).app;
        outsideScope = asked ? !apps.includes(asked) : !apps.length;
        nativeInput.apps = apps;
      }
      if (selected) limits = { ...scopeSummary(domain, limits), scopeVersion: selected.version };
    }
    if (jobs.size >= 4) throw new Error('device_busy');
    const operationFor = (
      id: string,
      scope: Record<string, unknown>
    ): NonNullable<Job['operation']> => ({
      scope,
      receipt: {
        requestId: id,
        component: admission.binding,
        deviceId: admission.deviceId,
        platform: stores?.platform ?? 'mobile',
        source: run
          ? {
              kind: 'run',
              runId: run.id,
              ...(callId ? { callId } : {}),
              approvedInKeeCo: approved
            }
          : { kind: 'manual' }
      }
    });
    // A host-side result needs the same installation binding as a native request.
    const settled = (
      result: MobileDeviceResult,
      validate = plugin,
      operation?: Job['operation']
    ) => {
      const id = operation?.receipt.requestId ?? newEntityId();
      const tracked =
        operation ??
        (mobileTrackedActions.includes(action)
          ? operationFor(id, operationScope(action, input, limits, false, rule))
          : undefined);
      jobs.set(id, {
        plugin: validate,
        limits,
        actor: owner,
        created: now(),
        action,
        busy: false,
        ...(tracked ? { operation: tracked } : {}),
        result
      });
      return { id };
    };
    if (outsideScope) return settled({ status: 'failed', code: 'outside_scope' });
    if (
      manualPicker &&
      ((linkOriginals && capabilities.linkOriginals !== true) || !boundSession(owner))
    )
      return settled({ status: 'failed', code: 'file_original_unavailable' });
    if (action === 'scope.read' || action === 'scope.write') {
      if (!stores) throw new Error('device_scope_unavailable');
      const request = mobileDeviceActions['scope.write'].parse({ scope: {}, ...input });
      if (action === 'scope.write') {
        if (
          (request.domain === 'sms' || request.domain === 'calls') &&
          'subscribed' in request.scope &&
          request.scope.subscribed === true &&
          described().communicationSignalsPaused
        )
          return settled({ status: 'failed', code: 'communication_signals_paused' });
        const { domain, scope } = request;
        const operation = operationFor(newEntityId(), scopeSummary(domain, scope));
        if (
          'subscribed' in scope &&
          scope.subscribed === true &&
          (await stores.scopes.read(owner.ownerId, domain)).subscribed !== true
        ) {
          const active = await stores.uiAvailability();
          if (
            !signalPluginActive(active) ||
            !signalPluginActive(active, signalReads[domain as MobileDeviceSignalSource])
          ) {
            return settled({ status: 'failed', code: 'outside_scope' }, plugin, operation);
          }
        }
        const key = owner.ownerId + ':' + domain;
        const signalSource = Object.hasOwn(signalReads, domain);
        await check(owner);
        await plugin();
        // Invalidate reads both before the write and after its transaction commits. A
        // request admitted during the write may still have observed the previous range.
        scopeChanges.set(key, Symbol());
        try {
          await stores.scopes.write(owner.ownerId, domain, scope, new Date(now()), {
            operation: {
              scope: operation.scope,
              action,
              count: 0,
              receipt: { ...operation.receipt, status: 'completed' }
            }
          });
          operation.saved = Promise.resolve();
        } finally {
          scopeChanges.set(key, Symbol());
          for (const [key, page] of pages) {
            if (domain === 'recipients' || domain === mobileDeviceScoped[page.action])
              pages.delete(key);
          }
          if (signalSource) {
            if (domain === 'notifications' && capabilities.signalsClear) native('signals.clear');
            if (collecting) collectionChanged = true;
            else void collect();
          }
        }
        return settled(
          { status: 'completed', data: { scope: await stores.scopes.read(owner.ownerId, domain) } },
          plugin,
          operation
        );
      }
      return settled({
        status: 'completed',
        data: { scope: await stores.scopes.read(owner.ownerId, request.domain) }
      });
    }
    if (action === 'accesses.read') {
      if (!stores) throw new Error('device_scope_unavailable');
      const request = mobileDeviceActions['accesses.read'].parse(input);
      return settled({
        status: 'completed',
        records: await stores.accesses.recent(owner.ownerId, request.actions, request.limit ?? 50)
      });
    }
    if (action === 'signals.read') {
      if (!stores) throw new Error('device_scope_unavailable');
      const request = mobileDeviceActions['signals.read'].parse(input);
      const available = await stores.uiAvailability();
      const checks = new Map<MobileDeviceSignalSource, () => Promise<boolean>>();
      for (const source of request.source ? [request.source] : signalSources) {
        const domain = declared.get(signalReads[source])?.domain;
        if (!domain || !available(domain, true)) continue;
        const scope = await stores.scopes.read(owner.ownerId, source);
        const valid = await signalAccess(owner, source, scope);
        if (valid) checks.set(source, valid);
      }
      const generation = signalGeneration;
      const versions = [...checks.keys()].map(
        (source) =>
          [owner.ownerId + ':' + source, scopeChanges.get(owner.ownerId + ':' + source)] as const
      );
      const current = () =>
        !closed &&
        generation === signalGeneration &&
        versions.every(([key, version]) => scopeChanges.get(key) === version);
      await plugin();
      for (const valid of checks.values())
        if (!(await valid())) throw new Error('device_scope_changed');
      const taken = await stores.signals.take(
        owner.ownerId,
        [...checks.keys()],
        request.limit ?? 50,
        current,
        now()
      );
      const sources = new Set(taken.signals.map((item) => item.source));
      const validate = async () => {
        const live = await plugin();
        for (const source of sources)
          if (!(await checks.get(source)?.())) throw new Error('device_plugin_changed');
        if (generation !== signalGeneration) throw new Error('device_scope_changed');
        return live;
      };
      const id = newEntityId();
      const operation = operationFor(id, {
        sources: [...sources],
        ...(request.source ? { source: request.source } : {}),
        ...(run ? { requestId: id } : {})
      });
      // Only the current session can validate the original source installations.
      // Keep the checks briefly, never the content of the inbox.
      if (run && sources.size) {
        for (const [ref, entry] of signalEvidence)
          if (now() - entry.created > TTL || signalEvidence.size >= 200) signalEvidence.delete(ref);
        signalEvidence.set(id, { created: now(), runId: run.id, validate });
      }
      return settled(
        {
          status: 'completed',
          records: taken.signals as NonNullable<MobileDeviceResult['records']>,
          ...(taken.more ? { truncated: true } : {})
        },
        validate,
        operation
      );
    }
    // Reserve the owner slot before asynchronous attachment reads.
    const id = newEntityId();
    let page: ReadPage | undefined;
    let continuation = false;
    if (
      run &&
      expected &&
      Object.hasOwn(mobileDeviceReads, action) &&
      declared.get(action)?.effect === 'none'
    ) {
      const { cursor, limit: _limit, ...filter } = input as Record<string, unknown>;
      const key = JSON.stringify([run.id, action]);
      const query = JSON.stringify([
        owner,
        expected,
        run.binding?.model?.identifier,
        run.binding?.model?.modelCatalogId,
        filter,
        limits
      ]);
      const previous = pages.get(key);
      continuation =
        typeof cursor === 'string' && previous?.query === query && previous.cursor === cursor;
      // Consume the cursor before dispatch. Only an audited result can enable the next page.
      page = { key, action, query, created: now() };
      pages.set(key, page);
    }
    // Only the trusted tool path supplies a live run, component and call ID.
    // A model-selected tool outside the user's request still needs device review.
    const agentRead = !!(
      page &&
      !approved &&
      callId &&
      stores?.platform &&
      run?.binding?.model?.identifier &&
      run.input.prompt &&
      Object.hasOwn(mobileAgentReads, action) &&
      !('cursor' in input) &&
      !('album' in input) &&
      mobileDeviceDiscovery(run.input.prompt).requestsRead(`device.${action}`, input, now())
    );
    const submitJob =
      action === 'installer.install' ||
      action === 'downloads.start' ||
      (action === 'print.pdf' && trackPrinting);
    const jobRef = submitJob
      ? id
      : (downloadActions.has(action) ||
            action === 'installer.jobs' ||
            action === 'print.jobs' ||
            action === 'print.cancel') &&
          'ref' in input
        ? input.ref
        : undefined;
    const job: Job = {
      ...(pickerLease ? { pickerLease, linkOriginals } : {}),
      ...(directLease && mode ? { direct: { mode, offset: 0, lease: directLease } } : {}),
      ...(jobRef ? { jobRef } : {}),
      ...(rule?.expect && { checkResult: rule.expect(input) }),
      ...(rule?.media && { media: rule.media(input) }),
      plugin,
      ...(action === 'provider.publish' ? { publicationRef: newEntityId() } : {}),
      ...(page ? { page } : {}),
      ...('countOnly' in input && input.countOnly ? { countOnly: true } : {}),
      ...('includeAlbums' in input && input.includeAlbums ? { includeAlbums: true } : {}),
      limits,
      actor: owner,
      created: now(),
      action,
      busy: true
    };
    if (mobileTrackedActions.includes(action))
      job.operation = operationFor(id, operationScope(action, input, limits, !!continuation, rule));
    if (file && job.operation) job.operation.scope.fileMode = file.mode;
    if (agentRead && job.operation?.receipt.source.kind === 'run')
      job.operation.receipt.source.agentRead = true;
    if (requestedLevel && job.operation) job.operation.scope.requestedLevel = requestedLevel;
    if (selection && run && job.operation) job.operation.scope.selectionId = version;
    jobs.set(id, job);
    try {
      if (job.direct || pickerLease) {
        await check(owner);
        await job.plugin();
        if (
          jobs.get(id) !== job ||
          (pickerLease ?? directLease) !== directGeneration ||
          !boundSession(owner)
        )
          throw new Error('device_expired');
      }
      let exportDeadline: number | undefined;
      if (exportLease) {
        // The web view may stop polling while the system picker is open.
        job.folderLease = exportLease;
        if (!ownerSession || folderExpired(job)) throw new Error('folder_session_expired');
        exportDeadline = Date.parse(ownerSession.expiresAt);
      }
      if (folderLease) {
        if (!bindFolders(owner.ownerId, folderLease)) {
          job.result = { status: 'failed', code: 'folder_session_expired' };
          await finish(job, job.result);
          return { id };
        }
        job.folderLease = folderLease;
      }
      if (personal) {
        if (
          ownerSession?.ownerId !== owner.ownerId ||
          Date.parse(ownerSession.expiresAt) <= now()
        ) {
          job.result = {
            status: 'failed',
            code: personalExpired[personal]
          };
          await finish(job, job.result);
          return { id };
        }
        setPersonalSession(personal, true);
        const lease = activeOwners.get(personal);
        if (!lease) throw new Error('device_expired');
        job.personalLease = lease;
      }
      if (downloadActions.has(action)) {
        if (
          !capabilities.jobsSession ||
          ownerSession?.ownerId !== owner.ownerId ||
          Date.parse(ownerSession.expiresAt) <= now()
        ) {
          job.result = { status: 'failed', code: 'job_session_expired' };
          await finish(job, job.result);
          return { id };
        }
        bindJobsSession(ownerSession.ownerId, ownerSession.expiresAt);
        downloadsOwner = owner.ownerId;
      }
      if (change) {
        selectionVersions[change] = newEntityId();
        for (const [key, page] of pages)
          if (selectionFor(page.action) === change) pages.delete(key);
      }
      job.native = native<number>('start', {
        action,
        input: nativeInput,
        ...(agentRead ? { agentRead: true } : {}),
        ...(exportDeadline !== undefined ? { expiresAt: exportDeadline } : {}),
        ...(job.publicationRef ? { publicationRef: job.publicationRef } : {}),
        ...(submitJob ? { jobRef: id } : {}),
        ...(linkOriginals ? { linkOriginals: true } : {}),
        ...(accountBound.has(action) ||
        submitJob ||
        personal ||
        localControl ||
        folderLease ||
        linkOriginals
          ? { accountScope: owner.ownerId }
          : {}),
        ...(continuation ? { continuation: true } : {}),
        ...(selecting ||
        minimum ||
        expanding ||
        localControl ||
        (personal &&
          ['magnifier', 'devicePolicy', 'wifiSetup', 'wifiNetwork', 'ble', 'nfcTag'].includes(
            personal
          ))
          ? { personal: true }
          : {}),
        ...(approved &&
        !('chooseOnDevice' in input) &&
        !('cursor' in input) &&
        !('album' in input) &&
        (mobileDeviceApprovable as readonly string[]).includes(action)
          ? { approved: true }
          : {})
      });
      if ('attachmentId' in input && input.attachmentId) {
        const ids = [
          input.attachmentId,
          ...('additionalAttachmentIds' in input ? (input.additionalAttachmentIds ?? []) : [])
        ];
        const files = [];
        const seen = new Set<string>();
        let offset = 0;
        for (const attachmentId of ids) {
          const { metadata, reader } = await attachments.openReader(owner, attachmentId);
          try {
            // A historical alias and a current ID can refer to the same immutable file.
            if (seen.has(metadata.artifactId)) throw new Error('duplicate_attachment');
            seen.add(metadata.artifactId);
            if (
              (action === 'photo.save' &&
                !/^image\/(png|jpeg|gif|webp|heic|heif)$/u.test(metadata.mediaType)) ||
              (['files.export', 'mail.compose', 'print.pdf'].includes(action) &&
                (!Number.isSafeInteger(metadata.sizeBytes) || metadata.sizeBytes <= 0)) ||
              offset + metadata.sizeBytes > LIMIT
            ) {
              if (!['file.share', 'files.export', 'print.pdf', 'mail.compose'].includes(action))
                throw new Error('device_image_required');
              releaseNative(job);
              job.result = { status: 'failed', code: 'file_unavailable_or_too_large' };
              return { id };
            }
            const invalidPDF =
              action === 'print.pdf' &&
              metadata.mediaType !== 'application/pdf' &&
              !/\.pdf$/iu.test(metadata.name);
            if (invalidPDF) {
              releaseNative(job);
              job.result = { status: 'failed', code: 'invalid_pdf' };
              return { id };
            }
            const end = offset + metadata.sizeBytes;
            for (;;) {
              const chunk = await reader.next();
              if (chunk.done) break;
              await check(owner);
              await job.plugin();
              if (jobs.get(id) !== job || folderExpired(job)) throw new Error('device_expired');
              if (!chunk.value.length || offset + chunk.value.length > end)
                throw new Error('device_incomplete');
              native('append', { id: job.native, offset, data: encodeBase64Text(chunk.value) });
              offset += chunk.value.length;
            }
            if (offset !== end) throw new Error('device_incomplete');
            files.push({
              mediaType: metadata.mediaType,
              sizeBytes: metadata.sizeBytes,
              name: metadata.name.replace(/[\\/\p{Cc}]/gu, '_').slice(0, 180)
            });
          } finally {
            await reader.close();
          }
        }
        if (['file.share', 'files.export', 'print.pdf', 'mail.compose'].includes(action)) {
          if (run && authorizeTool) await authorizeTool(run, `device.${action}`, input, callId);
        }
        await check(owner);
        await job.plugin();
        if (jobs.get(id) !== job || folderExpired(job)) throw new Error('device_expired');
        if (['file.share', 'files.export', 'print.pdf', 'mail.compose'].includes(action))
          job.offeredFiles = files.length;
        native('present', {
          id: job.native,
          ...(files.length > 1
            ? { files }
            : { mediaType: files[0]!.mediaType, name: files[0]!.name })
        });
      }
      return { id };
    } catch (error) {
      release(id, job);
      await finish(job, { status: 'failed' });
      throw error;
    } finally {
      job.busy = false;
    }
  };
  const owned = async (id: string, cleanup = false) => {
    await prune();
    const job = jobs.get(id);
    if (!job) throw new Error('device_expired');
    try {
      await check(job.actor);
      if (!cleanup) await job.plugin();
    } catch (error) {
      release(id, job);
      if (!job.result || job.action === 'signals.read')
        await finish(job, { status: 'failed', code: 'outside_scope' });
      throw error;
    }
    if (jobs.get(id) !== job) throw new Error('device_expired');
    return job;
  };
  const pollNative = async (id: string, job: Job): Promise<MobileDeviceResult> => {
    if (job.busy) return { status: 'pending' };
    if (job.result) return job.result;
    job.busy = true;
    try {
      const result = native<NativeDeviceReply>('poll', { id: job.native });
      if (result.status === 'pending') return { status: 'pending' };
      if (job.action === 'assistant.take' && result.status === 'completed') {
        // Only the native claim can hold the selection. The general job cache can
        // outlive the role, the two-minute claim and the receiving composer.
        const selection = mobileDeviceValues['assistant.take'].parse(result.data);
        job.result = { status: 'completed', data: { pending: false } };
        if (selection.pending) {
          await check(job.actor);
          await job.plugin();
          if (jobs.get(id) !== job) throw new Error('device_expired');
          // Android checks the live role, session and claim again on release.
          if (releaseNative(job) !== 'completed') {
            job.result = { status: 'failed', code: 'assistant_session_expired' };
            return job.result;
          }
          await finish(job, { status: 'completed', data: { pending: true } });
          await check(job.actor);
          await job.plugin();
          if (jobs.get(id) !== job) throw new Error('device_expired');
          return { status: 'completed', data: selection };
        }
        releaseNative(job);
        return job.result;
      }
      if (
        (mobileDeviceFiles as readonly string[]).includes(job.action) &&
        result.status === 'completed' &&
        job.media !== 'text'
      ) {
        job.result = await importDeviceSelection(
          storage,
          job.actor,
          id,
          job.action,
          result,
          (type) => validMedia(job, type),
          (offset) => native<string>('read', { id: job.native, offset }),
          async () => {
            await check(job.actor);
            await job.plugin();
            if (
              jobs.get(id) !== job ||
              folderExpired(job) ||
              (job.pickerLease &&
                (job.pickerLease !== directGeneration || !boundSession(job.actor)))
            )
              throw new Error('device_expired');
          },
          job.linkOriginals ? job.native : undefined
        );
      } else {
        if (!['completed', 'opened', 'cancelled', 'failed'].includes(result.status))
          throw new Error('device_invalid_result');
        const status = settledStatus(job.action, result.status);
        job.result = { status, ...(result.code ? { code: result.code } : {}) };
        if (
          result.status === 'completed' &&
          stores?.platform === 'android' &&
          result.data != null &&
          Object.hasOwn(mobileHandoffFeedback, job.action)
        ) {
          // A chooser callback proves selection only. Reject arbitrary destination details.
          const feedback = mobileHandoffFeedback[
            job.action as keyof typeof mobileHandoffFeedback
          ].safeParse(result.data);
          if (feedback.success && job.operation) {
            const evidence = feedback.data;
            if (!('key' in evidence) || evidence.key === job.operation.scope.settingKey) {
              job.result.data = evidence;
              job.operation.scope.feedback = evidence;
            }
          }
        }
        if (result.status === 'completed' && job.action === 'contact.pick')
          job.result.contact = mobileContact.parse(result.contact);
        if (result.status === 'completed' && job.action === 'calendar.list') {
          job.result.events = mobileCalendarEvent.array().max(100).parse(result.events);
          job.result.truncated = result.truncated === true;
        }
        if (result.status === 'completed' && Object.hasOwn(mobileDeviceReads, job.action)) {
          job.result.records = mobileDeviceReads[job.action as keyof typeof mobileDeviceReads]
            .array()
            .max(100)
            .parse(result.records);
          if (job.countOnly && (job.result.records.length || result.cursor !== undefined))
            throw new Error('device_unexpected_records');
          if (job.countOnly || result.totalCount !== undefined) {
            const count = result.totalCount;
            if (
              typeof count !== 'number' ||
              !Number.isSafeInteger(count) ||
              count < job.result.records.length
            )
              throw new Error('device_invalid_count');
            job.result.totalCount = count;
          }
          if (job.includeAlbums) {
            const { photoCount, videoCount, totalCount } = result;
            if (
              typeof photoCount !== 'number' ||
              !Number.isSafeInteger(photoCount) ||
              photoCount < 0 ||
              typeof videoCount !== 'number' ||
              !Number.isSafeInteger(videoCount) ||
              videoCount < 0 ||
              totalCount !== photoCount + videoCount
            )
              throw new Error('device_invalid_count');
            const albums = mobileAlbumCount.array().max(100).parse(result.albums);
            if (albums.some((album) => album.count > totalCount))
              throw new Error('device_invalid_count');
            Object.assign(job.result, {
              photoCount,
              videoCount,
              albums,
              ...(result.truncated === true ? { truncated: true } : {})
            });
          }
          if (result.cursor !== undefined)
            job.result.cursor = mobileDeviceCursor.parse(result.cursor);
          if (job.limits.serviceOnly && (job.action === 'sms.read' || job.action === 'mms.read'))
            job.result.records = job.result.records.filter(
              (item) => 'number' in item && serviceAddress(item.number)
            );
          if (['sms.read', 'mms.read', 'systemNotifications.read'].includes(job.action))
            job.result.records = job.result.records.map(withoutVerificationCode);
        }
        if (result.status === 'completed' && Object.hasOwn(mobileDeviceValues, job.action))
          job.result.data = mobileDeviceValues[job.action as keyof typeof mobileDeviceValues].parse(
            result.data
          );
        if (result.status === 'completed' && isGrant(job.action)) {
          const failure = grantFailure(job, result);
          if (failure) job.result = { status: 'failed', code: failure };
        }
        if (job.action === 'files.export') {
          if (
            status === 'completed' ||
            (status === 'failed' && result.code === 'file_export_incomplete')
          ) {
            const progress = mobileFileExportProgress.parse(result.data);
            if (
              progress.total !== job.offeredFiles ||
              (status === 'completed') !== (progress.exported === progress.total) ||
              (status === 'completed' && result.code)
            )
              throw new Error('device_invalid_result');
            job.result.data = progress;
          } else if (status === 'opened' || result.data != null)
            throw new Error('device_invalid_result');
        }
        if (result.status === 'completed' && job.action === 'print.pdf' && job.jobRef)
          job.result.data = mobilePrintSubmission.parse(result.data);
        job.checkResult?.(job.result);
        const summary = ruleFor(job.action)?.verify?.(job.result, job.operation?.scope);
        if (summary && job.operation) Object.assign(job.operation.scope, summary);
        const data = job.result.data;
        if (
          data &&
          'held' in data &&
          data.held &&
          stores &&
          (job.action.startsWith('assistant.') || described().communicationSignalsPaused)
        ) {
          // Settings can return before the next scheduled collection, or the OS
          // can stop the process immediately when the role is removed.
          for (const source of ['sms', 'calls'] as const)
            await stores.signals.pause(job.actor.ownerId, source);
        }
        if (data && 'jobs' in data) {
          const refs = new Set(data.jobs.map((item) => item.ref));
          if (
            refs.size !== data.jobs.length ||
            (job.jobRef && (data.truncated || data.jobs.some((item) => item.ref !== job.jobRef)))
          )
            throw new Error('device_job_target_changed');
        }
        if (job.jobRef && data && 'ref' in data && data.ref !== job.jobRef)
          throw new Error('device_job_target_changed');
        if (job.result.data && 'notifications' in job.result.data) {
          job.result.data.notifications = job.result.data.notifications.map((item) => ({
            ...item,
            title: withoutVerificationCode(item).title
          }));
        }
        if (job.limits.approximate && job.result.data && 'latitude' in job.result.data)
          job.result.data = {
            ...job.result.data,
            latitude: Math.round(job.result.data.latitude * 100) / 100,
            longitude: Math.round(job.result.data.longitude * 100) / 100,
            accuracyMeters: Math.max(job.result.data.accuracyMeters, 1000)
          };
        if (
          job.publicationRef &&
          result.status === 'completed' &&
          job.publicationRef !== result.ref
        )
          throw new Error('provider_reference_changed');
        if (
          result.status === 'completed' &&
          (mobileDeviceWrites as readonly string[]).includes(job.action)
        )
          job.result.ref = mobileDeviceReference.parse(result.ref);
      }
      await job.plugin();
      releaseNative(job);
      return job.result;
    } catch (error) {
      if (jobs.get(id) !== job) throw error;
      const outcome = releaseNative(job);
      const writeUnverified =
        needsWriteVerification(job.action) &&
        (outcome === 'write_unverified' ||
          outcome === 'completed' ||
          job.result?.status === 'completed');
      const fileFailure =
        error instanceof Error &&
        ((job.action === 'folder.fetch' &&
          (error.message === 'folder_unavailable' || error.message === 'folder_session_expired')) ||
          (job.action === 'file.pick' && error.message === 'file_original_unavailable'));
      job.result = {
        status: 'failed',
        code: writeUnverified
          ? 'write_unverified'
          : job.action === 'files.export'
            ? 'file_export_incomplete'
            : fileFailure
              ? error.message
              : job.action === 'nfcTag.write'
                ? 'nfc_unverified'
                : (ruleFor(job.action)?.unverified ?? 'device_operation_failed')
      };
      return job.result;
    } finally {
      // Do not retain the submitted values used to match a receipt after the native job has settled.
      if (job.result) delete job.checkResult;
      job.busy = false;
    }
  };
  const pollDirect = async (
    id: string,
    job: Job,
    state: NonNullable<Job['direct']>,
    offset = 0
  ): Promise<MobileDeviceResult> => {
    if (job.busy) return { status: 'pending' };
    const current = () =>
      jobs.get(id) === job &&
      state.lease === directGeneration &&
      boundSession(job.actor) &&
      !folderExpired(job) &&
      now() - job.created <= TTL;
    job.busy = true;
    let keep = false;
    try {
      if (job.result) return job.result;
      if (offset !== state.offset || !current()) throw new Error('device_expired');
      const reply = native<NativeDeviceReply>('poll', { id: job.native });
      if (reply.status === 'pending') {
        keep = true;
        return { status: 'pending' };
      }
      if (reply.status !== 'completed' && reply.status !== 'opened') {
        const code = mobileFailureCode.safeParse(reply.code);
        const result: MobileDeviceResult =
          reply.status === 'cancelled'
            ? { status: 'cancelled' }
            : { status: 'failed', code: code.success ? code.data : 'device_operation_failed' };
        await finish(job, result);
        return result;
      }
      const result = directDeviceResult(
        state,
        reply,
        (type) => validMedia(job, type),
        (offset) => native<string>('read', { id: job.native, offset })
      );
      await finish(job, result);
      await check(job.actor);
      await job.plugin();
      if (!current()) throw new Error('device_expired');
      keep = (result.preview ?? result.file)?.done === false;
      return result;
    } catch {
      const result = {
        status: 'failed' as const,
        code: folderExpired(job)
          ? 'folder_session_expired'
          : state.mode === 'replace'
            ? 'write_unverified'
            : 'device_operation_failed'
      };
      await finish(job, result);
      return result;
    } finally {
      job.busy = false;
      if (!keep && jobs.get(id) === job) release(id, job);
    }
  };
  const poll = async (id: string, offset?: number): Promise<MobileDeviceResult> => {
    const job = await owned(id);
    if (job.direct) return pollDirect(id, job, job.direct, offset);
    if (offset !== undefined) throw new Error('device_invalid_request');
    const kind = personalKind(job.action);
    // A later login by the same owner cannot authorize replay of a previous session's data.
    const expired = () =>
      folderExpired(job)
        ? { status: 'failed' as const, code: 'folder_session_expired' as const }
        : kind &&
            job.personalLease &&
            (activeOwners.get(kind) !== job.personalLease ||
              !ownerSession ||
              Date.parse(ownerSession.expiresAt) <= now() ||
              jobs.get(id) !== job)
          ? {
              status: 'failed' as const,
              code:
                job.action === 'nfcTag.write' && job.result?.code === 'nfc_unverified'
                  ? job.result.code
                  : personalExpired[kind]
            }
          : undefined;
    const stale = expired();
    if (stale) {
      release(id, job);
      const result = { ...stale, code: job.operation?.releasedFailure ?? stale.code };
      await finish(job, result);
      return result;
    }
    const received = await pollNative(id, job);
    const result = expired() ?? received;
    await finish(job, result);
    if (
      mobileDeviceScoped[job.action] ||
      selectionFor(job.action) ||
      job.action === 'signals.read'
    ) {
      await check(job.actor);
      await job.plugin();
    }
    return expired() ?? result;
  };
  const cancel = async (id: string) => {
    const job = await owned(id, true);
    if (job.busy && !job.direct) throw new Error('device_busy');
    release(id, job);
    if (!job.result || job.action === 'signals.read') await finish(job, { status: 'cancelled' });
    if (job.operation)
      return { status: job.result?.status ?? job.operation.releasedStatus ?? 'cancelled' };
    return { status: 'cancelled' as const };
  };
  const described = () =>
    native<{
      actions: string[];
      shared?: boolean;
      foldersSession?: boolean;
      assistantPending?: boolean;
      communicationSignalsPaused?: boolean;
      signalsClear?: boolean;
      signalsSession?: boolean;
      signalGrants?: Partial<Record<MobileDeviceSignalSource, string>>;
    }>('describe');
  let collecting = false;
  let collectionChanged = false;
  let signalGeneration = 0;
  const revokeSignals = (source?: 'inbox' | MobileDeviceSignalSource) => {
    if (closed) return;
    if (!source || source === 'inbox') {
      signalGeneration++;
      signalEvidence.clear();
    }
    if (collecting && (!source || source === 'inbox')) collectionChanged = true;
    if (capabilities.signalsClear && source !== 'sms' && source !== 'calls')
      native('signals.clear');
    // A quick re-enable can beat the next poll. Forget only the affected source.
    if (source && stores)
      return actor().then(
        async (owner) => {
          for (const item of source === 'inbox' ? signalSources : [source]) {
            scopeChanges.set(owner.ownerId + ':' + item, Symbol());
            await stores.signals.forget(owner.ownerId, item);
          }
        },
        () => undefined
      );
  };
  let collector: ReturnType<typeof setInterval> | undefined;
  function scheduleCollection(needed: boolean) {
    if (!needed || closed) {
      if (collector !== undefined) clearInterval(collector);
      collector = undefined;
    } else if (
      collector === undefined &&
      stores &&
      admitPlugin &&
      typeof setInterval === 'function'
    ) {
      collector = setInterval(() => void collect(), 60000);
      collector.unref?.();
    }
  }
  /** Whether the native collector last heard of any subscription, so that ending the last one
   * reaches it once. */
  let subscribed = true;
  /** Brings what arrived for the subscribed domains into the inbox. Nobody confirms a collection:
   * the person's standing subscription is its authority, and its scope its bound. */
  const collect = async (device?: ReturnType<typeof described>) => {
    if (collecting || closed || !stores || !admitPlugin) return;
    collecting = true;
    try {
      const current = device ?? described();
      if (!current.actions.includes('signals.pull')) return scheduleCollection(false);
      const owner = await actor();
      const input: Record<string, unknown> = {};
      let serviceOnly = false;
      const generation = signalGeneration;
      const session = boundSession(owner);
      if (capabilities.signalsSession && !session) return scheduleCollection(true);
      const guards = new Map<MobileDeviceSignalSource, () => boolean>();
      const cursors = new Map<string, number>();
      const checks = new Map<MobileDeviceSignalSource, () => Promise<boolean>>();
      let requested = false;
      let inbox: Awaited<ReturnType<DeviceBundleAdmission>> | undefined;
      let available: Awaited<ReturnType<DeviceStores['uiAvailability']>> | undefined;
      for (const source of signalSources) {
        const key = owner.ownerId + ':' + source;
        const version = scopeChanges.get(key);
        const currentGrant = () =>
          !closed &&
          generation === signalGeneration &&
          scopeChanges.get(key) === version &&
          (!capabilities.signalsSession || !!boundSession(owner));
        guards.set(source, currentGrant);
        const scope = await stores.scopes.read(owner.ownerId, source);
        // A standing source subscription cannot authorize the separate inbox plugin.
        if (!requested && scope.subscribed === true) {
          requested = true;
          available = await stores.uiAvailability();
          if (signalPluginActive(available))
            inbox = await admitPlugin('signals.read').catch(() => undefined);
        }
        const sourceValid =
          inbox &&
          available &&
          signalPluginActive(available, signalReads[source]) &&
          (await signalAccess(owner, source, scope));
        const pin = inbox;
        const valid =
          sourceValid && pin
            ? async () => {
                if (!(await sourceValid())) return false;
                const live = await pin().catch(() => undefined);
                return (
                  live?.ownerId === owner.ownerId && signalGeneration === generation && !closed
                );
              }
            : undefined;
        if (!valid) {
          await stores.signals.forget(owner.ownerId, source);
          continue;
        }
        checks.set(source, valid);
        if (source === 'sms') serviceOnly = scope.serviceOnly === true;
        if (source === 'notifications') {
          input.notifications = { apps: scope.apps };
        } else if (current.communicationSignalsPaused) {
          await stores.signals.pause(owner.ownerId, source);
        } else {
          let seen = await stores.signals.seen(owner.ownerId, source);
          if (seen === undefined)
            await stores.signals.advance(owner.ownerId, source, (seen = now()), currentGrant);
          cursors.set(source, seen);
          input[source] = {
            sinceMs: seen + 1,
            ...(scope.serviceOnly === true ? { serviceOnly: true } : {})
          };
        }
      }
      if (closed || signalGeneration !== generation) return;
      if (requested && !inbox && current.signalsClear) {
        if (subscribed) native('signals.clear');
        subscribed = false;
        return scheduleCollection(true);
      }
      const any = Object.keys(input).length > 0;
      if (!any && !subscribed) return scheduleCollection(requested);
      scheduleCollection(true);
      const started = now();
      for (const [source, valid] of checks) if (!guards.get(source)?.() || !(await valid())) return;
      const id = native<number>('start', {
        action: 'signals.pull',
        input,
        ...(any && capabilities.signalsSession && session
          ? { accountScope: owner.ownerId, expiresAt: Date.parse(session.expiresAt) }
          : {})
      });
      let added = 0;
      try {
        let result = native<{ status: string; data?: unknown }>('poll', { id });
        for (let waits = 0; result.status === 'pending' && waits < 100; waits++) {
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
          result = native('poll', { id });
        }
        if (result.status !== 'completed') return;
        const pulled = mobileDeviceSignalPull.parse(result.data);
        await check(owner);
        subscribed = any;
        if (cursors.size && described().communicationSignalsPaused)
          for (const source of ['sms', 'calls'] as const) {
            delete input[source];
            await stores.signals.pause(owner.ownerId, source);
          }
        for (const source of Object.keys(pulled) as MobileDeviceSignalSource[]) {
          if (!Object.hasOwn(input, source)) continue;
          const valid = checks.get(source);
          if (!valid || !(await valid())) {
            await stores.signals.forget(owner.ownerId, source);
            continue;
          }
          let latest = 0;
          let sourceAdded = 0;
          for (const record of pulled[source]) {
            const seen = cursors.get(source);
            if (seen !== undefined && Date.parse(record.at) + 999 <= seen) continue;
            if (
              'app' in record &&
              !(input.notifications as { apps: string[] }).apps.includes(record.app)
            )
              continue;
            latest = Math.max(latest, Date.parse(record.at));
            if (
              source === 'sms' &&
              serviceOnly &&
              !('number' in record && serviceAddress(record.number))
            )
              continue;
            if (
              await stores.signals.add(
                owner.ownerId,
                source,
                record.ref,
                record.at,
                withoutVerificationCode(record),
                guards.get(source)
              )
            )
              sourceAdded++;
          }
          if (latest && !(await valid())) {
            await stores.signals.forget(owner.ownerId, source);
            continue;
          }
          added += sourceAdded;
          // A record's time is whole seconds while the native side compares milliseconds: the
          // cursor passes that whole second, or a record already taken would be collected again.
          // It stops short of this pull's start, after which anything else in that second arrives.
          if (latest && source !== 'notifications')
            await stores.signals.advance(
              owner.ownerId,
              source,
              Math.max(cursors.get(source)!, Math.min(latest + 999, started - 1)),
              guards.get(source)
            );
        }
        await stores.signals.prune(owner.ownerId, now());
      } finally {
        native('release', { id });
      }
      if (added && signalGeneration === generation) await stores.arrived?.(owner, added);
      scheduleCollection(requested);
    } catch {
      // The next collection starts from the same cursor.
      scheduleCollection(true);
    } finally {
      collecting = false;
      if (collectionChanged) {
        collectionChanged = false;
        void collect();
      }
    }
  };
  scheduleCollection(true);
  const entries = new Map<string, TrustedEntryHandler>();
  for (const operation of Object.keys(
    mobileDevicePayloads
  ) as (keyof typeof mobileDevicePayloads)[]) {
    entries.set(operation, async (raw) => {
      try {
        const payload = mobileDevicePayloads[operation].parse(raw ?? {});
        if (operation === 'device.describe' || operation === 'device.start') await actor();
        if (operation === 'device.describe') {
          const reply = described();
          void collect(reply);
          delete reply.signalGrants;
          const available = await stores?.uiAvailability();
          const actions = supportedDeviceActions(reply).filter((action) => {
            const provider = declared.get(action as MobileDeviceAction);
            const type = personalKind(action as MobileDeviceAction);
            if (type && !personalBindings.has(type)) return false;
            return provider && (!available || available(provider.domain));
          });
          return {
            ...reply,
            actions,
            ...(capabilities.directFiles &&
            stores?.platform === 'android' &&
            actions.includes('folder.fetch')
              ? { canOpenFiles: true }
              : {}),
            ...(declared.has('signals.read') && available
              ? { signalInboxActive: signalPluginActive(available) }
              : {}),
            ...(reply.shared && !actions.includes('share.receive') ? { shared: false } : {}),
            ...(reply.assistantPending && !actions.includes('assistant.take')
              ? { assistantPending: false }
              : {})
          };
        }
        if (operation === 'device.start') {
          const value = mobileDevicePayloads['device.start'].parse(payload);
          return await start(
            value.action,
            value.input,
            undefined,
            false,
            undefined,
            undefined,
            value
          );
        }
        const { id, offset } = mobileDevicePayloads['device.poll'].parse(payload);
        return await (operation === 'device.poll' ? poll(id, offset) : cancel(id));
      } catch {
        return {
          ok: false,
          status: 409,
          code: 'device_unavailable',
          message: '手机操作不可用，请返回应用后重试。'
        };
      }
    });
  }
  const capabilities = native<{
    actions: string[];
    photoBreakdown?: boolean;
    signalsClear?: boolean;
    signalsSession?: boolean;
    jobsSession?: boolean;
    foldersSession?: boolean;
    directFiles?: boolean;
    linkOriginals?: boolean;
    assistantSession?: boolean;
    nfcTagSession?: boolean;
    wifiSetupSession?: boolean;
    wifiNetworkSession?: boolean;
    bleSession?: boolean;
    magnifierSession?: boolean;
    devicePolicySession?: boolean;
    phoneAppSession?: boolean;
    messageAppSession?: boolean;
    carrierSession?: boolean;
    installerSession?: boolean;
    dialerSession?: boolean;
    screeningSession?: boolean;
    shareSession?: boolean;
    systemSearchSession?: boolean;
    handoffStops?: boolean;
    multiShare?: boolean;
    multiMail?: boolean;
    multiPrint?: boolean;
    calendarChooser?: boolean;
  }>('describe');
  const multiMail = ios && capabilities.multiMail === true;
  const multiPrint = ios && capabilities.multiPrint === true;
  const calendarChooser = stores?.platform === 'android' && capabilities.calendarChooser === true;
  const hasLauncherTargets =
    capabilities.actions.includes('launcher.status') && declared.has('launcher.status');
  const trackPrinting = capabilities.actions.includes('print.jobs') && declared.has('print.jobs');
  const photoBreakdown = capabilities.photoBreakdown === true;
  const supported = new Set(supportedDeviceActions(capabilities));
  const features: DeviceFeatures = {
    ios,
    multiMail,
    multiPrint,
    multiShare: capabilities.multiShare === true,
    calendarChooser,
    hasLauncherTargets,
    trackPrinting,
    photoBreakdown
  };
  const describeTool = (action: MobileDeviceAction) => {
    const guidance = ruleFor(action)?.guide;
    const guide = typeof guidance === 'function' ? guidance(features) : guidance;
    const hint =
      guide ??
      `由用户在手机前台操作或确认。opened 仅代表打开系统界面，不能据此推断操作完成。取消和失败不得自动重试。${untrusted}`;
    const warning =
      (mobileDeviceExternal as readonly string[]).includes(action) && !hint.includes(untrusted)
        ? untrusted
        : '';
    const restriction =
      mobileDeviceSensitivity[action] === 'L2'
        ? 'model_not_allowed 表示用户没有允许当前模型接收手机上的个人数据，请用户在“手机数据”页面调整可接收的模型，不得重试。'
        : '';
    return `${mobileDeviceLabels[action]}。${hint}${warning}${restriction}`;
  };
  const accessFor = async (run: RunRecord, action: MobileDeviceAction) => {
    const current = await actor();
    if (
      run.tenantId !== current.tenantId ||
      run.input.principal?.subject.kind !== 'user' ||
      run.input.principal.subject.id !== current.userId
    )
      throw new Error('device_account_changed');
    const component = run.binding?.tools.find(
      (tool) => tool.capability === `device.${action}`
    )?.component;
    if (!component) throw new Error('device_plugin_binding_required');
    const sensitivity = mobileDeviceSensitivity[action];
    const key = current.ownerId + ':recipients';
    const generation = scopeChanges.get(key);
    const recipientsUnchanged = () => sensitivity !== 'L2' || scopeChanges.get(key) === generation;
    if (sensitivity === 'L2') {
      if (!stores) return null;
      const { models } = mobileDeviceScopes.recipients.parse(
        await stores.scopes.read(current.ownerId, 'recipients')
      );
      const model = run.binding?.model;
      if (
        models &&
        !(
          model &&
          (models.includes(model.identifier) || models.includes(model.modelCatalogId ?? ''))
        )
      )
        return null;
    }
    return recipientsUnchanged() ? { current, component, sensitivity, recipientsUnchanged } : null;
  };
  const tools: BuiltinToolContribution[] = (
    Object.keys(mobileDeviceActions) as MobileDeviceAction[]
  )
    .filter((action) => {
      const offered = (name: MobileDeviceAction) => supported.has(name) && declared.has(name);
      const newer = mobileDeviceSuperseded[action];
      return (
        offered(action) &&
        !(newer && offered(newer)) &&
        !(mobileDevicePersonal as readonly string[]).includes(action)
      );
    })
    .map((action) => ({
      id: `device.${action}`,
      schema: ruleFor(action)?.toolSchema?.(features) ?? schemaFor(action),
      sideEffect: declared.get(action)!.effect,
      parallelRead: false,
      executionTimeoutMs: TTL,
      display: { provider: '手机', operation: mobileDeviceLabels[action] },
      description: describeTool(action),
      async run(input, run, signal, dispatch) {
        signal?.throwIfAborted();
        if (!authorizeTool) throw new Error('device_tool_authorization_unavailable');
        const approved = await authorizeTool(run, `device.${action}`, input, dispatch?.callId);
        const access = await accessFor(run, action);
        if (!access) return { status: 'failed', code: 'model_not_allowed' };
        const { current, component, sensitivity, recipientsUnchanged } = access;
        const { id } = await start(action, input, component, approved, run, dispatch?.callId);
        const activeJob = jobs.get(id);
        if (!activeJob) throw new Error('device_expired');
        const limits = activeJob.limits;
        const abort = () => {
          const job = jobs.get(id);
          if (job) release(id, job);
        };
        signal?.addEventListener('abort', abort, { once: true });
        try {
          while (true) {
            signal?.throwIfAborted();
            await authorizeTool(run, `device.${action}`, input, dispatch?.callId);
            signal?.throwIfAborted();
            const result = await poll(id);
            const taken =
              action === 'settings.open' && result.status === 'opened' && result.data
                ? 1
                : readCount(result);
            if (taken !== undefined) {
              // The record is written before the model can see what was read.
              if (!recordAccess) throw new Error('device_access_record_unavailable');
              const access = {
                action,
                scope:
                  activeJob.operation?.scope ??
                  (action === 'text.translate'
                    ? { source: input.source, target: input.target }
                    : action === 'maps.search'
                      ? {}
                      : { ...input, ...limits }),
                count: taken,
                ...(result.truncated ||
                result.cursor ||
                (result.data && 'truncated' in result.data && result.data.truncated)
                  ? { truncated: true as const }
                  : {})
              };
              await recordAccess(run, {
                ...access,
                domain: declared.get(action)!.domain,
                ...(sensitivity ? { sensitivity } : {}),
                ...(dispatch?.callId ? { callId: dispatch.callId } : {})
              });
              if (!activeJob.operation)
                await stores?.accesses.add(current.ownerId, access, new Date(now()));
              if (action === 'signals.read' || mobileDeviceScoped[action] || selectionFor(action))
                await activeJob.plugin();
              if (
                sensitivity === 'L2' &&
                (!(await accessFor(run, action)) || !recipientsUnchanged())
              ) {
                // Withhold feedback after revocation without inviting a duplicate system write.
                if (action === 'settings.set' || action === 'settings.open')
                  return { status: result.status };
                return { status: 'failed', code: 'model_not_allowed' };
              }
              const page = jobs.get(id)?.page;
              if (page && pages.get(page.key) === page) {
                if (result.cursor && result.cursor !== input.cursor && !signal?.aborted)
                  page.cursor = result.cursor;
                else pages.delete(page.key);
              }
              Object.assign(result, {
                ...(sensitivity ? { sensitivity } : {}),
                trust: (mobileDeviceExternal as readonly string[]).includes(action)
                  ? 'external'
                  : 'owner'
              });
            }
            const ids = result.attachmentIds ?? (result.attachmentId ? [result.attachmentId] : []);
            if (result.status === 'completed' && ids.length) {
              const modelContentParts = [];
              for (const id of ids) {
                const metadata = await attachments.metadata(current, id);
                modelContentParts.push({
                  type: metadata.mediaType.startsWith('image/')
                    ? 'image'
                    : metadata.mediaType.startsWith('video/')
                      ? 'video'
                      : metadata.mediaType.startsWith('audio/')
                        ? 'audio'
                        : 'file',
                  name: metadata.name,
                  source: {
                    kind: 'attachment',
                    attachmentId: metadata.artifactId,
                    mediaType: metadata.mediaType,
                    byteSize: metadata.sizeBytes,
                    digest: metadata.digest
                  }
                });
              }
              signal?.throwIfAborted();
              await authorizeTool(run, `device.${action}`, input, dispatch?.callId);
              await check(current);
              await activeJob.plugin();
              if (!(await accessFor(run, action)) || !recipientsUnchanged())
                return { status: 'failed', code: 'model_not_allowed' };
              return { ...result, modelContentParts };
            }
            if (result.status !== 'pending') return result;
            await new Promise<void>((resolve) => setTimeout(resolve, 250));
          }
        } finally {
          signal?.removeEventListener('abort', abort);
          abort();
          if (!activeJob.result)
            await finish(activeJob, { status: signal?.aborted ? 'cancelled' : 'failed' });
        }
      }
    }));
  const sessionBinding = (
    operation:
      | 'provider.session'
      | 'share.session'
      | 'systemSearch.session'
      | 'jobs.session'
      | 'folders.session'
      | `${PersonalKind}.session`,
    supported: boolean
  ) => {
    let last: string | undefined;
    return (ownerId?: string, expiresAt?: string, stopped = false) => {
      if (!supported || closed) return;
      const until = expiresAt ? Date.parse(expiresAt) : NaN;
      const payload =
        ownerId && until > now()
          ? { accountScope: ownerId, expiresAt: until }
          : stopped && capabilities.handoffStops
            ? { stopped: true }
            : {};
      const key = JSON.stringify(payload);
      if (last === key) return;
      native(operation, payload);
      last = key;
    };
  };
  const bindProviderSession = sessionBinding(
    'provider.session',
    capabilities.actions.includes('provider.publish')
  );
  const bindJobsSession = sessionBinding('jobs.session', capabilities.jobsSession === true);
  let ownerSession: { ownerId: string; expiresAt: string } | undefined;
  let directGeneration = Symbol();
  const handoffs = deviceHandoffs({
    declared,
    supported,
    capabilities,
    sessionBinding,
    owner: () => ownerSession,
    now,
    admit: admitPlugin,
    availability: stores?.uiAvailability
  });
  const bindFoldersSession = sessionBinding(
    'folders.session',
    capabilities.foldersSession === true
  );
  let folderGeneration = Symbol();
  let foldersBound = false;
  const revokeExports = () => {
    for (const [id, job] of jobs) {
      if (job.action !== 'files.export') continue;
      release(id, job);
      void finish(job, job.result ?? { status: 'failed', code: 'folder_session_expired' }).catch(
        () => undefined
      );
    }
  };
  const revokeFolders = () => {
    // A later sign-in may have the same account and expiry. Its cursors and handles must still be new.
    folderGeneration = Symbol();
    revokeExports();
    for (const [key, page] of pages) if (folderActions.has(page.action)) pages.delete(key);
    if (foldersBound) {
      bindFoldersSession();
      foldersBound = false;
    }
  };
  const bindFolders = (ownerId: string, lease: symbol) => {
    if (
      capabilities.foldersSession !== true ||
      closed ||
      lease !== folderGeneration ||
      ownerSession?.ownerId !== ownerId ||
      Date.parse(ownerSession.expiresAt) <= now()
    )
      return false;
    bindFoldersSession(ownerId, ownerSession.expiresAt);
    foldersBound = true;
    return true;
  };
  const folderExpired = (job: Job) =>
    job.folderLease !== undefined &&
    (closed ||
      job.folderLease !== folderGeneration ||
      ownerSession?.ownerId !== job.actor.ownerId ||
      Date.parse(ownerSession.expiresAt) <= now());
  const personalBindings = new Map<PersonalKind, ReturnType<typeof sessionBinding>>();
  for (const kind of personalDeviceKinds) {
    const status = `${kind}.status` as const;
    if (
      declared.has(status) &&
      supported.has(status) &&
      (kind === 'screenTime' || capabilities[`${kind}Session`] === true)
    )
      personalBindings.set(kind, sessionBinding(`${kind}.session`, true));
  }
  const activeOwners = new Map<PersonalKind, { ownerId: string }>();
  const setPersonalSession = (kind: PersonalKind, enabled: boolean) => {
    const bind = personalBindings.get(kind);
    if (!bind) return;
    if (enabled && ownerSession && Date.parse(ownerSession.expiresAt) > now()) {
      bind(ownerSession.ownerId, ownerSession.expiresAt);
      if (activeOwners.get(kind)?.ownerId !== ownerSession.ownerId)
        activeOwners.set(kind, { ownerId: ownerSession.ownerId });
    } else {
      activeOwners.delete(kind);
      bind();
    }
  };
  let downloadsOwner: string | undefined;
  const revokeDownloads = () => {
    downloadsOwner = undefined;
    bindJobsSession();
  };
  return {
    entries,
    tools,
    revokeDownloads,
    revokeFolders,
    revokeSignals,
    setPersonalSession,
    setHandoffSession: handoffs.set,
    // Process teardown releases the live bridge, not a user-approved daily schedule.
    // The native owner digest still expires at the original session deadline.
    detachPersonalSessions() {
      activeOwners.clear();
      personalBindings.clear();
    },
    // A cold launch may have a pending system request. Only renew an already active installation.
    async restorePersonalSessions() {
      await handoffs.restore();
      for (const kind of personalBindings.keys()) {
        const action = `${kind}.status` as const;
        const domain = declared.get(action)?.domain;
        try {
          if (domain && admitPlugin && (await stores?.uiAvailability())?.(domain, true)) {
            const current = await admitPlugin(action);
            const live = await current();
            if (live.ownerId === ownerSession?.ownerId) {
              setPersonalSession(kind, true);
              continue;
            }
          }
        } catch {
          // Deny a stale handoff without preventing login to the rest of the app.
        }
        setPersonalSession(kind, false);
      }
    },
    bindProviderSession,
    bindOwnerSession(ownerId?: string, expiresAt?: string) {
      try {
        bindProviderSession(ownerId, expiresAt);
      } finally {
        try {
          handoffs.renew(ownerId, expiresAt);
        } finally {
          const previous = ownerSession;
          const expired = previous && Date.parse(previous.expiresAt) <= now();
          ownerSession =
            ownerId && expiresAt && Date.parse(expiresAt) > now()
              ? { ownerId, expiresAt }
              : undefined;
          if (!ownerSession || previous?.ownerId !== ownerSession.ownerId || expired) {
            directGeneration = Symbol();
            for (const [id, job] of jobs) {
              if (!job.direct && !job.pickerLease) continue;
              release(id, job);
              void finish(job, { status: 'failed', code: 'outside_scope' }).catch(() => undefined);
            }
            if (previous) revokeSignals();
            revokeFolders();
          } else {
            if (Date.parse(ownerSession.expiresAt) < Date.parse(previous.expiresAt)) {
              revokeSignals();
              revokeExports();
            }
            if (foldersBound) bindFoldersSession(ownerSession.ownerId, ownerSession.expiresAt);
          }
          for (const kind of personalBindings.keys()) {
            const bound = activeOwners.get(kind);
            if (bound || !ownerSession)
              setPersonalSession(
                kind,
                !expired && !!bound && bound.ownerId === ownerSession?.ownerId
              );
          }
          // An unrelated account lookup must not re-enable a stopped download plugin.
          if (downloadsOwner && downloadsOwner === ownerSession?.ownerId)
            bindJobsSession(ownerSession.ownerId, ownerSession.expiresAt);
          else if (downloadsOwner || !ownerSession) revokeDownloads();
        }
      }
    },
    async assertReadback(run: RunRecord, tool: string, originalScope: () => Promise<unknown>) {
      const action = tool.slice('device.'.length) as MobileDeviceAction;
      if (
        !admitPlugin ||
        !stores ||
        (mobileDevicePersonal as readonly MobileDeviceAction[]).includes(action) ||
        declared.get(action)?.effect !== 'none'
      )
        throw new Error('device_tool_authorization_unavailable');
      const access = await accessFor(run, action);
      if (!access) throw new Error('model_not_allowed');
      const plugin = await admitPlugin(action, access.component);
      if (action === 'signals.read') {
        const original = await originalScope();
        const id = original && typeof original === 'object' && Reflect.get(original, 'requestId');
        const source = typeof id === 'string' && signalEvidence.get(id);
        if (!source || source.runId !== run.id || now() - source.created > TTL)
          throw new Error('device_scope_changed');
        await source.validate();
      }
      const selection = selectionFor(action);
      if (selection) {
        const original = await originalScope();
        await check(access.current);
        await plugin();
        if (!access.recipientsUnchanged()) throw new Error('model_not_allowed');
        if (
          !original ||
          typeof original !== 'object' ||
          Reflect.get(original, 'selectionId') !== selectionVersions[selection]
        )
          throw new Error('device_scope_changed');
        return;
      }
      const domain = mobileDeviceScoped[action];
      const key = domain && access.current.ownerId + ':' + domain;
      const generation = key && scopeChanges.get(key);
      if (domain || resultPolicy[action]) {
        const original = await originalScope();
        if (!original || typeof original !== 'object') throw new Error('device_scope_changed');
        if (resultPolicy[action] && Reflect.get(original, 'resultPolicy') !== resultPolicy[action])
          throw new Error('device_scope_changed');
        if (domain === 'calendar' || domain === 'notifications') {
          // A legacy receipt cannot prove the selection survived intervening changes.
          const version = Reflect.get(original, 'scopeVersion');
          if (
            typeof version !== 'string' ||
            Reflect.get(original, 'domain') !== domain ||
            (await stores.scopes.readSelection(access.current.ownerId, domain)).version !== version
          )
            throw new Error('device_scope_changed');
        } else if (domain) {
          const schema = mobileDeviceScopes[domain];
          const limits = schema.parse(await stores.scopes.read(access.current.ownerId, domain));
          if (
            Object.keys(schema.shape).some(
              (field) =>
                JSON.stringify(Reflect.get(original, field)) !==
                JSON.stringify(Reflect.get(limits, field))
            )
          )
            throw new Error('device_scope_changed');
        }
      }
      await check(access.current);
      await plugin();
      if (!access.recipientsUnchanged()) throw new Error('model_not_allowed');
      if (key && generation !== scopeChanges.get(key)) throw new Error('device_scope_changed');
    },
    close() {
      revokeFolders();
      revokeDownloads();
      for (const kind of personalBindings.keys()) setPersonalSession(kind, false);
      revokeSignals();
      closed = true;
      scheduleCollection(false);
      native('close');
      jobs.clear();
      pages.clear();
    }
  };
}
