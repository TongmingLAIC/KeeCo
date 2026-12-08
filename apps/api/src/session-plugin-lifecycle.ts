import type { AgentRunOrchestrator, SessionAdvanceOptions } from '@keeco/execution-plane';
import type { PluginLifecycleWriter } from '@keeco/session';

type LifecycleSource = NonNullable<
  ConstructorParameters<typeof AgentRunOrchestrator>[0]['pluginLifecycle']
>;
type InterruptedRelease = NonNullable<SessionAdvanceOptions['pluginLifecycle']>;

/** A checkpoint that fails to be written is logged and never fails the run. */
export function pluginLifecycleSource(
  writer: PluginLifecycleWriter,
  log: { warn(context: object, message: string): void }
): LifecycleSource {
  return ({ runId, sessionId, sourceInputSeq, tenantId }) =>
    sessionId
      ? (update) => {
          const { title, ...checkpoint } = update;
          const { installationId, controlVersion } = checkpoint;
          void writer
            .write(
              { tenantId },
              sessionId,
              runId,
              { installationId, controlVersion, title, sourceInputSeq },
              checkpoint,
              new Date()
            )
            .catch((err: unknown) =>
              log.warn({ err, runId, sessionId }, 'session plugin lifecycle not recorded')
            );
        }
      : undefined;
}

export function interruptedPluginRelease(writer: PluginLifecycleWriter): InterruptedRelease {
  return {
    releaseInterrupted: ({ tenantId, sessionId, runId, installations }) =>
      writer.releaseInterrupted({ tenantId }, sessionId, { runId, installations, at: new Date() })
  };
}
