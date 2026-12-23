import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceFactories } from '@keeco/shared/pluginUI/workspaceServices';
import {
  peerDeviceStatus,
  peerSessionStatus,
  peerSessionReadOnly
} from '../peerSessionPresentation';
import { usePeerSessionDirectory } from '../usePeerSessionDirectory';
import { remoteSessionLink } from '../sessionTransport';
import { useRemoteComposerOptions } from '../useRemoteComposerOptions';
const services = {
  'peer.directory': () => ({
    peerDeviceStatus,
    peerSessionStatus,
    peerSessionReadOnly,
    usePeerSessionDirectory,
    useRemoteComposerOptions,
    remoteSessionLink
  })
};
declare module '@keeco/shared/pluginUI/workspaceServices' {
  interface WorkspaceServices {
    'peer.directory': ReturnType<(typeof services)['peer.directory']>;
  }
}
export default { value: services } satisfies Contribution<WorkspaceFactories>;
