import { MonthlyBudgetError, type RecoveryReceipt, type UsageMeter } from '@keeco/usage';

type SpeechUsageEvent = Omit<RecoveryReceipt, 'status' | 'errorCode' | 'usage' | 'measurements'>;

/** Characters are counted as Unicode code points: one per character, mark or emoji. */
export const countCharacters = (text: string): number => [...text].length;
const measurements = (characters: number) => [
  { unit: 'character' as const, quantity: String(characters) }
];

export interface SpeechTtsUsageEvent extends SpeechUsageEvent {
  /** The person whose narration this is; billed to them, not to a service identity. */
  subjectUserId: string | null;
  modelCatalogId: string;
}

/**
 * One synthesis request owns one receipt. The estimated characters admit the
 * request; only the upstream's own count, when it reports one, proves the bill.
 * Without that count the estimate stands.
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

  /** Reserves the estimated characters. Runs before the request is sent. */
  async prepare(text: string) {
    const { meter, event, providerDirect, pricing, providerTenantId, upstreamModel } = this.options;
    this.estimated = countCharacters(text);
    if (!meter || providerDirect) return;
    await SpeechTtsUsage.admit(async () => {
      this.reserved = await meter.reserve({
        tenantId: event.tenantId,
        subjectUserId: event.subjectUserId,
        requestId: event.requestId,
        modelCatalogId: event.modelCatalogId,
        pricing,
        protocol: event.protocol,
        estimatedTokens: null,
        estimatedMeasurements: measurements(this.estimated),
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
  settle(input: { status: 'succeeded' | 'failed' | 'cancelled'; billedChars?: number }) {
    return (this.settled ??= this.record(input));
  }

  private async record(input: {
    status: 'succeeded' | 'failed' | 'cancelled';
    billedChars?: number;
  }) {
    const { meter, event, providerDirect, pricing } = this.options;
    if (!meter) return;
    const billable =
      input.status === 'succeeded'
        ? isCount(input.billedChars)
          ? input.billedChars
          : this.estimated
        : 0;
    const receipt: RecoveryReceipt = {
      ...event,
      status: input.status,
      errorCode: null,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      measurements: measurements(billable)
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
