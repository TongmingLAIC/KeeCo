import { matchesPlaybackCommand, mobileDeviceValues } from '@keeco/contracts/mobile-device';
import type { DeviceActionRule } from '../define.js';

export const playback: DeviceActionRule = {
  releaseAsHandoff: true,
  audit: ({ command }) => ({ command }),
  verify({ data }, scope) {
    if (!data || !scope) return;
    const reading = mobileDeviceValues['media.control'].parse(data);
    if (!matchesPlaybackCommand(scope.command, reading)) throw new Error('device_invalid_result');
    return { playback: reading };
  }
};
