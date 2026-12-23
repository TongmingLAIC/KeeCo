import { AccountConnectionCode } from '../AccountConnectionCode';
import { PeerConnectDialog } from '../PeerConnectDialog';
import { ConnectionManagement, useConnectionManagement } from '../catalogDetail';
import { AccountConnectionDialog, SystemScanDialog } from '../SystemScanDialog';
import { InvitationInputActions } from '../InvitationInputActions';
import { peerCommand, preparePeerConnection } from '../peerConnectionFlow';
import { usePeerRecovery } from '../usePeerRecovery';
import { ConnectServiceForm } from '../ConnectServiceForm';
import { ConnectionReview } from '../ConnectionReview';
import { ConnectionQRCode } from '../ConnectionQRCode';
import { EnterpriseInviteDialog } from '../EnterpriseInviteDialog';
import { ConnectionVerification } from '../ConnectionVerification';
import { ConnectionConfirmation } from '../ConnectionConfirmation';
import { SessionConnectionRequiredCard } from '../SessionConnectionRequiredCard';

const value = {
  AccountConnectionCode,
  PeerConnectDialog,
  ConnectionManagement,
  useConnectionManagement,
  AccountConnectionDialog,
  SystemScanDialog,
  InvitationInputActions,
  peerCommand,
  preparePeerConnection,
  usePeerRecovery,
  ConnectServiceForm,
  ConnectionReview,
  ConnectionQRCode,
  EnterpriseInviteDialog,
  ConnectionVerification,
  ConnectionConfirmation,
  SessionConnectionRequiredCard
};

import type { ConnectionViews } from '@keeco/shared/pluginUI/workspaceConnections';
export default { value: value satisfies ConnectionViews };
