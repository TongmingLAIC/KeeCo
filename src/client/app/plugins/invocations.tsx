import { Fragment } from 'react';
import { contributionEntries } from '@keeco/shared/pluginUI/discovery';
import type {
  InvocationPresentation,
  RecordedInvocation,
  InvocationDetail
} from '@keeco/shared/pluginUI/invocations';

export type InvocationRows = Array<InvocationDetail & { owner: string }>;

const entries = contributionEntries<InvocationPresentation>(
  'session.invocations',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.invocations.ts',
    { eager: true, import: 'default' }
  )
);

export function invocationDetails(items: readonly RecordedInvocation[]) {
  const details = new Map<string, InvocationRows>();
  for (const { owner, value } of entries) {
    for (const detail of value.details?.(items) ?? []) {
      const existing = details.get(detail.callId) ?? [];
      if (existing.some((item) => item.owner === owner))
        throw new Error('Duplicate invocation detail: ' + owner);
      existing.push({ ...detail, owner });
      details.set(detail.callId, existing);
    }
  }
  return details;
}

export function InvocationObservers({ item }: { item: RecordedInvocation }) {
  return entries.map(({ owner, value: { Observer } }) =>
    Observer ? <Observer key={owner} item={item} /> : null
  );
}

export function InvocationDetails({
  details,
  running,
  grouped = false
}: {
  details: InvocationRows;
  running: boolean;
  grouped?: boolean;
}) {
  return details.map(({ owner, callId, render }) => (
    <Fragment key={JSON.stringify([owner, callId])}>{render(running, grouped)}</Fragment>
  ));
}
