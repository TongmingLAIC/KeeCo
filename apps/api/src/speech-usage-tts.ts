import { MonthlyBudgetError, type RecoveryReceipt, type UsageMeter } from '@keeco/usage';

type SpeechUsageEvent = Omit<RecoveryReceipt, 'status' | 'errorCode' | 'usage' | 'measurements'>;

/** Characters are counted as Unicode code points: one per character, mark or emoji. */
export const countCharacters = (text: string): number => [...text].length;
const measurements = (characters: number) => [
  { unit: 'character' as const, quantity: String(characters) }
];

/**
 * Tokens reserved per character for a token-billed speech model, estimated
 * from the upstream's documented example (11 input + 30 output tokens for a
 * 10-character text). Settlement uses the upstream's real counts; the hold is
 * released, so over-estimating only affects a request right at its quota edge.
 */
export const TOKENS_PER_CHARACTER = 4;

/** The price unit the model was configured with for this protocol. */
const priceUnit = (pricing: Record<string, unknown> | null, protocol: string): unknown =>
  (pricing?.inferencePricing as Record<string, { unit?: unknown } | undefined> | undefined)?.[
    protocol
  ]?.unit;

export interface SpeechTtsUsageEvent extends SpeechUsageEvent {
  /** The person whose narration this is; billed to them, not to a service identity. */
  subjectUserId: string | null;
  modelCatalogId: string;
}

/** What the upstream stated about one synthesis, in its own units. */
export interface SpeechTtsSettlement {
  status: 'succeeded' | 'failed' | 'cancelled';
  billedChars?: number;
  billedTokens?: { input: number; output: number };
}

/**
 * One synthesis request owns one receipt. The estimated characters admit the
 * request; only the upstream's own count, when it reports one, proves the bill.
 * Without that count the estimate stands.
 *
 * What is recorded follows what the upstream stated, never what the model is
 * priced by: two models of one protocol answer with the same fields and are
 * billed in different units, so the upstream's answer cannot say which. Both
 * counts are recorded when both are stated, and the billing engine picks the
 * branch the model's configured price unit names.
 */
export class SpeechTtsUsage {
  private reserved = false;
  private estimated = 0;
  private settled?: Promise<void>;

  constructor(
    private readonly options: {
      meter?: UsageMeter | null;
      event: SpeechTtsUsageEvent;
      pricing: Record<string, unknown> | null;
      providerTenantId: string;
      upstreamModel: string;
      providerDirect: boolean;
    }
  ) {}

  /** Reserves what the request may cost. Runs before the request is sent. */
  async prepare(text: string) {
    const { meter, event, providerDirect, pricing, providerTenantId, upstreamModel } = this.options;
    this.estimated = countCharacters(text);
    if (!meter || providerDirect) return;
    // The hold follows the configured price unit, since what the upstream will
    // report is unknown until it answers.
    const tokens = priceUnit(pricing, event.protocol) === 'token';
    await SpeechTtsUsage.admit(async () => {
      this.reserved = await meter.reserve({
        tenantId: event.tenantId,
        subjectUserId: event.subjectUserId,
        requestId: event.requestId,
        modelCatalogId: event.modelCatalogId,
        pricing,
        protocol: event.protocol,
        estimatedTokens: tokens ? this.estimated * TOKENS_PER_CHARACTER : null,
        ...(tokens ? {} : { estimatedMeasurements: measurements(this.estimated) }),
        reconciliation: { event, providerTenantId, upstreamModel }
      });
      if (this.reserved) {
        if (!meter.reconciliation)
          throw new MonthlyBudgetError('billing_reconciliation_unavailable', 503);
        await meter.reconciliation.markDispatched(event.tenantId, event.requestId);
      }
    });
  }

  /**
   * Records the outcome once. A synthesis that did not complete is recorded
   * as such and never billed: its characters were not spoken.
   */
  settle(input: SpeechTtsSettlement) {
    return (this.settled ??= this.record(input));
  }

  private async record(input: SpeechTtsSettlement) {
    const { meter, event, providerDirect, pricing } = this.options;
    if (!meter) return;
    const succeeded = input.status === 'succeeded';
    const tokens = succeeded && validTokens(input.billedTokens) ? input.billedTokens : undefined;
    const characters = succeeded && isCount(input.billedChars) ? input.billedChars : undefined;
    // Without the upstream's character count the estimate stands, as before.
    const billed = succeeded ? (characters ?? this.estimated) : 0;
    // A token-priced model whose answer carried no token count has nothing to
    // settle by: its character count would be billed as zero tokens, which is
    // a free synthesis. A model priced by characters keeps the estimate, as
    // the Volcengine protocols always have.
    const unknownUsage =
      succeeded && tokens === undefined && priceUnit(pricing, event.protocol) === 'token';
    const receipt: RecoveryReceipt = {
      ...event,
      status: input.status,
      errorCode: unknownUsage ? 'usage_unavailable' : null,
      usage: {
        promptTokens: tokens?.input ?? 0,
        completionTokens: tokens?.output ?? 0,
        totalTokens: tokens ? tokens.input + tokens.output : 0
      },
      // A token count alone is billed by the token branch, so no unit is
      // attached to it; a character count is attached whenever one applies.
      ...(unknownUsage || (tokens && characters === undefined)
        ? {}
        : { measurements: measurements(billed) })
    };
    if (this.reserved) await meter.saveRecoveryReceipt(receipt);
    await (providerDirect
      ? meter.recordUnbilled(receipt)
      : meter.recordWithPricing(receipt, { pricing }));
  }

  /** A billing refusal is said in the person's terms, with the cause kept for the log. */
  private static async admit(work: () => Promise<void>) {
    try {
      await work();
    } catch (cause) {
      if (!(cause instanceof MonthlyBudgetError)) throw cause;
      const message =
        cause.code === 'monthly_quota_exceeded'
          ? '本月可用额度不足，无法生成配音。请联系管理员调整额度后重试。'
          : cause.code === 'billing_media_price_unavailable'
            ? '此语音模型尚未配置每字符价格，请在模型服务中完成计费配置。'
            : cause.code === 'billing_price_unavailable'
              ? '此语音模型尚未配置 Token 价格，请在模型服务中完成计费配置。'
              : '语音计费暂不可用，请稍后重试。';
      throw Object.assign(new Error('app_host_speech_billing_unavailable'), {
        cause,
        userGuidance: message
      });
    }
  }
}

const isCount = (value: number | undefined): value is number =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0;

const validTokens = (
  value: SpeechTtsSettlement['billedTokens']
): value is { input: number; output: number } =>
  value !== undefined && isCount(value.input) && isCount(value.output);
