import { apiBaseUrl, apiQuery } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { parsePluginLifecycle } from '@keeco/shared/api/pluginLifecycle';
import { validGoalProgress } from '@keeco/plugins/sessions/client/api/collaborationGoalProgress';
import { isRuntimeModeView } from '@keeco/shared/api/runtimeModes';
import { getActiveTenantScope } from '@keeco/shared/api/tenantScope';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { mergePreparationStages } from '@keeco/plugins/sessions/client/api/collaborationPreparation';
import {
  parseEntryPlan,
  parseEntryPlanRef,
  parseEntryPlanConfirmation,
  type EntryPlanConfirmation,
  type DraftEntryPlanRequest,
  type EntryPlan,
  type EntryPlanRef
} from '@keeco/shared/api/entryPlans';
import type {
  CollaborationRunActivityView,
  CollaborationRunOutputDeltaView,
  CollaborationRunPresentationView,
  CollaborationRunPreparationStageView,
  CollaborationRunView,
  DecideCollaborationRunApprovalRequest,
  ProvideCollaborationRunInputRequest,
  StartCollaborationRunRequest
} from '@keeco/shared/api/types';
import {
  type CollaborationRunPlanningProgress,
  type CollaborationRunLifecycleEvent,
  type CollaborationContextCompactionResult,
  type CollaborationInputMode,
  type AppendCollaborationInputRequest,
  type CollaborationInputReceipt,
  type CollaborationRuntimeStatus,
  type CollaborationRuntimeEnvelope,
  type CollaborationRunHandlers,
  type PendingCommand,
  type PendingOutputDelta,
  type PendingActivityMutation,
  type ActivityVersionState,
  type CollaborationMessageResult,
  type SendCollaborationMessageRequest,
  type PositionedConversationActivity
} from '@keeco/shared/api/types/collaborationRuntime';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

const protocol = 'tlaic.collaboration-runtime.v1';

const commandTimeoutMs = 130_000;

const directOutputStepID = 'direct';

const planningOutputStepID = 'planning';

export class CollaborationRuntimeChannel {
  private socket?: WebSocket;
  private connecting?: Promise<void>;
  private stopped = false;
  private connectedOnce = false;
  private reconnectAttempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private status: CollaborationRuntimeStatus = 'disconnected';
  private statusListeners = new Set<(status: CollaborationRuntimeStatus) => void>();
  private pending = new Map<string, PendingCommand>();
  private handlers = new Map<string, Set<CollaborationRunHandlers>>();
  private titles = new Map<string, string>();
  private snapshots = new Map<string, CollaborationRunView>();
  private pendingOutputDeltas = new Map<string, PendingOutputDelta[]>();
  private pendingPreparationStages = new Map<string, CollaborationRunPreparationStageView[]>();
  private pendingActivityMutations = new Map<string, Map<string, PendingActivityMutation>>();
  private activityVersions = new Map<string, Map<string, ActivityVersionState>>();
  private activityEpochs = new Map<string, number>();
  private cursors = new Map<string, number>();
  private subscribed = new Set<string>();
  private subscribing = new Set<string>();
  private subscriptionRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  observeStatus(listener: (status: CollaborationRuntimeStatus) => void): () => void {
    this.statusListeners.add(listener);
    notifyRuntimeListener(() => listener(this.status));
    void this.ensureConnected().catch(() => this.scheduleReconnect());
    return () => {
      this.statusListeners.delete(listener);
      this.disconnectIfIdle();
    };
  }

