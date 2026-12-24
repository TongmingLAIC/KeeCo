import { createPeerAdvertisement } from '@keeco/connections';
import type { PersonalConnection } from '../../../composition/slots/personal.connection.js';
import { createStarmapPlugin, starmapPackage, starmapProjection } from '../entry.js';
import { linkFactory } from '../host.js';

export default {
  order: 40,
  value: {
    id: 'starmap',
    async links({ authorization, peer }) {
      const enterprise = linkFactory('authorization')?.(authorization);
      const device =
        peer &&
        linkFactory('peer')?.(await peer.trust(), peer.publisher ?? createPeerAdvertisement());
      return {
        name: starmapPackage,
        plugin: createStarmapPlugin({
          ...(enterprise ? { enterprise } : {}),
          ...(device ? { device } : {})
        }),
        projection: starmapProjection
      };
    }
  } satisfies PersonalConnection
};
