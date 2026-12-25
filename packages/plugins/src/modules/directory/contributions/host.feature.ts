import type { HostFeature } from '../../../composition/slots/host.feature.js';

export default {
  order: 5,
  value: {
    feature: 'personalContacts',
    method: 'GET',
    url: '/api/v1/personal-contacts'
  } satisfies HostFeature
};
