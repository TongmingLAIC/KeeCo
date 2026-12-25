import type { HostFeature } from '../../../composition/slots/host.feature.js';

export default {
  order: 10,
  value: {
    feature: 'whiteboards',
    method: 'GET',
    url: '/api/v1/whiteboards/capabilities'
  } satisfies HostFeature
};
