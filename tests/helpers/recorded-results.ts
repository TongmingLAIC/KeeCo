import type { RecordedResultAuthority } from '@keeco/execution-plane';
import { withRecordedResultOwners } from '@keeco/plugins/composition/recorded-results';

export const recordedResultKind = (kind: string) =>
  withRecordedResultOwners({ [kind]: {} })[0]!.owner;

/** An owner that the test expects never to be asked. */
export const refusing = (kind: string): Required<RecordedResultAuthority> => {
  const refuse = async () => {
    throw new Error(`unexpected_${kind}_source`);
  };
  return { owner: recordedResultKind(kind), history: refuse, maintenance: refuse };
};
