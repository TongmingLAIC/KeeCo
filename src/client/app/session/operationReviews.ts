import { createContext, useContext } from 'react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { OperationReviews } from './sessionApi';

export const SessionReviews = createContext<OperationReviews | undefined>(undefined);

/** A missing pending row is not proof of success. Use only the owner's recorded decision. */
export function useOperationReview(runId: unknown, callId?: unknown) {
  const reviews = useContext(SessionReviews);
  if (!reviews?.reviewed?.length || typeof runId !== 'string') return;
  if (callId === undefined && reviews.operations.some((item) => item.runId === runId)) return;
  const matches = reviews.reviewed.filter(
    (item) => item.runId === runId && (callId === undefined || item.callId === callId)
  );
  if (!matches.length) return;
  if (matches.length > 1) return interfaceCopy('已记录核对结果，请查看各项操作。');
  switch (matches[0]!.state) {
    case 'applied':
      return interfaceCopy('已核对，原操作已生效');
    case 'not-applied':
      return interfaceCopy('已核对，原操作未生效');
    case 'released':
      return interfaceCopy('已允许另发，原结果仍不确定');
  }
}
