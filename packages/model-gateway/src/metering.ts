import { newEntityId } from '@keeco/ids';
import { ContextCapacityError, ModelCallBudgetError } from '@keeco/agent-protocol';
import { isProviderHttpError } from '@keeco/model-adapters';
import { type ModelClient, type ModelGenerateRequest } from '@keeco/agent-protocol';
import type { UsageRecorder, UsageStatus } from '@keeco/usage';

/**
 * Metering wrapper: every settled model call — success, provider
 * failure, truncation, refusal, cancellation — lands exactly one usage event
 * keyed by the caller-supplied requestId. A cancelled/truncated call keeps
 * the usage it already burned (P04 attaches it to the error), so partial
 * consumption is billed, never zeroed. The original result or error is
 * always propagated unchanged; metering never alters model semantics.
 */

export interface MeteredModelContext {
  readonly tenantId: string;
  readonly subjectUserId?: string | null;
  /** Stable identity of this model request (e.g. `<runId>:<callId>`). */
  readonly requestId: string;
  readonly modelCatalogId?: string | null;
  readonly modelId: string;
  readonly routeId?: string | null;
  readonly providerId?: string | null;
  readonly protocol: string;
}

export interface MeteredModelOptions {
  /** Metering write failures are reported here, never swallowed silently. */
  readonly onError?: ((message: string) => void) | undefined;
}

const ZERO_USAGE = { promptTokens: 0, completionTokens: 0, totalTokens: 0 } as const;

function statusOfError(error: unknown): { status: UsageStatus; errorCode: string } {
  if (error instanceof ContextCapacityError || error instanceof ModelCallBudgetError)
    return { status: 'refused', errorCode: error.code };
  if (isProviderHttpError(error)) {
    switch (error.code) {
      case 'provider_cancelled':
        return { status: 'cancelled', errorCode: error.code };
      case 'provider_truncated':
        return { status: 'truncated', errorCode: error.code };
      case 'provider_refused':
      case 'model_dlp_input_denied':
      case 'model_dlp_output_denied':
      case 'model_dlp_transport_unsupported':
        return { status: 'refused', errorCode: error.code };
      default:
        return { status: 'failed', errorCode: error.code };
    }
  }
  return { status: 'failed', errorCode: 'model_error' };
}

export function createMeteredModelClient(
  inner: ModelClient,
  meter: {
    record(
      input: Parameters<UsageRecorder['record']>[0],
      usageReported: boolean
    ): Promise<Awaited<ReturnType<UsageRecorder['record']>> | void>;
  },
  context: MeteredModelContext,
  options: MeteredModelOptions = {}
): ModelClient {
  const record = async (
    status: UsageStatus,
    errorCode: string | null,
    usage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined
  ): Promise<void> => {
    try {
      await meter.record(
        {
          id: newEntityId(),
          tenantId: context.tenantId,
          requestId: context.requestId,
          subjectUserId: context.subjectUserId ?? null,
          modelCatalogId: context.modelCatalogId ?? null,
          modelId: context.modelId,
          routeId: context.routeId ?? null,
          providerId: context.providerId ?? null,
          protocol: context.protocol,
          status,
          errorCode,
          usage: usage ?? ZERO_USAGE
        },
        usage !== undefined
      );
    } catch {
      options.onError?.('用量计量写入失败，该事件未被记录。');
    }
  };
  return {
    id: `metered:${inner.id}`,
    async generate(request: ModelGenerateRequest) {
      try {
        const response = await inner.generate(request);
        await record(
          response.termination === 'max-tokens' ? 'truncated' : 'succeeded',
          !response.usage
            ? 'usage_unavailable'
            : response.termination === 'max-tokens'
              ? 'provider_truncated'
              : null,
          response.usage
        );
        return response;
      } catch (error) {
        const { status, errorCode } = statusOfError(error);
        const usage = isProviderHttpError(error) ? error.usage : undefined;
        const contentRefusal =
          isProviderHttpError(error) &&
          [
            'model_dlp_input_denied',
            'model_dlp_output_denied',
            'model_dlp_transport_unsupported'
          ].includes(error.code);
        await record(status, usage || contentRefusal ? errorCode : 'usage_unavailable', usage);
        throw error;
      }
    }
  };
}