  async command(
    type: string,
    scope: CollaborationRuntimeEnvelope['scope'],
    payload: unknown,
    options: { collaborationId?: string; runId?: string; id?: string } = {}
  ): Promise<CollaborationRuntimeEnvelope> {
    await this.ensureConnected();
    const id = options.id ?? messageId('cmd');
    const envelope: CollaborationRuntimeEnvelope = {
      version: 1,
      kind: 'command',
      type,
      id,
      scope,
      sentAt: new Date().toISOString(),
      collaborationId: options.collaborationId,
      runId: options.runId,
      payload
    };
    return new Promise<CollaborationRuntimeEnvelope>((resolve, reject) => {
      const timer = globalThis.setTimeout(() => {
        this.pending.delete(id);
        reject(
          new ApiError(504, '任务运行请求超时', {
            code: 'collaboration_runtime_timeout',
            retryable: true
          })
        );
      }, commandTimeoutMs);
      this.pending.set(id, { resolve, reject, timer, envelope });
      try {
        if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('socket is not open');
        this.socket.send(JSON.stringify(envelope));
      } catch {
        globalThis.clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new ApiError(0, '任务请求结果尚未确认，请重试核对', {
            code: 'collaboration_runtime_send_interrupted',
            retryable: true
          })
        );
      }
    });
  }

  subscribe(collaborationId: string, handlers: CollaborationRunHandlers): () => void {
    const canonical = collaborationId.trim();
    const listeners = this.handlers.get(canonical) ?? new Set<CollaborationRunHandlers>();
    const firstListener = listeners.size === 0;
    listeners.add(handlers);
    this.handlers.set(canonical, listeners);
    const title = this.titles.get(canonical);
    if (title) notifyRuntimeListener(() => handlers.onTitle?.(title));
    for (const snapshot of this.snapshots.values()) {
      if (snapshot.collaborationId === canonical)
        notifyRuntimeListener(() => handlers.onRun(snapshot));
    }
    if (firstListener) {
      this.loadCursor(canonical);
      void this.requestSubscription(canonical).catch(() => undefined);
    }
    return () => {
      const active = this.handlers.get(canonical);
      active?.delete(handlers);
      if (active?.size) return;
      const notifyServer =
        this.subscribed.has(canonical) && this.socket?.readyState === WebSocket.OPEN;
      this.handlers.delete(canonical);
      this.subscribed.delete(canonical);
      this.subscribing.delete(canonical);
      const retryTimer = this.subscriptionRetryTimers.get(canonical);
      if (retryTimer) globalThis.clearTimeout(retryTimer);
      this.subscriptionRetryTimers.delete(canonical);
      this.refreshConnectedStatus();
      if (!notifyServer) {
        this.disconnectIfIdle();
        return;
      }
      void this.command(
        'collaboration.unsubscribe',
        'collaboration',
        {},
        { collaborationId: canonical }
      )
        .catch(() => undefined)
        .finally(() => this.disconnectIfIdle());
    };
  }

  snapshot(collaborationId: string, runId: string): CollaborationRunView | undefined {
    return this.snapshots.get(snapshotKey(collaborationId, runId));
  }

  primeRun(run: CollaborationRunView): CollaborationRunView {
    const key = snapshotKey(run.collaborationId, run.runId);
    const merged = this.mergeRunSnapshot(key, run);
    this.snapshots.set(key, merged);
    return merged;
  }

  async waitForRun(
    collaborationId: string,
    runId: string,
    signal?: AbortSignal,
    predicate: (run: CollaborationRunView) => boolean = () => true
  ): Promise<CollaborationRunView> {
    const existing = this.snapshot(collaborationId, runId);
    if (existing && predicate(existing)) return existing;
    return new Promise<CollaborationRunView>((resolve, reject) => {
      const handlers: CollaborationRunHandlers = {
        onRun: (run) => {
          if (run.runId !== runId || !predicate(run)) return;
          cleanup();
          resolve(run);
        }
      };
      const unsubscribe = this.subscribe(collaborationId, handlers);
      const abort = () => {
        cleanup();
        reject(
          new ApiError(499, '已停止等待任务运行结果', { code: 'collaboration_runtime_cancelled' })
        );
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', abort);
        unsubscribe();
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  }

  applyAcknowledgedState(
    collaborationId: string,
    runId: string,
    state: CollaborationRunView['status'],
    presentation?: CollaborationRunPresentationView,
    updatedAt?: string
  ): CollaborationRunView | undefined {
    const key = snapshotKey(collaborationId, runId);
    const existing = this.snapshots.get(key);
    if (!existing || !presentation) return undefined;
    // A command acknowledgement is not a new message or a snapshot. Its
    // browser arrival time must never outrank the committed server receipt.
    // Legacy servers omit the timestamp; keep the last recorded clock.
    const recordedAt = updatedAt && Number.isFinite(Date.parse(updatedAt)) ? updatedAt : undefined;
    if (recordedAt) {
      const order = compareSnapshotTime(recordedAt, existing.updatedAt);
      if (
        order < 0 ||
        (order === 0 &&
          existing.presentation.lifecycle === 'terminal' &&
          presentation.lifecycle !== 'terminal')
      )
        return existing;
    }
    const run = {
      ...existing,
      status: state,
      presentation,
      updatedAt: recordedAt ?? existing.updatedAt
    };
    this.snapshots.set(key, run);
    for (const handlers of this.handlers.get(collaborationId) ?? [])
      notifyRuntimeListener(() => handlers.onRun(run));
    return run;
  }

  private async ensureConnected(): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) return;
    if (this.connecting) return this.connecting;
    // Inside the native trusted container there is no collaboration server
    // behind this origin's WebSocket: opening it would only loop reconnects
    // against localhost. Refuse typed until a trusted stream source exists.
    if (!hostCapability('realtimeCollaboration')) {
      this.setStatus('degraded');
      throw new ApiError(503, '手机端暂不支持实时协作。', {
        error: { code: 'mobile_native_unavailable' }
      });
    }
    this.stopped = false;
    this.setStatus(
      this.connectedOnce || this.status === 'reconnecting' ? 'reconnecting' : 'connecting'
    );
    let opened = false;
    this.connecting = new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(collaborationRuntimeURL(), protocol);
      this.socket = socket;
      socket.onopen = () => {
        opened = true;
        const recovering = this.connectedOnce;
        this.connectedOnce = true;
        this.reconnectAttempt = 0;
        this.refreshConnectedStatus();
        resolve();
        if (recovering)
          void this.recoverConnection().catch(() => {
            if (this.socket === socket) socket.close(1011, 'reconnect interrupted');
          });
      };
      socket.onmessage = (event) => this.receive(String(event.data));
      socket.onerror = () => {
        this.setStatus('disconnected');
        reject(new ApiError(0, '无法连接任务运行服务'));
      };
      socket.onclose = () => {
        if (!opened) reject(new ApiError(0, '任务运行连接已关闭'));
        if (this.socket !== socket) return;
        this.socket = undefined;
        this.connecting = undefined;
        this.subscribed.clear();
        this.subscribing.clear();
        this.rejectTransportCommands();
        this.setStatus('disconnected');
        if (this.shouldReconnect()) this.scheduleReconnect();
      };
    }).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async resume() {
    if (this.handlers.size === 0) return;
    const collaborationIds = [...this.handlers.keys()];
    for (const collaborationId of collaborationIds) this.subscribing.add(collaborationId);
    this.refreshConnectedStatus();
    try {
      const acknowledged = await this.command('connection.resume', 'connection', {
        subscriptions: collaborationIds.map((collaborationId) => ({
          collaborationId,
          afterSequence: this.cursor(collaborationId)
        }))
      });
      const payload = acknowledged.payload as {
        accepted?: boolean;
        results?: Array<{ collaborationId?: string; subscribed?: boolean }>;
      };
      const resumed = payload.results
        ? new Set(
            payload.results
              .filter((result) => result.subscribed)
              .map((result) => result.collaborationId?.trim())
              .filter((value): value is string => Boolean(value))
          )
        : new Set(collaborationIds);
      for (const collaborationId of collaborationIds) {
        if (!this.handlers.has(collaborationId)) continue;
        if (resumed.has(collaborationId)) {
          this.subscribed.add(collaborationId);
          const retryTimer = this.subscriptionRetryTimers.get(collaborationId);
          if (retryTimer) globalThis.clearTimeout(retryTimer);
          this.subscriptionRetryTimers.delete(collaborationId);
        } else {
          this.subscribed.delete(collaborationId);
          this.scheduleSubscriptionRetry(collaborationId);
        }
      }
    } catch {
      for (const collaborationId of collaborationIds) {
        this.subscribed.delete(collaborationId);
        if (this.handlers.has(collaborationId)) this.scheduleSubscriptionRetry(collaborationId);
      }
    } finally {
      for (const collaborationId of collaborationIds) this.subscribing.delete(collaborationId);
      this.refreshConnectedStatus();
    }
  }

  private async recoverConnection() {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    for (const pending of this.pending.values()) {
      socket.send(JSON.stringify(pending.envelope));
    }
    await this.resume();
  }

  private rejectTransportCommands() {
    for (const [id, pending] of this.pending) {
      if (
        !['collaboration.subscribe', 'collaboration.unsubscribe', 'connection.resume'].includes(
          pending.envelope.type
        )
      )
        continue;
      globalThis.clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(
        new ApiError(503, '会话更新连接已断开', {
          code: 'collaboration_runtime_reconnecting',
          retryable: true
        })
      );
    }
  }

  private receive(raw: string) {
    let envelope: CollaborationRuntimeEnvelope;
    try {
      envelope = JSON.parse(raw) as CollaborationRuntimeEnvelope;
    } catch {
      return;
    }
    if (
      !envelope ||
      typeof envelope !== 'object' ||
      Array.isArray(envelope) ||
      envelope.version !== 1
    )
      return;
    if ((envelope.kind === 'ack' || envelope.kind === 'error') && envelope.correlationId) {
      const pending = this.pending.get(envelope.correlationId);
      if (!pending) return;
      globalThis.clearTimeout(pending.timer);
      this.pending.delete(envelope.correlationId);
      if (envelope.kind === 'ack') pending.resolve(envelope);
      else {
        const payload = asRecord(envelope.payload);
        pending.reject(
          new ApiError(
            payload.retryable ? 503 : 409,
            String(payload.message ?? '任务操作被拒绝'),
            payload
          )
        );
      }
      return;
    }
    if (
      envelope.kind !== 'event' ||
      typeof envelope.collaborationId !== 'string' ||
      !envelope.collaborationId
    )
      return;
    // Invalid cursors must not poison replay or suppress subsequent valid events.
    if (!Number.isSafeInteger(envelope.sequence) || envelope.sequence! < 1) return;
    if (
      typeof envelope.sequence === 'number' &&
      envelope.sequence <= this.cursor(envelope.collaborationId)
    )
      return;
    // Only applied events advance the replay cursor. A malformed snapshot may
    // be terminal, so consuming its sequence would prevent the server from
    // retransmitting a corrected frame with the same durable identity.
    let applied: boolean;
    try {
      applied = this.applyEvent(envelope);
    } catch (error) {
      applied = false;
      console.warn('[collaboration-runtime] event application failed', envelope.type, error);
    }
    if (!applied) {
      console.warn(
        '[collaboration-runtime] discarded malformed event',
        envelope.type,
        envelope.sequence
      );
      this.setStatus('degraded');
      return;
    }
    if (typeof envelope.sequence !== 'number') return;
    this.persistCursor(envelope.collaborationId, envelope.sequence);
  }

  /** Applies one sequenced event; returns false when the event was malformed. */
  private applyEvent(envelope: CollaborationRuntimeEnvelope): boolean {
    if (envelope.type === 'collaboration.title.updated') {
      const title = asRecord(envelope.payload).title;
      if (
        !Number.isSafeInteger(envelope.sequence) ||
        envelope.sequence! < 1 ||
        typeof title !== 'string' ||
        !title.trim() ||
        Array.from(title).length > 160
      )
        return false;
      this.titles.set(envelope.collaborationId!, title);
      for (const handlers of this.handlers.get(envelope.collaborationId!) ?? [])
        notifyRuntimeListener(() => handlers.onTitle?.(title));
      return true;
    }
    if (envelope.type === 'run.snapshot' && envelope.runId) {
      const snapshot = runFromValue(envelope.payload, envelope.collaborationId!, envelope.runId);
      if (!snapshot) return false;
      const key = snapshotKey(envelope.collaborationId!, envelope.runId);
      const run = this.mergeRunSnapshot(key, snapshot);
      this.snapshots.set(key, run);
      for (const handlers of this.handlers.get(envelope.collaborationId!) ?? [])
        notifyRuntimeListener(() => handlers.onRun(run));
      return true;
    }
    if (envelope.runId) {
      const embedded = runFromValue(
        asRecord(envelope.payload).run,
        envelope.collaborationId!,
        envelope.runId
      );
      if (embedded) {
        const key = snapshotKey(envelope.collaborationId!, envelope.runId);
        const run = this.mergeRunSnapshot(key, embedded);
        this.snapshots.set(key, run);
        for (const handlers of this.handlers.get(envelope.collaborationId!) ?? [])
          notifyRuntimeListener(() => handlers.onRun(run));
      }
    }
    if (envelope.type === 'run.planning' && envelope.runId) {
      const key = snapshotKey(envelope.collaborationId!, envelope.runId);
      const existing = this.snapshots.get(key);
      if (
        existing &&
        existing.status !== 'planning' &&
        existing.presentation.lifecycle !== 'terminal' &&
        envelope.occurredAt &&
        Date.parse(envelope.occurredAt) >= Date.parse(existing.updatedAt)
      ) {
        const run: CollaborationRunView = {
          ...existing,
          status: 'planning',
          updatedAt: envelope.occurredAt
        };
        this.snapshots.set(key, run);
        for (const handlers of this.handlers.get(envelope.collaborationId!) ?? [])
          notifyRuntimeListener(() => handlers.onRun(run));
      }
    }
    if (envelope.type === 'output.delta' && envelope.runId) {
      return this.receiveOutputDelta(envelope);
    }
    if (envelope.type === 'run.preparation' && envelope.runId) {
      const stages = mergePreparationStages([
        {
          sequence: envelope.sequence,
          stage: asRecord(envelope.payload).stage,
          createdAt: envelope.occurredAt
        }
      ]);
      if (!stages.length) return false;
      const key = snapshotKey(envelope.collaborationId!, envelope.runId);
      this.pendingPreparationStages.set(
        key,
        mergePreparationStages(this.pendingPreparationStages.get(key), stages)
      );
      const existing = this.snapshots.get(key);
      if (existing) {
        const run = this.mergeRunSnapshot(key, existing);
        this.snapshots.set(key, run);
        for (const handlers of this.handlers.get(envelope.collaborationId!) ?? [])
          notifyRuntimeListener(() => handlers.onRun(run));
      }
      return true;
    }
    if (
      (envelope.type === 'activity.upsert' || envelope.type === 'activity.removed') &&
      envelope.runId
    ) {
      return this.receiveActivityMutation(envelope);
    }
    if (envelope.type === 'lifecycle.event') {
      const lifecycle = lifecycleFromEvent(envelope);
      if (!lifecycle) return false;
      for (const handlers of this.handlers.get(envelope.collaborationId!) ?? [])
        notifyRuntimeListener(() => handlers.onLifecycle?.(lifecycle));
      return true;
    }
    const progress = progressFromEvent(envelope);
    if (progress) {
      for (const handlers of this.handlers.get(envelope.collaborationId!) ?? [])
        notifyRuntimeListener(() => handlers.onProgress?.(progress));
    }
    return true;
  }

  private scheduleReconnect() {
    if (!this.shouldReconnect() || this.reconnectTimer) return;
    const attempt = this.reconnectAttempt++;
    const base = Math.min(500 * 2 ** attempt, 10_000);
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this.reconnectTimer = globalThis.setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.ensureConnected().catch(() => this.scheduleReconnect());
    }, delay);
  }

  private receiveOutputDelta(envelope: CollaborationRuntimeEnvelope): boolean {
    const payload = asRecord(envelope.payload);
    const stepId = String(payload.stepId ?? '');
    const sequence = Number(payload.index);
    const kind = String(payload.channel ?? '');
    const turn = Number(payload.turn);
    const text = String(payload.delta ?? '');
    if (
      !stepId ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1 ||
      !Number.isSafeInteger(turn) ||
      turn < 1 ||
      (kind !== 'answer' &&
        kind !== 'reasoning' &&
        !(kind === 'message' && stepId === planningOutputStepID))
    )
      return false;
    const key = snapshotKey(envelope.collaborationId!, envelope.runId!);
    const platformOutput = stepId === directOutputStepID || stepId === planningOutputStepID;
    const delta: PendingOutputDelta = {
      stepId,
      // Provider indexes can restart per channel or retry. The durable event
      // sequence is unique across reasoning and answer for this collaboration.
      sequence: envelope.sequence ?? sequence,
      kind,
      turn,
      text,
      createdAt: envelope.occurredAt ?? new Date().toISOString(),
      // Planning retries restart the provider-local index at one. A new direct
      // attempt supersedes the previous answer instead of extending it.
      resetsOutput: stepId === directOutputStepID && kind === 'answer' && sequence === 1
    };
    const existing = this.snapshots.get(key);
    if (platformOutput) {
      const pending = this.pendingOutputDeltas.get(key) ?? [];
      if (!pending.some((item) => item.stepId === stepId && item.sequence === delta.sequence))
        pending.push(delta);
      this.pendingOutputDeltas.set(key, pending);
      if (!existing) return true;
      // A query prime or recovery snapshot may clear the pending buffer while
      // platform output is still streaming. Merge the whole buffered prefix so
      // a later reasoning/answer delta can never replace visible content.
      const run = mergeRunOutputDeltas(existing, existing, pending);
      this.snapshots.set(key, run);
      for (const handlers of this.handlers.get(envelope.collaborationId!) ?? [])
        notifyRuntimeListener(() => handlers.onRun(run));
      return true;
    }
    if (!existing || !existing.steps.some((step) => step.id === stepId)) {
      const pending = this.pendingOutputDeltas.get(key) ?? [];
      if (!pending.some((item) => item.stepId === stepId && item.sequence === sequence))
        pending.push(delta);
      this.pendingOutputDeltas.set(key, pending);
      return true;
    }
    const run = mergeRunOutputDeltas(existing, existing, [delta]);
    this.snapshots.set(key, run);
    for (const handlers of this.handlers.get(envelope.collaborationId!) ?? [])
      notifyRuntimeListener(() => handlers.onRun(run));
    return true;
  }

  private receiveActivityMutation(envelope: CollaborationRuntimeEnvelope): boolean {
    const mutation = activityMutationFromEnvelope(envelope);
    if (!mutation) return false;
    const collaborationId = envelope.collaborationId!;
    const runId = envelope.runId!;
    const key = snapshotKey(collaborationId, runId);
    let existing = this.snapshots.get(key);
    const knownEpoch = this.activityEpochs.get(key) ?? (existing ? activityEpoch(existing) : 0);
    if (mutation.epoch < knownEpoch) return true;
    if (mutation.epoch > knownEpoch) {
      this.activityEpochs.set(key, mutation.epoch);
      this.activityVersions.delete(key);
      this.pendingActivityMutations.delete(key);
      if (existing) existing = resetConversationActivities(existing, mutation.epoch);
    }
    if (!existing) {
      this.bufferActivityMutation(key, mutation);
      return true;
    }
    this.seedActivityVersions(key, existing);
    const applied = applyConversationActivityMutation(
      existing,
      mutation,
      this.activityVersionMap(key)
    );
    if (applied.outcome === 'missing-step') {
      this.bufferActivityMutation(key, mutation);
      return true;
    }
    if (applied.outcome === 'stale') return true;
    this.snapshots.set(key, applied.run);
    for (const handlers of this.handlers.get(collaborationId) ?? [])
      notifyRuntimeListener(() => handlers.onRun(applied.run));
    return true;
  }

  private mergeRunSnapshot(key: string, next: CollaborationRunView): CollaborationRunView {
    const previous = this.snapshots.get(key);
    const preparationStages = mergePreparationStages(
      previous?.preparationStages,
      next.preparationStages,
      this.pendingPreparationStages.get(key)
    );
    this.pendingPreparationStages.delete(key);
    // Older realtime projections omit admission metadata. Absence is not an
    // explicit empty selection; never erase a REST-restored plugin combination.
    next = {
      ...next,
      preparationStages: preparationStages.length ? preparationStages : undefined,
      ...(next.modelPreference === undefined && previous?.modelPreference !== undefined
        ? { modelPreference: previous.modelPreference }
        : {}),
      ...(next.thinkingEffort === undefined && previous?.thinkingEffort !== undefined
        ? { thinkingEffort: previous.thinkingEffort }
        : {}),
      ...(next.speedPreference === undefined && previous?.speedPreference !== undefined
        ? { speedPreference: previous.speedPreference }
        : {}),
      ...(next.modelParameters === undefined && previous?.modelParameters !== undefined
        ? { modelParameters: previous.modelParameters }
        : {}),
      ...(next.modelParameterProfileRevision === undefined &&
      previous?.modelParameterProfileRevision !== undefined
        ? { modelParameterProfileRevision: previous.modelParameterProfileRevision }
        : {}),
      ...(next.plugins === undefined && previous?.plugins !== undefined
        ? { plugins: previous.plugins }
        : {}),
      ...(next.capabilityMode === undefined && previous?.capabilityMode !== undefined
        ? { capabilityMode: previous.capabilityMode }
        : {}),
      ...(next.requestedPlugins === undefined && previous?.requestedPlugins !== undefined
        ? { requestedPlugins: previous.requestedPlugins }
        : {}),
      ...(next.attachments === undefined && previous?.attachments !== undefined
        ? { attachments: previous.attachments }
        : {}),
      ...(next.userInputs === undefined && previous?.userInputs !== undefined
        ? { userInputs: previous.userInputs }
        : {}),
      ...(next.inputResults === undefined && previous?.inputResults !== undefined
        ? { inputResults: previous.inputResults }
        : {}),
      ...(previous?.officeEvidence !== undefined &&
      (next.officeEvidence === undefined ||
        compareSnapshotTime(next.updatedAt, previous.updatedAt) < 0 ||
        activityEpoch(next) < activityEpoch(previous))
        ? { officeEvidence: previous.officeEvidence }
        : {}),
      ...(previous?.documentReceipts !== undefined &&
      (next.documentReceipts === undefined ||
        compareSnapshotTime(next.updatedAt, previous.updatedAt) < 0 ||
        activityEpoch(next) < activityEpoch(previous))
        ? { documentReceipts: previous.documentReceipts }
        : {}),
      ...(previous?.eventWaits !== undefined &&
      (next.eventWaits === undefined ||
        compareSnapshotTime(next.updatedAt, previous.updatedAt) < 0 ||
        activityEpoch(next) < activityEpoch(previous))
        ? { eventWaits: previous.eventWaits }
        : next.eventWaits === undefined
          ? {}
          : {
              eventWaits: next.eventWaits.map((wait) => {
                const settled = previous?.eventWaits?.find(
                  (item) => item.id === wait.id && item.completedAt
                );
                return settled && !wait.completedAt ? settled : wait;
              })
            }),
      // Settled interactions are append-only within this exact run. A sparse
      // event must not erase a receipt already restored from durable history.
      approvalHistory: mergeInteractionHistory(previous?.approvalHistory, next.approvalHistory),
      inputHistory: mergeInteractionHistory(previous?.inputHistory, next.inputHistory)
    };
    const knownEpoch = Math.max(
      this.activityEpochs.get(key) ?? 0,
      previous ? activityEpoch(previous) : 0
    );
    const incomingEpoch = activityEpoch(next);
    let activityPrevious = previous;
    let activityIncoming = next;
    if (incomingEpoch > knownEpoch) {
      this.activityEpochs.set(key, incomingEpoch);
      this.activityVersions.delete(key);
      activityPrevious = undefined;
      const pending = this.pendingActivityMutations.get(key);
      if (pending) {
        for (const [activityId, mutation] of pending) {
          if (mutation.epoch < incomingEpoch) pending.delete(activityId);
        }
        if (!pending.size) this.pendingActivityMutations.delete(key);
      }
    } else if (incomingEpoch < knownEpoch) {
      activityIncoming = resetConversationActivities(next, knownEpoch);
    } else {
      this.activityEpochs.set(key, incomingEpoch);
    }
    if (activityPrevious) this.seedActivityVersions(key, activityPrevious);
    const withOutput = mergeRunOutputDeltas(
      next,
      previous,
      this.pendingOutputDeltas.get(key) ?? []
    );
    this.pendingOutputDeltas.delete(key);
    let run = mergeRunActivities(
      withOutput,
      activityIncoming,
      activityPrevious,
      this.activityVersionMap(key)
    );
    if (incomingEpoch < knownEpoch && previous) {
      run = {
        ...run,
        activityWindow: previous.activityWindow
      };
    }
    this.seedActivityVersions(key, run);

    const pending = this.pendingActivityMutations.get(key);
    if (!pending?.size) return guardMonotonicRunState(previous, next, run);
    const ordered = [...pending.values()].sort(
      (left, right) =>
        left.epoch - right.epoch ||
        left.revision - right.revision ||
        left.activityId.localeCompare(right.activityId)
    );
    for (const mutation of ordered) {
      const activeEpoch = this.activityEpochs.get(key) ?? activityEpoch(run);
      if (mutation.epoch < activeEpoch) {
        pending.delete(mutation.activityId);
        continue;
      }
      if (mutation.epoch > activeEpoch) {
        run = resetConversationActivities(run, mutation.epoch);
        this.activityEpochs.set(key, mutation.epoch);
        this.activityVersions.delete(key);
      }
      const applied = applyConversationActivityMutation(
        run,
        mutation,
        this.activityVersionMap(key)
      );
      if (applied.outcome === 'missing-step') continue;
      pending.delete(mutation.activityId);
      if (applied.outcome === 'applied') run = applied.run;
    }
    if (!pending.size) this.pendingActivityMutations.delete(key);
    return guardMonotonicRunState(previous, next, run);
  }

  private seedActivityVersions(key: string, run: CollaborationRunView) {
    const epoch = activityEpoch(run);
    const knownEpoch = this.activityEpochs.get(key) ?? 0;
    if (epoch < knownEpoch) return;
    if (epoch > knownEpoch) {
      this.activityEpochs.set(key, epoch);
      this.activityVersions.delete(key);
    }
    const versions = this.activityVersionMap(key);
    for (const activity of run.activities ?? []) {
      const id = canonicalActivityID(activity);
      const revision = positiveInteger(activity.revision);
      if (id && revision && revision > (versions.get(id)?.revision ?? 0))
        versions.set(id, { revision, removed: false });
    }
    for (const step of run.steps) {
      for (const turn of step.agentLoop?.turns ?? []) {
        for (const activity of turn.steps) {
          const activityId = canonicalActivityID(activity);
          const revision = positiveInteger(activity.revision);
          if (!activityId || !revision) continue;
          const current = versions.get(activityId);
          if (
            !current ||
            revision > current.revision ||
            (revision === current.revision && !current.removed)
          )
            versions.set(activityId, { revision, removed: false });
        }
      }
    }
  }

  private activityVersionMap(key: string): Map<string, ActivityVersionState> {
    const existing = this.activityVersions.get(key);
    if (existing) return existing;
    const created = new Map<string, ActivityVersionState>();
    this.activityVersions.set(key, created);
    return created;
  }

  private bufferActivityMutation(key: string, mutation: PendingActivityMutation) {
    const knownEpoch = this.activityEpochs.get(key) ?? 0;
    if (mutation.epoch < knownEpoch) return;
    if (mutation.epoch > knownEpoch) {
      this.activityEpochs.set(key, mutation.epoch);
      this.activityVersions.delete(key);
      this.pendingActivityMutations.delete(key);
    }
    const known = this.activityVersions.get(key)?.get(mutation.activityId);
    if (known && mutation.revision <= known.revision) return;
    const pending = this.pendingActivityMutations.get(key) ?? new Map();
    const previous = pending.get(mutation.activityId);
    if (
      !previous ||
      mutation.epoch > previous.epoch ||
      (mutation.epoch === previous.epoch && mutation.revision > previous.revision)
    )
      pending.set(mutation.activityId, mutation);
    this.pendingActivityMutations.set(key, pending);
  }

  private shouldReconnect(): boolean {
    return (
      !this.stopped &&
      (this.handlers.size > 0 || this.pending.size > 0 || this.statusListeners.size > 0)
    );
  }

  private disconnectIfIdle() {
    if (this.shouldReconnect()) return;
    this.stopped = true;
    if (this.reconnectTimer) globalThis.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const socket = this.socket;
    if (socket) {
      if (socket.readyState < 2) socket.close(1000, 'idle');
      return;
    }
    this.connecting = undefined;
    this.setStatus('disconnected');
  }

  private setStatus(status: CollaborationRuntimeStatus) {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) notifyRuntimeListener(() => listener(status));
  }

  private async requestSubscription(collaborationId: string): Promise<void> {
    if (
      !this.handlers.has(collaborationId) ||
      this.subscribed.has(collaborationId) ||
      this.subscribing.has(collaborationId)
    )
      return;
    this.subscribing.add(collaborationId);
    this.refreshConnectedStatus();
    try {
      await this.command(
        'collaboration.subscribe',
        'collaboration',
        { afterSequence: this.cursor(collaborationId) },
        { collaborationId: collaborationId }
      );
      if (!this.handlers.has(collaborationId)) return;
      this.subscribed.add(collaborationId);
      const retryTimer = this.subscriptionRetryTimers.get(collaborationId);
      if (retryTimer) globalThis.clearTimeout(retryTimer);
      this.subscriptionRetryTimers.delete(collaborationId);
    } catch {
      this.subscribed.delete(collaborationId);
      if (this.handlers.has(collaborationId)) this.scheduleSubscriptionRetry(collaborationId);
      throw new ApiError(503, '会话实时更新暂不可用', {
        code: 'collaboration_subscription_unavailable',
        retryable: true
      });
    } finally {
      this.subscribing.delete(collaborationId);
      this.refreshConnectedStatus();
    }
  }

  private scheduleSubscriptionRetry(collaborationId: string) {
    if (this.subscriptionRetryTimers.has(collaborationId) || !this.handlers.has(collaborationId))
      return;
    if (this.socket?.readyState === WebSocket.OPEN) this.setStatus('degraded');
    const timer = globalThis.setTimeout(() => {
      this.subscriptionRetryTimers.delete(collaborationId);
      void this.requestSubscription(collaborationId).catch(() => undefined);
    }, 1_000);
    this.subscriptionRetryTimers.set(collaborationId, timer);
  }

  private refreshConnectedStatus() {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const missingSubscription = [...this.handlers.keys()].some(
      (collaborationId) => !this.subscribed.has(collaborationId)
    );
    this.setStatus(missingSubscription ? 'degraded' : 'connected');
  }

  private cursor(collaborationId: string): number {
    return this.cursors.get(collaborationId) ?? this.loadCursor(collaborationId);
  }

  private loadCursor(collaborationId: string): number {
    if (this.cursors.has(collaborationId)) return this.cursors.get(collaborationId) ?? 0;
    let cursor = 0;
    try {
      const value = globalThis.sessionStorage?.getItem(cursorStorageKey(collaborationId));
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed) && parsed >= 0) cursor = parsed;
    } catch {
      // Storage can be disabled by the browser; the durable replay still works from zero.
    }
    this.cursors.set(collaborationId, cursor);
    return cursor;
  }

  private persistCursor(collaborationId: string, cursor: number) {
    this.cursors.set(collaborationId, cursor);
    try {
      globalThis.sessionStorage?.setItem(cursorStorageKey(collaborationId), String(cursor));
    } catch {
      // An in-memory cursor remains valid for the lifetime of this page.
    }
  }
}

