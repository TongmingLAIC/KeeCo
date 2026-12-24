import type { Review } from '@keeco/plugins/libraries/devices/reviews';
import { createDeviceReviews } from './sessionCalls';
import { devicePresentations } from '@keeco/shared/pluginUI/devicePresentations';

const lookup = devicePresentations<Review>(
  import.meta.glob('../../system/{android,ios}/*/client/review.tsx', {
    eager: true,
    import: 'default'
  })
);
const historical = import.meta.glob<Readonly<Record<string, Review>>>(
  '../../system/{android,ios}/*/client/legacy.tsx',
  { eager: true, import: 'default' }
);
const retired = new Map(Object.values(historical).flatMap((views) => Object.entries(views)));

export const {
  recordedReview,
  deviceApproval,
  deviceOutcome,
  approval: systemApproval
} = createDeviceReviews(lookup, retired);
