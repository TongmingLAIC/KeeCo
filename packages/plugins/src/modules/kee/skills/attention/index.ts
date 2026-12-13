export function keeAttentionPrompt(instruction: string, items: boolean) {
  return (
    '只使用本次提供的来源，引用来源链接。\n\n' +
    instruction.trim() +
    (items
      ? '\n\n先用 items.read 核对这些事项现在的状态。现在还不需要所有者看的，用 items.reschedule 定一个再看的时间，不在回复里提它。需要所有者看的，逐件用 items.remind 写一句为什么现在要看，再在回复里汇总。'
      : '')
  );
}
