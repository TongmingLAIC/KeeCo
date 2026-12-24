import {
  remoteComposerKey,
  useRemoteComposerOptions
} from '@keeco/plugins/connections/client/useRemoteComposerOptions';
import { usePeerComposer } from '@keeco/plugins/connections/client/usePeerComposer';
import {
  MobileReadOnlyFooter,
  MobileRemoteFailure,
  MobileRemoteOrigin
} from '@keeco/plugins/connections/client/MobileRemoteSession';
import {
  RemoteSessionList,
  RemoteSessionNavigation
} from '@keeco/plugins/connections/client/RemoteSessionNavigation';
import {
  peerDeviceStatus,
  peerSessionStatus,
  peerSessionReadOnly
} from '@keeco/plugins/connections/client/peerSessionPresentation';
import { usePeerSessionDirectory } from '@keeco/plugins/connections/client/usePeerSessionDirectory';

const value = {
  remoteComposerKey,
  useRemoteComposerOptions,
  usePeerComposer,
  MobileReadOnlyFooter,
  MobileRemoteFailure,
  MobileRemoteOrigin,
  RemoteSessionList,
  RemoteSessionNavigation,
  peerDeviceStatus,
  peerSessionStatus,
  peerSessionReadOnly,
  usePeerSessionDirectory
};
export default { value };
