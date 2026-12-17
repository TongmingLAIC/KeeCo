import { validateTrustedSettlement } from '../src/trusted-abi.js';
import { TrustedEntryFailure } from './trusted-engine-core.js';
import { isMobileResultJson } from '@keeco/contracts/mobile-transfer';

/** Re-read an authorized page with its owner's smaller limit so all returned
 * pagination metadata describes the contents actually delivered. */
export async function boundedNativeSnapshot<Result>(
  load: (limit: number, extendToQuestion: boolean) => Promise<Result>,
  requestedLimit: number,
  extendToQuestion = false
): Promise<Result> {
  let limit = Math.min(Math.max(requestedLimit, 1), 1000);
  if (extendToQuestion) {
    // Reducing the limit cannot split the last round. Keep it intact for
    // authorized chunk transfer, or ask the owner for a strict page.
    const round = await load(limit, true);
    if (isMobileResultJson(round)) return round;
    limit = Math.max(1, Math.floor(limit / 2));
  }
  for (;;) {
    const result = await load(limit, false);
    if (
      validateTrustedSettlement({ kind: 'completion', callId: 'x'.repeat(128), ok: true, result })
        .ok
    )
      return result;
    if (limit > 1) {
      limit = Math.max(1, Math.floor(limit / 2));
      continue;
    }
    if (isMobileResultJson(result)) return result;
    throw new TrustedEntryFailure(
      'trusted_entry_failed',
      'session_snapshot_exceeds_native_transport_budget'
    );
  }
}

/** Size the transport page, not its durable contents. Never skip an event or
 * advance either cursor past data the client actually receives. */
export async function boundedNativeEventPage<Event extends { seq: string }, Frame>(input: {
  events: readonly Event[];
  previews: readonly { seq: number; frame: Frame }[];
  cursor: string;
  afterPreview: number;
  previewPending: boolean;
  previewsTruncated: boolean;
  resyncRequired: boolean;
  policyRevision: number;
  cursorAt(seq: number): Promise<string>;
}) {
  let eventCount = input.events.length;
  let previewCount = input.previews.length;
  for (;;) {
    const events = input.events.slice(0, eventCount);
    const previews = input.previews.slice(0, previewCount);
    const result = {
      events,
      cursor:
        eventCount < input.events.length
          ? await input.cursorAt(Number(events[eventCount - 1]!.seq))
          : input.cursor,
      resyncRequired: input.resyncRequired,
      policyRevision: input.policyRevision,
      previews,
      nextPreviewSeq: previews.at(-1)?.seq ?? input.afterPreview,
      previewPending: input.previewPending || previewCount < input.previews.length,
      eventsPending: eventCount < input.events.length,
      previewsTruncated: input.previewsTruncated
    };
    // Reserve the maximum native correlation length; it is never a data ID.
    if (
      validateTrustedSettlement({ kind: 'completion', callId: 'x'.repeat(128), ok: true, result })
        .ok
    )
      return result;
    if (previewCount > 0) {
      previewCount = Math.floor(previewCount / 2);
      continue;
    }
    if (eventCount > 1) {
      eventCount = Math.max(1, Math.floor(eventCount / 2));
      continue;
    }
    // Complete legal large events use the shared result-transfer owner. The
    // event/cursor remain indivisible; nothing is acknowledged by a preview.
    if (isMobileResultJson(result)) return result;
    // A single event beyond the independent logical budget is not acknowledged.
    throw new TrustedEntryFailure(
      'trusted_entry_failed',
      'session_event_exceeds_native_transport_budget'
    );
  }
}