function notifyRuntimeListener(notify: () => void): void {
  try {
    notify();
  } catch (error) {
    console.warn('[collaboration-runtime] subscriber failed', error);
  }
}

const channel = new CollaborationRuntimeChannel();

export function observeCollaborationRuntimeStatus(
  listener: (status: CollaborationRuntimeStatus) => void
): () => void {
  return channel.observeStatus(listener);
}

export async function startCollaborationRun(
  body: StartCollaborationRunRequest,
  handlers: CollaborationRunHandlers,
  options: { signal?: AbortSignal } = {}
): Promise<CollaborationRunView> {
  const result = await submitCollaborationMessageCommand(body, handlers, options, 'run.start');
  if ('inputId' in result) throw new ApiError(502, '任务服务未返回执行记录');
  return result;
}

/** A draft only. Keep requestKey stable when retrying an uncertain response. */
export async function draftEntryPlan(body: DraftEntryPlanRequest): Promise<EntryPlan> {
  const { collaborationId, ...payload } = body;
  // Distinct transport IDs keep concurrent replay promises independent.
  const ack = await channel.command('plan.draft', 'collaboration', payload, { collaborationId });
  const plan = parseEntryPlan(asRecord(ack.payload).plan);
  if (plan.content.collaborationId !== (collaborationId ?? ''))
    throw new ApiError(502, '入口计划与目标会话不匹配');
  return plan;
}

