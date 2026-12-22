import {
  createMobileNativeBridge,
  mobileFeishuResponse,
  readNativeBridgeCarrier,
  type MobileFeishuRequest,
  type MobileFeishuResponse
} from '@keeco/contracts/mobile-native-bridge';
import { getSessionGeneration, isSessionAttemptPending } from './session';

export async function requestMobileFeishu(
  request: MobileFeishuRequest,
  signal: AbortSignal
): Promise<MobileFeishuResponse> {
  const carrier = readNativeBridgeCarrier(globalThis);
  if (!carrier || isSessionAttemptPending()) return { phase: 'error', reason: 'unavailable' };
  const generation = getSessionGeneration();
  const bridge = createMobileNativeBridge({ carrier });
  const { description } = await bridge.describe({ signal });
  if (
    !description.capabilities.verified_mobile_runtime ||
    description.protocol.minor < 34 ||
    !description.capabilities.os_secure_storage
  )
    return { phase: 'error', reason: 'unavailable' };
  const active = () =>
    !isSessionAttemptPending() && getSessionGeneration() === generation && !signal.aborted;
  if (!active()) return { phase: 'error', reason: 'changed' };
  const result = await bridge.request('feishu.personal', request, { signal, timeoutMs: 125_000 });
  return active() ? mobileFeishuResponse.parse(result) : { phase: 'error', reason: 'changed' };
}
