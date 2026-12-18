import type { SessionPreviewFrame } from '@keeco/contracts';
import type { SessionPreviewPort } from './harness/runs.js';

type PreviewInput = Parameters<SessionPreviewPort['publish']>[0];

export interface SessionPreviewOptions {
  readonly hub: { publish(frame: SessionPreviewFrame): void };
  readonly readSessionId: (runId: string) => Promise<string | null>;
  readonly cacheCapacity?: number;
}

const MAX_PENDING_FRAMES = 8192;

export function createSessionPreviewPort(options: SessionPreviewOptions): SessionPreviewPort {
  const capacity = options.cacheCapacity ?? 8192;
  // A run's session binding is immutable. Reader authorization stays with the session stream.
  const bindings = new Map<string, string | null>();
  const pending = new Map<string, PreviewInput[]>();
  let pendingCount = 0;

  function send(sessionId: string, frame: PreviewInput) {
    try {
      options.hub.publish({
        sessionId,
        runId: frame.runId,
        itemId: frame.itemId,
        ...(frame.anchorItemId ? { anchorItemId: frame.anchorItemId } : {}),
        attemptId: frame.attemptId,
        streamEpoch: frame.streamEpoch,
        chunkIndex: frame.chunkIndex,
        ...(frame.contentKind !== undefined ? { contentKind: frame.contentKind } : {}),
        ...(frame.toolName ? { toolName: frame.toolName.slice(0, 200) } : {}),
        ...(frame.modelRetry !== undefined ? { modelRetry: frame.modelRetry } : {}),
        ...(frame.modelThinking !== undefined ? { modelThinking: frame.modelThinking } : {}),
        delta: frame.delta
      });
    } catch {
      // An individual preview is droppable, even when other frames are waiting behind it.
    }
  }

  async function resolveBinding(runId: string, frames: PreviewInput[]) {
    try {
      const sessionId = await options.readSessionId(runId);
      // Keep reentrant publications behind already queued frames until the drain finishes.
      if (sessionId !== null) for (const frame of frames) send(sessionId, frame);
      if (capacity > 0) {
        if (bindings.size >= capacity) bindings.clear();
        bindings.set(runId, sessionId);
      }
    } catch {
      // Lookup failures must not become negative bindings. The next frame can retry.
    } finally {
      pendingCount -= frames.length;
      pending.delete(runId);
    }
  }

  return {
    publish(frame) {
      const sessionId = bindings.get(frame.runId);
      if (sessionId !== undefined) {
        if (sessionId !== null) send(sessionId, frame);
        return;
      }
      if (pendingCount >= MAX_PENDING_FRAMES) return;
      pendingCount++;
      const queue = pending.get(frame.runId);
      if (queue) {
        queue.push(frame);
        return;
      }
      const frames = [frame];
      pending.set(frame.runId, frames);
      void resolveBinding(frame.runId, frames);
    }
  };
}