export async function getEntryPlan(
  ref: EntryPlanRef,
  collaborationId?: string
): Promise<EntryPlan> {
  const ack = await channel.command('plan.get', 'collaboration', { ref }, { collaborationId });
  const plan = parseEntryPlan(asRecord(ack.payload).plan);
  if (
    plan.ref.planId !== ref.planId ||
    plan.ref.planRevision !== ref.planRevision ||
    plan.ref.digest !== ref.digest ||
    plan.content.collaborationId !== (collaborationId ?? '')
  )
    throw new ApiError(502, '入口计划版本或目标会话不匹配');
  return plan;
}

/** Retry with the same reference, but a fresh transport command ID. */
export async function confirmEntryPlan(
  ref: EntryPlanRef,
  collaborationId?: string
): Promise<EntryPlanConfirmation> {
  const expected = parseEntryPlanRef(ref);
  const ack = await channel.command(
    'plan.confirm',
    'collaboration',
    { ref: expected },
    {
      collaborationId
    }
  );
  const receipt = parseEntryPlanConfirmation(ack.payload, expected, collaborationId);
  if (ack.collaborationId !== receipt.collaborationId || ack.runId !== receipt.runId) {
    throw new ApiError(502, '计划确认信封与运行回执不匹配');
  }
  return receipt;
}

export function sendCollaborationMessage(
  body: SendCollaborationMessageRequest,
  handlers: CollaborationRunHandlers,
  options: { signal?: AbortSignal } = {}
): Promise<CollaborationMessageResult> {
  return submitCollaborationMessageCommand(body, handlers, options, 'message.send');
}

async function submitCollaborationMessageCommand(
  body: SendCollaborationMessageRequest,
  handlers: CollaborationRunHandlers,
  options: { signal?: AbortSignal },
  commandType: 'run.start' | 'message.send'
): Promise<CollaborationMessageResult> {
  if (options.signal?.aborted)
    throw new ApiError(499, '发送等待已停止', { code: 'collaboration_runtime_cancelled' });
  const { message, userMessage, collaborationId, ...preferences } = body;
  const commandId = body.requestKey || messageId('cmd');
  const ack = await channel.command(
    commandType,
    'collaboration',
    {
      ...preferences,
      input: { text: message, ...(userMessage ? { userText: userMessage } : {}) },
      executionMode: 'interactive'
    },
    { collaborationId: collaborationId, id: commandId }
  );
  const result = asRecord(ack.payload);
  const acceptedCollaborationId = String(result.collaborationId ?? '');
  if (result.inputId) return collaborationInputReceipt(result, acceptedCollaborationId);
  const runId = String(result.runId ?? '');
  if (!acceptedCollaborationId || !runId)
    throw new ApiError(502, '任务服务未返回会话或执行记录标识');
  const snapshot = admittedRunFromAck(result, acceptedCollaborationId, runId);
  const admitted = snapshot ? channel.primeRun(snapshot) : undefined;
  // The user may stop while admission is in flight. Once its durable identity
  // arrives, cancel that exact Run instead of silently starting it anyway.
  const cancelAdmitted = async () => {
    const stopped = await cancelCollaborationRun(acceptedCollaborationId, runId);
    notifyRuntimeListener(() => handlers.onRun(stopped));
    return stopped;
  };
  if (options.signal?.aborted) return cancelAdmitted();
  if (admitted) {
    notifyRuntimeListener(() => handlers.onRun(admitted));
    return admitted;
  }
  const unsubscribe = channel.subscribe(acceptedCollaborationId, handlers);
  try {
    return await channel.waitForRun(acceptedCollaborationId, runId, options.signal);
  } catch (error) {
    if (options.signal?.aborted) return cancelAdmitted();
    throw error;
  } finally {
    unsubscribe();
  }
}

export async function appendCollaborationInput(
  body: AppendCollaborationInputRequest
): Promise<CollaborationInputReceipt> {
  const collaborationId = body.collaborationId.trim();
  const expectedRunId = body.expectedRunId?.trim() ?? '';
  const text = body.text.trim();
  const clientMessageId = body.clientMessageId?.trim() ?? '';
  const commandId = body.commandId?.trim() || messageId('input');
  const source = body.source ?? 'composer';
  if (
    !collaborationId ||
    collaborationId.length > 64 ||
    !text ||
    Array.from(text).length > 65_536 ||
    !['steer', 'queue', 'auto'].includes(body.mode) ||
    !['composer', 'form', 'meeting_transcript', 'meeting_end'].includes(source) ||
    clientMessageId.length > 256 ||
    commandId.length > 256 ||
    (body.mode === 'steer' && !expectedRunId) ||
    expectedRunId.length > 64
  ) {
    throw new ApiError(400, '追加消息参数无效', { code: 'collaboration_input_invalid' });
  }
  const ack = await channel.command(
    'input.append',
    'collaboration',
    {
      mode: body.mode,
      source,
      clientMessageId,
      input: {
        text,
        ...(body.userMessage ? { userMessage: body.userMessage } : {}),
        ...(body.attachmentIds?.length ? { attachmentIds: body.attachmentIds } : {}),
        ...(body.grants?.length ? { grants: body.grants } : {})
      }
    },
    {
      collaborationId,
      ...(expectedRunId ? { runId: expectedRunId } : {}),
      id: commandId
    }
  );
  const payload = asRecord(ack.payload);
  return collaborationInputReceipt(payload, collaborationId);
}

function collaborationInputReceipt(
  payload: Record<string, unknown>,
  collaborationId: string
): CollaborationInputReceipt {
  const delivery = String(payload.delivery ?? '');
  const status = String(payload.status ?? '');
  const requestedMode = String(payload.requestedMode ?? '');
  if (
    payload.accepted !== true ||
    String(payload.collaborationId ?? '') !== collaborationId ||
    !String(payload.inputId ?? '') ||
    !String(payload.messageId ?? '') ||
    !['steer', 'queue', 'auto'].includes(requestedMode) ||
    !['next_step', 'next_turn'].includes(delivery) ||
    !['pending', 'applied', 'promoted'].includes(status) ||
    !String(payload.sourceRunId ?? '')
  ) {
    throw new ApiError(502, '会话服务未确认追加消息');
  }
  return {
    accepted: true,
    created: payload.created === true,
    collaborationId,
    inputId: String(payload.inputId),
    messageId: String(payload.messageId),
    ...(String(payload.clientMessageId ?? '')
      ? { clientMessageId: String(payload.clientMessageId) }
      : {}),
    requestedMode: requestedMode as CollaborationInputMode,
    delivery: delivery as CollaborationInputReceipt['delivery'],
    status: status as CollaborationInputReceipt['status'],
    sourceRunId: String(payload.sourceRunId),
    ...(typeof payload.createdAt === 'string' ? { createdAt: payload.createdAt } : {}),
    ...(String(payload.targetRunId ?? '') ? { targetRunId: String(payload.targetRunId) } : {})
  };
}

export async function compactCollaborationContext(
  collaborationId: string
): Promise<CollaborationContextCompactionResult> {
  const canonical = collaborationId.trim();
  if (!canonical) throw new ApiError(400, '缺少要整理上下文的会话标识');
  const ack = await channel.command(
    'context.compact',
    'collaboration',
    {},
    { collaborationId: canonical }
  );
  const payload = asRecord(ack.payload);
  const acceptedCollaborationId = String(payload.collaborationId ?? '');
  if (payload.accepted !== true || acceptedCollaborationId !== canonical) {
    throw new ApiError(502, '会话服务未确认上下文整理请求');
  }
  const memoryStatus = String(payload.memoryStatus ?? '');
  if (
    memoryStatus &&
    !['pending', 'updated', 'unchanged', 'unavailable', 'failed'].includes(memoryStatus)
  ) {
    throw new ApiError(502, '会话服务返回了无效的上下文整理状态');
  }
  return {
    accepted: true,
    created: payload.created !== false,
    collaborationId: acceptedCollaborationId,
    ...(typeof payload.runId === 'string' && payload.runId ? { runId: payload.runId } : {}),
    ...(typeof payload.cycleId === 'string' && payload.cycleId ? { cycleId: payload.cycleId } : {}),
    ...(memoryStatus
      ? {
          memoryStatus: memoryStatus as CollaborationContextCompactionResult['memoryStatus']
        }
      : {})
  };
}

export function primeCollaborationRun(run: CollaborationRunView): CollaborationRunView {
  return channel.primeRun(run);
}

export function admittedRunFromAck(
  payload: Record<string, unknown>,
  collaborationId: string,
  runId: string
): CollaborationRunView | undefined {
  return runFromValue(payload.run, collaborationId, runId);
}

function runFromValue(
  value: unknown,
  collaborationId: string,
  runId: string
): CollaborationRunView | undefined {
  const run = asRecord(value);
  const collaborationMode = String(run.collaborationMode ?? 'adaptive');
  if (
    run.runtimeMode !== undefined &&
    run.runtimeMode !== null &&
    !isRuntimeModeView(run.runtimeMode)
  )
    return undefined;
  if (!['adaptive', 'focused', 'parallel'].includes(collaborationMode)) return undefined;
  if (run.goalProgress !== undefined && !validGoalProgress(run.goalProgress, asRecord(run.goal).id))
    return undefined;
  const presentation = presentationFromValue(run.presentation);
  const hasActivityWindow = Object.prototype.hasOwnProperty.call(run, 'activityWindow');
  const activityWindow = hasActivityWindow
    ? activityWindowFromValue(run.activityWindow)
    : undefined;
  const hasOfficeEvidence = Object.prototype.hasOwnProperty.call(run, 'officeEvidence');
  const officeEvidence = hasOfficeEvidence
    ? officeEvidenceFromValue(run.officeEvidence)
    : undefined;
  const hasUserInputs = Object.prototype.hasOwnProperty.call(run, 'userInputs');
  const userInputs = hasUserInputs ? runUserInputsFromValue(run.userInputs) : undefined;
  const hasDocumentReceipts = Object.prototype.hasOwnProperty.call(run, 'documentReceipts');
  const documentReceipts = hasDocumentReceipts
    ? documentReceiptsFromValue(run.documentReceipts)
    : undefined;
  const hasEventWaits = Object.prototype.hasOwnProperty.call(run, 'eventWaits');
  const eventWaits = hasEventWaits ? eventWaitsFromValue(run.eventWaits) : undefined;
  if (
    String(run.collaborationId ?? '') !== collaborationId ||
    String(run.runId ?? '') !== runId ||
    ![
      'received',
      'planning',
      'queued',
      'running',
      'waiting_approval',
      'waiting_input',
      'pausing',
      'paused',
      'interrupting',
      'interrupted',
      'cancelling',
      'succeeded',
      'partial',
      'failed',
      'cancelled'
    ].includes(String(run.status ?? '')) ||
    !presentation ||
    (hasActivityWindow && !activityWindow) ||
    (hasOfficeEvidence && !officeEvidence) ||
    (hasUserInputs && !userInputs) ||
    (hasDocumentReceipts && !documentReceipts) ||
    (hasEventWaits && !eventWaits) ||
    !run.goal ||
    !Array.isArray(run.steps) ||
    !run.usage ||
    typeof run.createdAt !== 'string' ||
    typeof run.updatedAt !== 'string'
  ) {
    return undefined;
  }
  if (run.activities !== undefined) {
    if (!Array.isArray(run.activities)) return undefined;
    const activities: CollaborationRunActivityView[] = [];
    for (const value of run.activities) {
      const item = asRecord(value);
      const parsed = activityFromMutationPayload(value, {
        type: 'upsert',
        scope: 'run',
        epoch: activityWindow?.epoch ?? 1,
        activityId: stringValue(item.activityId) ?? '',
        parentActivityId: stringValue(item.parentActivityId) ?? '',
        revision: positiveInteger(item.revision) ?? 0,
        stepId: '',
        turn: 0,
        sequence: 0
      });
      if (!parsed || !parsed.activityId || !parsed.parentActivityId || !parsed.revision)
        return undefined;
      activities.push(parsed);
    }
    return {
      ...run,
      collaborationMode,
      presentation,
      activities,
      ...(officeEvidence ? { officeEvidence } : {}),
      ...(documentReceipts ? { documentReceipts } : {}),
      ...(eventWaits ? { eventWaits } : {}),
      ...(userInputs ? { userInputs } : {})
    } as unknown as CollaborationRunView;
  }
  return {
    ...run,
    collaborationMode,
    presentation,
    ...(officeEvidence ? { officeEvidence } : {}),
    ...(documentReceipts ? { documentReceipts } : {}),
    ...(eventWaits ? { eventWaits } : {}),
    ...(userInputs ? { userInputs } : {})
  } as unknown as CollaborationRunView;
}

