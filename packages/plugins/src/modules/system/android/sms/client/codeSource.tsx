const sources = {
  'device.sms.read': 'sms',
  'device.mms.read': 'mms',
  'device.systemNotifications.read': 'notification'
} as const;

export function codeSource(tool: unknown) {
  return typeof tool === 'string' && Object.hasOwn(sources, tool)
    ? sources[tool as keyof typeof sources]
    : undefined;
}
