import type { ConnectionInteractionView } from '@keeco/contracts';

// Keep the server deadline intact and the calibrated clock local to this response.
const clock = Symbol('connectionClock');
type TimedRequest = ConnectionInteractionView & { [clock]?: () => number };

export function withConnectionClock(
  request: ConnectionInteractionView,
  now: () => number
): TimedRequest {
  return { ...request, [clock]: now };
}

export function connectionRemainingMs(request: TimedRequest) {
  const remaining = Date.parse(request.expiresAt) - (request[clock] ?? Date.now)();
  return request.status !== 'expired' && remaining > 0 ? remaining : 0;
}