function eventWaitsFromValue(value: unknown): CollaborationRunView['eventWaits'] {
  if (!Array.isArray(value)) return undefined;
  const result: NonNullable<CollaborationRunView['eventWaits']> = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const item = asRecord(raw);
    const id = stringValue(item.id);
    const matterId = stringValue(item.matterId);
    const objectType = stringValue(item.objectType);
    const objectRef = stringValue(item.objectRef);
    const expectedCondition = stringValue(item.expectedCondition);
    const state = stringValue(item.state);
    const label = stringValue(item.label);
    const detail = stringValue(item.detail);
    const startedAt = stringValue(item.startedAt);
    const deadline = stringValue(item.deadline);
    const completedAt = stringValue(item.completedAt);
    const receipt = stringValue(item.receipt);
    const hasReceipt = state === 'satisfied' || state === 'unmet';
    const terminal = [
      'satisfied',
      'unmet',
      'cancelled',
      'expired',
      'invalidated',
      'interrupted'
    ].includes(state ?? '');
    if (
      !id ||
      id.length > 128 ||
      seen.has(id) ||
      !matterId ||
      matterId.length > 128 ||
      !objectType ||
      !['test_result', 'document_version'].includes(objectType) ||
      !objectRef ||
      objectRef.length > 200 ||
      !expectedCondition ||
      expectedCondition.length > 200 ||
      !state ||
      ![
        'pending',
        'paused',
        'cancelling',
        'satisfied',
        'cancelled',
        'expired',
        'invalidated',
        'unmet',
        'interrupted'
      ].includes(state) ||
      !label ||
      label.length > 200 ||
      !detail ||
      detail.length > 500 ||
      !startedAt ||
      !Number.isFinite(Date.parse(startedAt)) ||
      (item.deadline !== undefined &&
        (!deadline ||
          !Number.isFinite(Date.parse(deadline)) ||
          Date.parse(deadline) <= Date.parse(startedAt))) ||
      terminal !== Boolean(completedAt) ||
      (item.completedAt !== undefined &&
        (!completedAt ||
          !Number.isFinite(Date.parse(completedAt)) ||
          Date.parse(completedAt) < Date.parse(startedAt))) ||
      (hasReceipt && (!receipt || !/^sha256:[a-f0-9]{64}$/.test(receipt))) ||
      (!hasReceipt && item.receipt !== undefined)
    )
      return undefined;
    seen.add(id);
    result.push({
      id,
      matterId,
      objectType: objectType as NonNullable<
        CollaborationRunView['eventWaits']
      >[number]['objectType'],
      objectRef,
      expectedCondition,
      state: state as NonNullable<CollaborationRunView['eventWaits']>[number]['state'],
      label,
      detail,
      startedAt,
      ...(deadline ? { deadline } : {}),
      ...(completedAt ? { completedAt } : {}),
      ...(receipt ? { receipt } : {})
    });
  }
  return result;
}

function documentReceiptsFromValue(value: unknown): CollaborationRunView['documentReceipts'] {
  if (!Array.isArray(value)) return undefined;
  const result: NonNullable<CollaborationRunView['documentReceipts']> = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const item = asRecord(raw);
    const activityId = stringValue(item.activityId);
    const revision = positiveInteger(item.revision);
    const documentId = stringValue(item.documentId);
    const version = positiveInteger(item.version);
    const digest = stringValue(item.digest);
    const format = stringValue(item.format);
    const name = stringValue(item.name);
    if (
      !activityId ||
      activityId.length > 256 ||
      seen.has(activityId) ||
      !revision ||
      !documentId ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(documentId) ||
      !version ||
      !digest ||
      !/^sha256:[a-f0-9]{64}$/.test(digest) ||
      !format ||
      !['docx', 'pptx', 'xlsx', 'pdf'].includes(format) ||
      !name ||
      Array.from(name).length > 256
    )
      return undefined;
    const attachmentId = stringValue(item.attachmentId);
    const sizeBytes = nonNegativeInteger(item.sizeBytes);
    if (
      item.attachmentId !== undefined &&
      (!attachmentId || !/^[A-Za-z0-9_-]{1,128}$/.test(attachmentId))
    )
      return undefined;
    if (item.sizeBytes !== undefined && sizeBytes === undefined) return undefined;
    seen.add(activityId);
    result.push({
      activityId,
      revision,
      documentId,
      version,
      digest,
      format: format as NonNullable<CollaborationRunView['documentReceipts']>[number]['format'],
      name,
      ...(attachmentId ? { attachmentId } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {})
    });
  }
  return result;
}

function runUserInputsFromValue(value: unknown): CollaborationRunView['userInputs'] | undefined {
  if (!Array.isArray(value) || value.length > 256) return undefined;
  const inputs: NonNullable<CollaborationRunView['userInputs']> = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    const input = asRecord(candidate);
    const id = String(input.id ?? '').trim();
    const content = String(input.content ?? '').trim();
    const source = String(input.source ?? '');
    const createdAt = String(input.createdAt ?? '');
    if (
      !id ||
      id.length > 256 ||
      seen.has(id) ||
      !content ||
      Array.from(content).length > 65_536 ||
      !['composer', 'form', 'meeting_transcript', 'meeting_end'].includes(source) ||
      !createdAt ||
      !Number.isFinite(Date.parse(createdAt))
    ) {
      return undefined;
    }
    seen.add(id);
    inputs.push({
      id,
      content,
      source: source as NonNullable<CollaborationRunView['userInputs']>[number]['source'],
      createdAt,
      ...(Array.isArray(input.attachments)
        ? { attachments: input.attachments as NonNullable<CollaborationRunView['attachments']> }
        : {})
    });
  }
  return inputs;
}

function activityWindowFromValue(
  value: unknown
): CollaborationRunView['activityWindow'] | undefined {
  const window = asRecord(value);
  const epoch = positiveInteger(window.epoch);
  const retained = nonNegativeInteger(window.retained);
  if (!epoch || retained === undefined || typeof window.hasEarlier !== 'boolean') return undefined;
  const historyCursor = stringValue(window.historyCursor);
  return {
    epoch,
    retained,
    hasEarlier: window.hasEarlier,
    ...(historyCursor ? { historyCursor } : {})
  };
}

function officeEvidenceFromValue(
  value: unknown
): CollaborationRunView['officeEvidence'] | undefined {
  const evidence = asRecord(value);
  const totalCalls = nonNegativeInteger(evidence.totalCalls);
  if (
    totalCalls === undefined ||
    typeof evidence.truncated !== 'boolean' ||
    !Array.isArray(evidence.receipts) ||
    evidence.receipts.length > 128 ||
    evidence.receipts.length > totalCalls
  )
    return undefined;
  const receipts: NonNullable<CollaborationRunView['officeEvidence']>['receipts'] = [];
  for (const raw of evidence.receipts) {
    const receipt = asRecord(raw);
    const callId = stringValue(receipt.callId);
    const operation = stringValue(receipt.operation);
    const documentId = stringValue(receipt.documentId);
    const version = positiveInteger(receipt.version);
    const digest = stringValue(receipt.digest);
    const format = stringValue(receipt.format);
    if (
      !callId ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(callId) ||
      !operation ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/u.test(operation) ||
      !documentId ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(documentId) ||
      !version ||
      !digest ||
      !/^(?:sha256:)?[0-9a-f]{64}$/u.test(digest) ||
      !format ||
      !['docx', 'pptx', 'xlsx', 'pdf', 'markdown', 'text', 'code'].includes(format)
    )
      return undefined;
    receipts.push({ callId, operation, documentId, version, digest, format });
  }
  return { totalCalls, truncated: evidence.truncated, receipts };
}

function presentationFromValue(value: unknown): CollaborationRunPresentationView | undefined {
  const presentation = asRecord(value);
  // Snapshots written before the server-side empty-slice fix encoded an empty
  // action list as null. Keep those durable historical events readable while
  // still rejecting every other malformed action value.
  const allowedActions = presentation.allowedActions === null ? [] : presentation.allowedActions;
  if (
    !['active', 'waiting', 'terminal'].includes(String(presentation.lifecycle ?? '')) ||
    typeof presentation.stage !== 'number' ||
    !Number.isInteger(presentation.stage) ||
    Number(presentation.stage) < 0 ||
    Number(presentation.stage) > 3 ||
    typeof presentation.label !== 'string' ||
    typeof presentation.detail !== 'string' ||
    typeof presentation.activity !== 'string' ||
    typeof presentation.tone !== 'string' ||
    !Array.isArray(allowedActions) ||
    !allowedActions.every((action) =>
      ['pause', 'continue', 'cancel', 'retry', 'resume'].includes(String(action))
    )
  )
    return undefined;
  return { ...presentation, allowedActions } as unknown as CollaborationRunPresentationView;
}

