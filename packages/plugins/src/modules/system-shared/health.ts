export function healthUnit(kind: unknown) {
  switch (kind) {
    case 'steps':
      return 'steps';
    case 'heartRate':
      return 'bpm';
    case 'weight':
      return 'kg';
    case 'sleep':
    case 'workout':
      return 'minutes';
    default:
      throw new Error('device_invalid_result');
  }
}
