import {
  readAgentCardLink,
  readConnectionCode,
  readGatewayKeyTransferCode,
  type ConnectionCode,
  type GatewayKeyTransfer
} from '@keeco/contracts';

/** System dispatch only. Each destination retains its own preview and authorization. */
export type ScanAction =
  | { kind: 'connection'; connection: ConnectionCode }
  | { kind: 'gateway-key'; transfer: GatewayKeyTransfer }
  | { kind: 'agent-card'; origin: string; agentId: string };

export function resolveScanContent(value: string): ScanAction {
  try {
    const transfer = readGatewayKeyTransferCode(value.trim());
    if (transfer) return { kind: 'gateway-key', transfer };
    const card = readAgentCardLink(value.trim());
    if (card) return { kind: 'agent-card', ...card };
    return { kind: 'connection', connection: readConnectionCode(value) };
  } catch {
    throw new Error('暂不支持此二维码');
  }
}