export async function subscribeCollaboration(
  collaborationId: string,
  signal: AbortSignal,
  handlers: CollaborationRunHandlers | ((run: CollaborationRunView) => void)
): Promise<void> {
  const unsubscribe = channel.subscribe(
    collaborationId,
    typeof handlers === 'function' ? { onRun: handlers } : handlers
  );
  await new Promise<void>((resolve) => {
    const stop = () => {
      unsubscribe();
      resolve();
    };
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

export async function cancelCollaborationRun(
  collaborationId: string,
  runId: string
): Promise<CollaborationRunView> {
  return controlCollaborationRun('run.cancel', collaborationId, runId);
}

export async function pauseCollaborationRun(
  collaborationId: string,
  runId: string
): Promise<CollaborationRunView> {
  return controlCollaborationRun('run.pause', collaborationId, runId);
}

export async function continueCollaborationRun(
  collaborationId: string,
  runId: string
): Promise<CollaborationRunView> {
  return controlCollaborationRun('run.continue', collaborationId, runId);
}

export async function interruptCollaborationRun(
  collaborationId: string,
  runId: string
): Promise<CollaborationRunView> {
  return controlCollaborationRun('run.interrupt', collaborationId, runId);
}

export async function resumeCollaborationRun(
  collaborationId: string,
  runId: string
): Promise<CollaborationRunView> {
  return controlCollaborationRun('run.resume', collaborationId, runId);
}

export async function retryCollaborationRun(
  collaborationId: string,
  runId: string
): Promise<CollaborationRunView> {
  return controlCollaborationRun('run.retry', collaborationId, runId);
}

export async function decideCollaborationRunApproval(
  collaborationId: string,
  runId: string,
  body: DecideCollaborationRunApprovalRequest
): Promise<CollaborationRunView> {
  await channel.command('approval.decide', 'collaboration', body, {
    collaborationId: collaborationId,
    runId: runId
  });
  // The command ACK is emitted only after the durable decision commits. Read
  // that state directly: the WebSocket subscription may still be restoring,
  // and waiting for its next projection can leave the approval button spinning
  // even though the operation has already been approved and executed.
  const run = await apiQuery<CollaborationRunView>('/api/self/v1/collaboration-run', {
    query: { collaborationId, runId }
  });
  return channel.primeRun(run);
}

export async function provideCollaborationRunInput(
  collaborationId: string,
  runId: string,
  body: ProvideCollaborationRunInputRequest
): Promise<CollaborationRunView> {
  await channel.command('input.provide', 'collaboration', body, {
    id: `input-result:${runId}:${body.interactionId}:${body.expectedVersion}`,
    collaborationId: collaborationId,
    runId: runId
  });
  return channel.waitForRun(
    collaborationId,
    runId,
    undefined,
    (run) =>
      !(run.inputRequests ?? []).some(
        (request) => request.interactionId === body.interactionId && request.status === 'pending'
      )
  );
}

async function controlCollaborationRun(
  type: 'run.cancel' | 'run.pause' | 'run.continue' | 'run.interrupt' | 'run.resume' | 'run.retry',
  collaborationId: string,
  runId: string
): Promise<CollaborationRunView> {
  const ack = await channel.command(
    type,
    'collaboration',
    {},
    { collaborationId: collaborationId, runId: runId }
  );
  const payload = asRecord(ack.payload);
  const state = String(payload.state ?? '') as CollaborationRunView['status'];
  const presentation = presentationFromValue(payload.presentation);
  const projected = state
    ? channel.applyAcknowledgedState(
        collaborationId,
        runId,
        state,
        presentation,
        stringValue(payload.updatedAt)
      )
    : undefined;
  if (projected) return projected;
  return apiQuery<CollaborationRunView>('/api/self/v1/collaboration-run', {
    query: { collaborationId: collaborationId, runId: runId }
  });
}

function collaborationRuntimeURL(): string {
  const base = apiBaseUrl();
  const url = new URL(`${base}/api/self/v1/collaboration-runtime-channel`, window.location.href);
  const tenantScope = getActiveTenantScope();
  if (tenantScope) url.searchParams.set('tid', tenantScope);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

function progressFromEvent(
  envelope: CollaborationRuntimeEnvelope
): CollaborationRunPlanningProgress | undefined {
  const sequence = envelope.sequence ?? 0;
  switch (envelope.type) {
    case 'run.created':
      return {
        sequence,
        runId: envelope.runId,
        phase: 'analyzing',
        message: '正在接收你的需求…'
      };
    case 'run.planning':
      return {
        sequence,
        runId: envelope.runId,
        phase: 'analyzing',
        message: '正在理解你的需求…'
      };
    case 'run.planned':
      return {
        sequence,
        runId: envelope.runId,
        phase: 'planned',
        message: '执行计划已建立'
      };
    default:
      return undefined;
  }
}

function lifecycleFromEvent(
  envelope: CollaborationRuntimeEnvelope
): CollaborationRunLifecycleEvent | undefined {
  if (
    envelope.type !== 'lifecycle.event' ||
    !Number.isSafeInteger(envelope.sequence) ||
    envelope.sequence! < 1 ||
    !envelope.id.trim()
  )
    return undefined;
  const payload = asRecord(envelope.payload);
  const dropped = asRecord(payload.dropped);
  const memory = asRecord(payload.memory);
  const conversationTurns = Number(dropped.conversationTurns);
  const observations = Number(dropped.observations);
  const total = conversationTurns + observations;
  const lifecycle = String(payload.lifecycle ?? '');
  const cycleId = String(payload.cycleId ?? '');
  const stage = String(payload.stage ?? '');
  const trigger = String(payload.trigger ?? '');
  const memoryStatus = String(memory.status ?? '');
  if (
    !hasOnlyKeys(payload, ['lifecycle', 'cycleId', 'stage', 'trigger', 'dropped', 'memory']) ||
    !hasOnlyKeys(dropped, ['conversationTurns', 'observations']) ||
    !hasOnlyKeys(memory, ['status']) ||
    lifecycle !== 'context.compaction' ||
    !/^cmp_[0-9a-f]{32}$/.test(cycleId) ||
    !['started', 'completed'].includes(stage) ||
    !['admission', 'host_round', 'replan', 'manual'].includes(trigger) ||
    !Number.isSafeInteger(conversationTurns) ||
    conversationTurns < 0 ||
    !Number.isSafeInteger(observations) ||
    observations < 0 ||
    total < 1 ||
    total > 4096 ||
    (stage === 'started' && memoryStatus !== 'pending') ||
    (stage === 'completed' &&
      !['updated', 'unchanged', 'unavailable', 'failed'].includes(memoryStatus)) ||
    (envelope.occurredAt !== undefined && typeof envelope.occurredAt !== 'string')
  )
    return undefined;
  return {
    id: envelope.id,
    sequence: envelope.sequence!,
    ...(envelope.runId ? { runId: envelope.runId } : {}),
    ...(envelope.occurredAt ? { occurredAt: envelope.occurredAt } : {}),
    lifecycle: 'context.compaction',
    cycleId,
    stage: stage as CollaborationRunLifecycleEvent['stage'],
    trigger: trigger as CollaborationRunLifecycleEvent['trigger'],
    dropped: { conversationTurns, observations },
    memory: { status: memoryStatus as CollaborationRunLifecycleEvent['memory']['status'] }
  };
}

function snapshotKey(collaborationId: string, runId: string): string {
  return `${collaborationId}\u0000${runId}`;
}

function cursorStorageKey(collaborationId: string): string {
  return `tlaic.collaboration-runtime.cursor.${collaborationId}`;
}

function mergeRunOutputDeltas(
  next: CollaborationRunView,
  previous: CollaborationRunView | undefined,
  pending: PendingOutputDelta[]
): CollaborationRunView {
  const previousSteps = new Map(previous?.steps.map((step) => [step.id, step]) ?? []);
  const pendingDirectOutput = mergeDirectOutput(next.result ?? previous?.result, pending);
  const planningOutputDeltas = mergePlanningOutputDeltas(
    next.planningOutputDeltas,
    previous?.planningOutputDeltas,
    pending
  );
  return {
    ...next,
    attachments: next.attachments ?? previous?.attachments,
    result: pendingDirectOutput
      ? { ...asRecord(next.result ?? previous?.result), answer: pendingDirectOutput }
      : (next.result ?? previous?.result),
    planningOutputDeltas: planningOutputDeltas.length ? planningOutputDeltas : undefined,
    steps: next.steps.map((step) => {
      const previousStep = previousSteps.get(step.id);
      const deltas = new Map<number, CollaborationRunOutputDeltaView>();
      for (const delta of previousStep?.outputDeltas ?? []) deltas.set(delta.sequence, delta);
      for (const delta of step.outputDeltas ?? []) deltas.set(delta.sequence, delta);
      for (const delta of pending) {
        if (delta.stepId !== step.id) continue;
        deltas.set(delta.sequence, {
          sequence: delta.sequence,
          kind: delta.kind,
          turn: delta.turn,
          text: delta.text,
          createdAt: delta.createdAt
        });
      }
      return {
        ...step,
        agentLoop: step.agentLoop ?? previousStep?.agentLoop,
        ...(deltas.size
          ? {
              outputDeltas: [...deltas.values()].sort(
                (left, right) => left.sequence - right.sequence
              )
            }
          : {})
      };
    })
  };
}

function mergePlanningOutputDeltas(
  next: CollaborationRunOutputDeltaView[] | undefined,
  previous: CollaborationRunOutputDeltaView[] | undefined,
  pending: PendingOutputDelta[]
): CollaborationRunOutputDeltaView[] {
  const deltas = new Map<number, CollaborationRunOutputDeltaView>();
  for (const delta of previous ?? []) deltas.set(delta.sequence, delta);
  for (const delta of next ?? []) deltas.set(delta.sequence, delta);
  for (const delta of pending) {
    if (delta.stepId !== planningOutputStepID) continue;
    deltas.set(delta.sequence, {
      sequence: delta.sequence,
      kind: delta.kind,
      turn: delta.turn,
      text: delta.text,
      createdAt: delta.createdAt
    });
  }
  return [...deltas.values()].sort((left, right) => left.sequence - right.sequence);
}

function mergeRunActivities(
  run: CollaborationRunView,
  incoming: CollaborationRunView,
  previous: CollaborationRunView | undefined,
  versions: Map<string, ActivityVersionState>
): CollaborationRunView {
  const incomingSteps = new Map(incoming.steps.map((step) => [step.id, step]));
  const previousSteps = new Map(previous?.steps.map((step) => [step.id, step]) ?? []);
  return {
    ...run,
    activities: mergeRunScopedActivities(incoming.activities, previous?.activities, versions),
    steps: run.steps.map((step) => {
      const agentLoop = mergeAgentLoops(
        incomingSteps.get(step.id)?.agentLoop,
        previousSteps.get(step.id)?.agentLoop,
        versions
      );
      const merged = { ...step };
      if (agentLoop) merged.agentLoop = agentLoop;
      else delete merged.agentLoop;
      return merged;
    })
  };
}

function mergeRunScopedActivities(
  incoming: CollaborationRunActivityView[] | undefined,
  previous: CollaborationRunActivityView[] | undefined,
  versions: Map<string, ActivityVersionState>
) {
  const result = new Map<string, CollaborationRunActivityView>();
  for (const activity of [...(previous ?? []), ...(incoming ?? [])]) {
    const id = activity.activityId;
    if (!id || activity.scope !== 'run') continue;
    const known = versions.get(id);
    if (known?.removed && (activity.revision ?? 0) <= known.revision) continue;
    const current = result.get(id);
    if (!current || (activity.revision ?? 0) >= (current.revision ?? 0)) result.set(id, activity);
  }
  return [...result.values()].sort(
    (left, right) =>
      String(left.startedAt ?? '').localeCompare(String(right.startedAt ?? '')) ||
      String(left.activityId).localeCompare(String(right.activityId))
  );
}

function activityEpoch(run: CollaborationRunView): number {
  return positiveInteger(run.activityWindow?.epoch) ?? 1;
}

// REST primes and slow query refetches can land after a newer WebSocket event
// has already been applied. Terminal state must never regress to non-terminal,
// and an approval/input interaction that the newer state already resolved must
// not reappear from an older-or-equal snapshot.
function mergeInteractionHistory<T extends { interactionId: string }>(
  previous: T[] | undefined,
  incoming: T[] | undefined
): T[] | undefined {
  if (!previous) return incoming;
  if (!incoming) return previous;
  return [
    ...new Map([...previous, ...incoming].map((item) => [item.interactionId, item])).values()
  ];
}

function guardMonotonicRunState(
  previous: CollaborationRunView | undefined,
  next: CollaborationRunView,
  run: CollaborationRunView
): CollaborationRunView {
  // A cold REST recovery has no previous snapshot to correct stale wait fields.
  if (run.presentation.lifecycle === 'terminal') {
    return { ...run, approvalRequest: undefined, inputRequests: undefined };
  }
  if (!previous) return run;
  if (previous.presentation.lifecycle === 'terminal') {
    return {
      ...run,
      status: previous.status,
      presentation: previous.presentation,
      failure: previous.failure,
      result: previous.result ?? run.result,
      approvalRequest: undefined,
      inputRequests: undefined
    };
  }
  const order = compareSnapshotTime(next.updatedAt, previous.updatedAt);
  if (order > 0) return run;
  if (order < 0) {
    // Keep the authoritative wait state and its timestamp together. Otherwise
    // one stale frame can reset the clock, letting its replay reopen a gate.
    return {
      ...run,
      status: previous.status,
      presentation: previous.presentation,
      updatedAt: previous.updatedAt,
      approvalRequest: previous.approvalRequest,
      inputRequests: previous.inputRequests,
      approvalHistory: previous.approvalHistory ?? run.approvalHistory,
      inputHistory: previous.inputHistory ?? run.inputHistory,
      inputResults: previous.inputResults ?? run.inputResults
    };
  }
  // Admission events in older servers contain the waiting state but omit the
  // card. REST hydration at the same revision must be able to fill that gap.
  // A later decision still wins; absence alone at the same wait is not one.
  if (
    order === 0 &&
    previous.status === next.status &&
    (next.status === 'waiting_approval' || next.status === 'waiting_input')
  ) {
    const settled = new Set([
      ...(previous.approvalHistory ?? []).map((item) => item.interactionId),
      ...(next.approvalHistory ?? []).map((item) => item.interactionId),
      ...(previous.inputHistory ?? []).map((item) => item.interactionId),
      ...(next.inputHistory ?? []).map((item) => item.interactionId),
      ...(previous.inputResults ?? []).map((item) => item.interactionId),
      ...(next.inputResults ?? []).map((item) => item.interactionId)
    ]);
    const approval = run.approvalRequest ?? previous.approvalRequest;
    const inputs = new Map(
      [...(previous.inputRequests ?? []), ...(run.inputRequests ?? [])]
        .filter((item) => !settled.has(item.interactionId))
        .map((item) => [item.interactionId, item])
    );
    return {
      ...run,
      approvalRequest: approval && !settled.has(approval.interactionId) ? approval : undefined,
      inputRequests: inputs.size ? [...inputs.values()] : undefined
    };
  }
  let guarded = run;
  if (!previous.approvalRequest && run.approvalRequest) {
    guarded = { ...guarded, approvalRequest: undefined };
  }
  if (run.inputRequests?.length) {
    const known = new Set(previous.inputRequests?.map((request) => request.interactionId) ?? []);
    const retained = run.inputRequests.filter((request) => known.has(request.interactionId));
    if (retained.length !== run.inputRequests.length) {
      guarded = { ...guarded, inputRequests: retained.length ? retained : undefined };
    }
  }
  return guarded;
}

function compareSnapshotTime(left: string, right: string): number {
  const millis = Date.parse(left) - Date.parse(right);
  if (millis !== 0) return millis;
  // Go persists sub-millisecond timestamps; dropping these digits can turn a
  // new question into an apparently stale snapshot.
  const fraction = (value: string) =>
    Number((value.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/u)?.[1] ?? '').padEnd(9, '0').slice(3, 9));
  return fraction(left) - fraction(right);
}

function resetConversationActivities(
  run: CollaborationRunView,
  epoch: number
): CollaborationRunView {
  return {
    ...run,
    activities: [],
    activityWindow: {
      epoch,
      retained: 0,
      hasEarlier: run.activityWindow?.hasEarlier ?? epoch > 1,
      ...(run.activityWindow?.historyCursor
        ? { historyCursor: run.activityWindow.historyCursor }
        : {})
    },
    steps: run.steps.map((step) => {
      const reset = { ...step };
      delete reset.agentLoop;
      return reset;
    })
  };
}

function refreshActivityWindow(run: CollaborationRunView, epoch: number): CollaborationRunView {
  if (!run.activityWindow && epoch === 1) return run;
  let retained = run.activities?.length ?? 0;
  for (const step of run.steps)
    for (const turn of step.agentLoop?.turns ?? []) retained += turn.steps.length;
  return {
    ...run,
    activityWindow: {
      epoch,
      retained,
      hasEarlier: run.activityWindow?.hasEarlier ?? epoch > 1,
      ...(run.activityWindow?.historyCursor
        ? { historyCursor: run.activityWindow.historyCursor }
        : {})
    }
  };
}

function mergeAgentLoops(
  incoming: CollaborationRunView['steps'][number]['agentLoop'],
  previous: CollaborationRunView['steps'][number]['agentLoop'],
  versions: Map<string, ActivityVersionState>
): CollaborationRunView['steps'][number]['agentLoop'] {
  if (!incoming && !previous) return undefined;
  const activities = new Map<string, PositionedConversationActivity>();
  const positions = new Map<string, string>();
  const put = (positioned: PositionedConversationActivity) => {
    const identity = activityIdentity(positioned);
    const position = activityPositionKey(positioned.turn, positioned.sequence);
    const previousIdentity = positions.get(position);
    if (previousIdentity && previousIdentity !== identity) activities.delete(previousIdentity);
    const prior = activities.get(identity);
    if (prior) positions.delete(activityPositionKey(prior.turn, prior.sequence));
    activities.set(identity, positioned);
    positions.set(position, identity);
  };

  for (const positioned of flattenConversationActivities(previous)) {
    const activityId = canonicalActivityID(positioned.activity);
    const known = activityId ? versions.get(activityId) : undefined;
    const revision = positiveInteger(positioned.activity.revision) ?? 0;
    if (known?.removed && known.revision >= revision) continue;
    put(positioned);
  }
  for (const positioned of flattenConversationActivities(incoming)) {
    const activityId = canonicalActivityID(positioned.activity);
    const revision = positiveInteger(positioned.activity.revision);
    if (activityId && revision) {
      const known = versions.get(activityId);
      if (known && (revision < known.revision || (revision === known.revision && known.removed)))
        continue;
    }
    put(positioned);
  }

  if (!activities.size) return undefined;

  const turns = new Map<number, PositionedConversationActivity[]>();
  for (const positioned of activities.values()) {
    const items = turns.get(positioned.turn) ?? [];
    items.push(positioned);
    turns.set(positioned.turn, items);
  }
  return {
    status: incoming?.status ?? previous?.status ?? 'pending',
    turns: [...turns.entries()]
      .sort(([left], [right]) => left - right)
      .map(([number, items]) => ({
        number,
        steps: items
          .sort((left, right) => left.sequence - right.sequence)
          .map((item) => item.activity)
      }))
  };
}

function flattenConversationActivities(
  loop: CollaborationRunView['steps'][number]['agentLoop']
): PositionedConversationActivity[] {
  const activities: PositionedConversationActivity[] = [];
  for (const turn of loop?.turns ?? []) {
    if (!positiveInteger(turn.number)) continue;
    turn.steps.forEach((activity, index) => {
      activities.push({
        activity,
        turn: turn.number,
        sequence: positiveInteger(activity.sequence) ?? index + 1
      });
    });
  }
  return activities;
}

function activityIdentity(positioned: PositionedConversationActivity): string {
  const activityId = canonicalActivityID(positioned.activity);
  if (activityId) return `id:${activityId}`;
  return `legacy:${positioned.turn}:${positioned.sequence}:${positioned.activity.kind}`;
}

function activityPositionKey(turn: number, sequence: number): string {
  return `${turn}:${sequence}`;
}

function applyConversationActivityMutation(
  run: CollaborationRunView,
  mutation: PendingActivityMutation,
  versions: Map<string, ActivityVersionState>
): {
  run: CollaborationRunView;
  outcome: 'applied' | 'stale' | 'missing-step';
} {
  const known = versions.get(mutation.activityId);
  if (known && mutation.revision <= known.revision) return { run, outcome: 'stale' };
  if (mutation.scope === 'run') {
    const activities = (run.activities ?? []).filter(
      (activity) => activity.activityId !== mutation.activityId
    );
    if (mutation.type === 'upsert' && mutation.activity) activities.push(mutation.activity);
    activities.sort(
      (left, right) =>
        String(left.startedAt ?? '').localeCompare(String(right.startedAt ?? '')) ||
        String(left.activityId).localeCompare(String(right.activityId))
    );
    versions.set(mutation.activityId, {
      revision: mutation.revision,
      removed: mutation.type === 'removed'
    });
    return {
      outcome: 'applied',
      run: refreshActivityWindow(
        { ...run, activities, updatedAt: mutation.occurredAt ?? run.updatedAt },
        mutation.epoch
      )
    };
  }
  const stepIndex = run.steps.findIndex((step) => step.id === mutation.stepId);
  if (stepIndex < 0) return { run, outcome: 'missing-step' };

  const steps = [...run.steps];
  const step = steps[stepIndex]!;
  if (mutation.type === 'upsert' && mutation.activity) {
    steps[stepIndex] = {
      ...step,
      agentLoop: upsertConversationActivity(step.agentLoop, step.status, mutation)
    };
    versions.set(mutation.activityId, { revision: mutation.revision, removed: false });
  } else {
    const agentLoop = removeConversationActivity(step.agentLoop, mutation);
    const updated = { ...step };
    if (agentLoop) updated.agentLoop = agentLoop;
    else delete updated.agentLoop;
    steps[stepIndex] = updated;
    versions.set(mutation.activityId, { revision: mutation.revision, removed: true });
  }
  return {
    outcome: 'applied',
    run: refreshActivityWindow(
      {
        ...run,
        steps,
        // An upgraded projection can move a tool from the old run-wide lane
        // into its actual model turn. Do not leave a second live copy behind.
        ...(run.activities
          ? {
              activities: run.activities.filter(
                (activity) => activity.activityId !== mutation.activityId
              )
            }
          : {}),
        updatedAt: mutation.occurredAt ?? run.updatedAt
      },
      mutation.epoch
    )
  };
}

function upsertConversationActivity(
  loop: CollaborationRunView['steps'][number]['agentLoop'],
  status: CollaborationRunView['steps'][number]['status'],
  mutation: PendingActivityMutation
): NonNullable<CollaborationRunView['steps'][number]['agentLoop']> {
  const turns = (loop?.turns ?? [])
    .map((turn) => ({
      ...turn,
      steps: turn.steps.filter(
        (activity, index) =>
          canonicalActivityID(activity) !== mutation.activityId &&
          !(
            turn.number === mutation.turn &&
            (positiveInteger(activity.sequence) ?? index + 1) === mutation.sequence
          )
      )
    }))
    .filter((turn) => turn.steps.length > 0);
  let target = turns.find((turn) => turn.number === mutation.turn);
  if (!target) {
    target = { number: mutation.turn, steps: [] };
    turns.push(target);
  }
  target.steps.push(mutation.activity!);
  target.steps.sort(
    (left, right) => (positiveInteger(left.sequence) ?? 0) - (positiveInteger(right.sequence) ?? 0)
  );
  turns.sort((left, right) => left.number - right.number);
  return { status: loop?.status ?? status, turns };
}

function removeConversationActivity(
  loop: CollaborationRunView['steps'][number]['agentLoop'],
  mutation: PendingActivityMutation
): CollaborationRunView['steps'][number]['agentLoop'] {
  if (!loop) return undefined;
  const turns = loop.turns
    .map((turn) => ({
      ...turn,
      steps: turn.steps.filter(
        (activity, index) =>
          canonicalActivityID(activity) !== mutation.activityId &&
          !(
            !canonicalActivityID(activity) &&
            turn.number === mutation.turn &&
            (positiveInteger(activity.sequence) ?? index + 1) === mutation.sequence
          )
      )
    }))
    .filter((turn) => turn.steps.length > 0);
  return turns.length ? { ...loop, turns } : undefined;
}

function activityMutationFromEnvelope(
  envelope: CollaborationRuntimeEnvelope
): PendingActivityMutation | undefined {
  const payload = asRecord(envelope.payload);
  const activityId = stringValue(payload.activityId);
  const parentActivityId = stringValue(payload.parentActivityId);
  const scope = payload.scope === 'run' ? 'run' : 'step';
  if (payload.scope !== undefined && payload.scope !== 'run' && payload.scope !== 'step')
    return undefined;
  const stepId = stringValue(payload.stepId) ?? '';
  const revision = positiveInteger(payload.revision);
  const epoch = positiveInteger(payload.epoch) ?? 1;
  const turn = positiveInteger(payload.turn) ?? 0;
  const sequence = positiveInteger(payload.sequence) ?? 0;
  if (
    !activityId ||
    !parentActivityId ||
    !revision ||
    (scope === 'step' && (!stepId || !turn || !sequence)) ||
    (scope === 'run' &&
      (payload.stepId !== undefined ||
        payload.turn !== undefined ||
        payload.sequence !== undefined))
  )
    return undefined;
  const base: PendingActivityMutation = {
    type: envelope.type === 'activity.upsert' ? 'upsert' : 'removed',
    scope,
    activityId,
    parentActivityId,
    epoch,
    revision,
    stepId,
    turn,
    sequence,
    occurredAt: typeof envelope.occurredAt === 'string' ? envelope.occurredAt : undefined
  };
  if (base.type === 'removed') return base;
  const activity = activityFromMutationPayload(payload.activity, base);
  return activity ? { ...base, activity } : undefined;
}

function activityFromMutationPayload(
  value: unknown,
  mutation: PendingActivityMutation
): CollaborationRunActivityView | undefined {
  const activity = asRecord(value);
  const kind = stringValue(activity.kind);
  const status = stringValue(activity.status);
  if (
    stringValue(activity.activityId) !== mutation.activityId ||
    stringValue(activity.parentActivityId) !== mutation.parentActivityId ||
    positiveInteger(activity.revision) !== mutation.revision ||
    (mutation.scope !== 'run' && positiveInteger(activity.sequence) !== mutation.sequence) ||
    (mutation.scope === 'run' && (activity.scope !== 'run' || activity.sequence !== undefined)) ||
    !isConversationActivityKind(kind) ||
    !isConversationActivityStatus(status)
  )
    return undefined;
  const parsed: CollaborationRunActivityView = {
    activityId: mutation.activityId,
    parentActivityId: mutation.parentActivityId,
    revision: mutation.revision,
    sequence: mutation.sequence,
    kind,
    status
  };
  if (mutation.scope === 'run') {
    parsed.scope = 'run';
    delete parsed.sequence;
  }
  if (activity.lifecycle !== undefined) {
    const lifecycle = parsePluginLifecycle(activity.lifecycle, status);
    if (!lifecycle || kind !== 'plugin') return undefined;
    parsed.lifecycle = lifecycle;
    if (activity.usageId !== undefined && activity.usageId !== lifecycle.usageId) return undefined;
    parsed.usageId = lifecycle.usageId;
  }
  if (activity.process !== undefined) {
    const process = parseHarnessProcess(activity.process, status);
    if (
      !process ||
      mutation.scope !== 'run' ||
      kind !== 'plugin' ||
      parsed.lifecycle ||
      activity.usageId !== undefined ||
      activity.subject !== undefined ||
      activity.operation !== undefined ||
      activity.title !== undefined ||
      activity.surfaces !== undefined ||
      activity.workflowExecutionId !== undefined ||
      activity.workflowExecutionStatus !== undefined ||
      activity.output !== undefined ||
      activity.usage !== undefined
    )
      return undefined;
    parsed.process = process;
  }
  if (mutation.scope === 'run' && !parsed.lifecycle && !parsed.process && kind !== 'tool')
    return undefined;
  for (const field of [
    'usageId',
    'subject',
    'operation',
    'title',
    'workflowExecutionId',
    'workflowExecutionStatus',
    'startedAt',
    'completedAt'
  ] as const) {
    const fieldValue = stringValue(activity[field]);
    if (fieldValue) parsed[field] = fieldValue;
  }
  if (Object.prototype.hasOwnProperty.call(activity, 'surfaces')) {
    if (!Array.isArray(activity.surfaces)) return undefined;
    const surfaces: NonNullable<CollaborationRunActivityView['surfaces']> = [];
    for (const surface of activity.surfaces) {
      if (!isConversationActivitySurface(surface)) return undefined;
      if (!surfaces.includes(surface)) surfaces.push(surface);
    }
    parsed.surfaces = surfaces;
  }
  if (activity.details !== undefined) {
    const details = parseActivityDetails(activity.details);
    if (!details || parsed.process || parsed.lifecycle) return undefined;
    parsed.details = details;
  }
  if (Object.prototype.hasOwnProperty.call(activity, 'output'))
    parsed.output = activity.output as CollaborationRunActivityView['output'];
  const usage = asRecord(activity.usage);
  const promptTokens = nonNegativeInteger(usage.promptTokens);
  const completionTokens = nonNegativeInteger(usage.completionTokens);
  const costMicros = nonNegativeInteger(usage.costMicros);
  if (promptTokens !== undefined && completionTokens !== undefined && costMicros !== undefined)
    parsed.usage = { promptTokens, completionTokens, costMicros };
  return parsed;
}

function parseHarnessProcess(
  value: unknown,
  activityStatus: CollaborationRunActivityView['status']
): NonNullable<CollaborationRunActivityView['process']> | undefined {
  const process = asRecord(value);
  const attribution = asRecord(process.attribution);
  const copyKey = asRecord(process.copyKey);
  if (
    !hasOnlyKeys(process, [
      'attribution',
      'method',
      'status',
      'copyKey',
      'copy',
      'failure',
      'progress'
    ]) ||
    !hasOnlyKeys(attribution, ['name', 'vendor', 'version', 'homepage']) ||
    !hasOnlyKeys(copyKey, ['contractId', 'contractVersion', 'method', 'status'])
  )
    return undefined;
  const name = exactStringValue(attribution.name);
  const vendor = exactStringValue(attribution.vendor);
  const version = exactStringValue(attribution.version);
  const homepage =
    attribution.homepage === undefined ? '' : optionalExactStringValue(attribution.homepage);
  const method = exactStringValue(process.method);
  const status = optionalExactStringValue(process.status);
  const contractId = exactStringValue(copyKey.contractId);
  const contractVersion = exactStringValue(copyKey.contractVersion);
  const keyedMethod = exactStringValue(copyKey.method);
  const keyedStatus = optionalExactStringValue(copyKey.status);
  if (
    !name ||
    !vendor ||
    !version ||
    homepage === undefined ||
    !method ||
    status === undefined ||
    !contractId ||
    !contractVersion ||
    keyedMethod !== method ||
    keyedStatus !== status
  )
    return undefined;

  const result: NonNullable<CollaborationRunActivityView['process']> = {
    attribution: { name, vendor, version },
    method,
    status,
    copyKey: { contractId, contractVersion, method, status }
  };
  if (homepage) result.attribution.homepage = homepage;

  if (process.progress !== undefined) {
    const progress = asRecord(process.progress);
    const completed = nonNegativeInteger(progress.completed);
    const total = nonNegativeInteger(progress.total);
    if (
      !hasOnlyKeys(progress, ['completed', 'total']) ||
      completed === undefined ||
      total === undefined ||
      !Number.isSafeInteger(completed) ||
      !Number.isSafeInteger(total) ||
      (total > 0 && completed > total)
    )
      return undefined;
    result.progress = { completed, total };
  }

  if (process.copy !== undefined) {
    const copy = asRecord(process.copy);
    if (!Object.keys(copy).length) return undefined;
    const admitted: Record<string, string> = {};
    for (const [locale, text] of Object.entries(copy)) {
      if (!exactStringValue(locale) || typeof text !== 'string' || !text.trim()) return undefined;
      admitted[locale] = text;
    }
    result.copy = admitted;
  }

  if (process.failure !== undefined) {
    const failure = asRecord(process.failure);
    if (!hasOnlyKeys(failure, ['code', 'retryable', 'detail'])) return undefined;
    const code = exactStringValue(failure.code);
    const detail = failure.detail === undefined ? '' : optionalExactStringValue(failure.detail);
    if (!code || typeof failure.retryable !== 'boolean' || detail === undefined) return undefined;
    result.failure = { code, retryable: failure.retryable };
    if (detail) result.failure.detail = detail;
  }

  if (
    (status === 'completed' && (activityStatus !== 'succeeded' || result.failure)) ||
    (status === 'failed' && (activityStatus !== 'failed' || !result.failure)) ||
    (status !== 'completed' &&
      status !== 'failed' &&
      (activityStatus !== 'running' || result.failure))
  )
    return undefined;
  return result;
}

function canonicalActivityID(activity: CollaborationRunActivityView): string | undefined {
  return stringValue(activity.activityId);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const canonical = value.trim();
  return canonical || undefined;
}

function exactStringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' && value.trim() === value ? value : undefined;
}

function optionalExactStringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() === value ? value : undefined;
}

function isConversationActivityKind(
  value: string | undefined
): value is CollaborationRunActivityView['kind'] {
  return ['analysis', 'skill', 'tool', 'plugin', 'workflow', 'artifact'].includes(value ?? '');
}

function isConversationActivityStatus(
  value: string | undefined
): value is CollaborationRunActivityView['status'] {
  return ['pending', 'running', 'succeeded', 'failed', 'cancelled'].includes(value ?? '');
}

function isConversationActivitySurface(
  value: unknown
): value is NonNullable<CollaborationRunActivityView['surfaces']>[number] {
  return typeof value === 'string' && ['card', 'form', 'table', 'link', 'artifact'].includes(value);
}

function directOutputText(pending: PendingOutputDelta[]): string {
  const direct = pending
    .filter((delta) => delta.stepId === directOutputStepID && delta.kind === 'answer')
    .sort((left, right) => left.sequence - right.sequence);
  const lastReset = direct.findLastIndex((delta) => delta.resetsOutput);
  return direct
    .slice(lastReset < 0 ? 0 : lastReset)
    .map((delta) => delta.text)
    .join('');
}

function mergeDirectOutput(
  previousResult: CollaborationRunView['result'] | undefined,
  pending: PendingOutputDelta[]
): string {
  const previous = directOutputResultText(previousResult);
  const next = directOutputText(pending);
  if (pending.some((delta) => delta.stepId === directOutputStepID && delta.resetsOutput))
    return next;
  if (!next || previous.startsWith(next)) return previous;
  if (!previous || next.startsWith(previous)) return next;
  // Query primes and recovery snapshots clear the pending buffer while a direct
  // answer is still streaming. Subsequent pending buffers are therefore suffixes
  // that grow from the first post-snapshot delta, while `previous` already ends
  // with the beginning of that suffix. Append only the non-overlapping tail.
  const maxOverlap = Math.min(previous.length, next.length);
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    if (previous.endsWith(next.slice(0, overlap))) return previous + next.slice(overlap);
  }
  return previous + next;
}

