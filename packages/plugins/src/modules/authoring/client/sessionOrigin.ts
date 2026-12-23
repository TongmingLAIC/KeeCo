export function authoringLaunchPrompt(purpose: unknown) {
  return purpose === 'conversion'
    ? '我想把已有的经验或工作方法转化为可复用的能力，请帮我梳理并选择合适的创建方式。'
    : undefined;
}
