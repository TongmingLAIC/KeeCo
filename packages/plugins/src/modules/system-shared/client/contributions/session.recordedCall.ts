import type { RecordedCallProvider } from '@keeco/shared/pluginUI/recordedCall';
import { recordedReview, deviceApproval, deviceOutcome } from '../deviceApproval';

const present: RecordedCallProvider = (tool) => {
  const review = recordedReview(tool);
  if (!review) return;
  const { expanded, summary } = review;
  return {
    ...(expanded && { expanded }),
    ...(summary && {
      summary: ({ result, ...call }) =>
        summary({
          ...call,
          device: deviceApproval(tool, call.input)?.device,
          outcome: () => deviceOutcome(tool, result)
        })
    })
  };
};

export default { value: present };