function directOutputResultText(result: CollaborationRunView['result'] | undefined): string {
  if (typeof result === 'string') return result;
  const answer = asRecord(result).answer;
  return typeof answer === 'string' ? answer : '';
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function hasOnlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function messageId(prefix: string): string {
  return `${prefix}_${createClientCorrelationToken()}`;
}

function parseActivityDetails(value: unknown): CollaborationRunActivityView['details'] {
  if (!Array.isArray(value) || value.length > 6) return undefined;
  const result: NonNullable<CollaborationRunActivityView['details']> = [];
  const text = (value: unknown, limit: number): value is string =>
    typeof value === 'string' && value.trim().length > 0 && [...value].length <= limit;
  for (const candidate of value) {
    const section = asRecord(candidate);
    if (!text(section.label, 80) || !Array.isArray(section.items) || section.items.length > 5)
      return undefined;
    const items: NonNullable<CollaborationRunActivityView['details']>[number]['items'] = [];
    for (const row of section.items) {
      if (!Array.isArray(row) || row.length > 6) return undefined;
      const fields: (typeof items)[number] = [];
      for (const raw of row) {
        const field = asRecord(raw);
        if (!text(field.label, 80) || !text(field.text, 513)) return undefined;
        if (field.url !== undefined) {
          if (!text(field.url, 2048)) return undefined;
          try {
            const url = new URL(field.url);
            if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
              return undefined;
          } catch {
            return undefined;
          }
        }
        fields.push({
          label: field.label,
          text: field.text,
          ...(field.url ? { url: field.url as string } : {})
        });
      }
      items.push(fields);
    }
    result.push({ label: section.label, items });
  }
  return result;
}
export type {
  CollaborationRunPlanningProgress,
  CollaborationRunLifecycleEvent,
  CollaborationContextCompactionResult,
  CollaborationInputMode,
  CollaborationInputSource,
  AppendCollaborationInputRequest,
  CollaborationInputReceipt,
  CollaborationRuntimeStatus,
  CollaborationRunHandlers,
  CollaborationMessageResult,
  SendCollaborationMessageRequest
} from '@keeco/shared/api/types/collaborationRuntime';
