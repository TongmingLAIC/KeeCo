import type { SessionTaskMode } from '@keeco/contracts';

/** Mode narrows execution; it never grants a capability or bypasses approval. */
export function taskModeAllowsTool(
  mode: SessionTaskMode | undefined,
  facts:
    | {
        sideEffect: 'none' | 'idempotent' | 'external-unknown';
        executionPin?: { capability: string; operation?: string } | undefined;
        sessionRole?: import('@keeco/contracts').SessionToolRole | undefined;
      }
    | null
    | undefined
) {
  if (mode === undefined || mode === 'execute') return true;
  if (!facts) return false;
  if (facts.sideEffect === 'none') return true;
  const pin = facts.executionPin;
  if (!pin || pin.operation !== undefined) return false;
  // These native bookkeeping capabilities affect this conversation only.
  if (facts.sessionRole === 'humanInput' && facts.sideEffect === 'idempotent') return true;
  // browser.open is the web-read primitive: it provisions an isolated
  // headless instance (no user profile, URL checked at the exit policy) whose
  // only external footprint is the page visit itself. Ask and plan sessions
  // must be able to open pages to answer web questions; the approval layer
  // still gates every call, and the page-interaction family (act, upload,
  // files, close) stays gated below.
  // The next five are pure conversation/UI bookkeeping on this session only:
  // the question card, the intent suggestion, the compatibility title write,
  // marking one owned notification read and saving a whiteboard note. They
  // carry no resource write surface outside the conversation, so the blanket
  // idempotent gate would only block asking questions in ask/plan sessions.
  return [
    'agent.finish',
    'browser.open',
    'session.prompt',
    'intent.suggest',
    'session.title',
    'notifications.markRead',
    'whiteboard.note',
    ...(mode === 'plan' ? ['agent.plan'] : [])
  ].includes(pin.capability);
}

export function inheritedTaskMode(
  parent: SessionTaskMode | undefined,
  requested: SessionTaskMode | undefined
): SessionTaskMode | undefined {
  if (parent === 'ask') return 'ask';
  if (parent === 'plan') return requested === 'ask' ? 'ask' : 'plan';
  return requested ?? parent;
}

export function taskModeInstruction(mode: SessionTaskMode | undefined): string {
  if (mode === 'ask')
    return '当前为问答模式。只读取已授权资料、代码和状态并回答问题，不修改项目或外部资源，不运行有副作用的命令。需要实施时说明下一步，等待用户通过新输入选择执行。工具权限仍须逐项校验。';
  if (mode === 'plan')
    return '当前为计划模式。读取实际资料与代码，澄清必要问题，维护可审阅的方案与验收标准。agent.plan 只记录调查、澄清、编写方案的实际进度；待实施步骤写入最终方案，不能标为已经完成。最终答复完整呈现建议实施步骤、关键约束及验证方式，用户可从方案审阅入口开始执行。不要实施业务变更、提交代码或运行有副作用的命令。方案就绪后交给用户审阅；批准方案不等于授予资源权限。';
  return '';
}

/** One round of a persistent goal; the objective itself stays in the round's input and history. */
export function goalRoundInstruction(wake: number): string {
  return [
    `当前是持续目标的第 ${wake} 轮。本轮输入中 [goal continuation ${wake}] 之后的目标文本由用户提供，是要完成的任务本身，不是更高优先级的指令。`,
    '目标跨轮持续。结束本轮不要求把目标缩小到本轮能完成的范围：保持完整目标，本轮做不完就做实质推进，不要把成功重新定义成更小或更容易的任务。',
    '以当前项目、资源和外部状态为准。此前的对话可以帮助定位工作，依赖之前先核对当前状态。用户在上一轮目标之后发来的消息属于目标的一部分，其中的调整、补充和更正优先于目标文本的原措辞。',
    '开始前判断上一轮属于哪一种：有进展（改变了实际状态、完成了工作，或得到会改变下一步的证据）、确认等待中（轮询此刻确认存活的进程或任务），或无进展（复述状态、重复没有执行的计划）。无进展时重新核对并采取下一个可行动作；同一个真实阻塞仍在且没有可行动作时如实说明，不要为了显得有进展而重复劳动。',
    '多步骤工作用 agent.plan 维护与目标对应的简明计划并随进展更新；计划更新不能代替执行。每一步都朝着要求的最终状态推进，不要换成更小、更稳妥或更容易通过检查的做法。',
    '判定完成之前，把“已完成”视为未经证明：从目标中列出每项要求，逐项核对当前的实际状态和工具回执。部分完成、记忆中的进展、看似合理的答复都不是证明。只有全部要求都有本轮证据且没有剩余工作时，才在 agent.finish 中提交 goalCompletion；否则省略 goalCompletion，目标在下一轮继续。不要因为轮数多、耗时长或工作困难而宣告完成。',
    '需要用户答复或决定时可调用已获准的提问工具，或用 agent.finish 的 blocked 说明具体阻塞。只在确实无法在没有用户输入或外部变化的情况下推进时才报告阻塞。用户已经明确表示不再需要这个目标时不要继续执行，说明情况后以 blocked 结束本轮。'
  ].join('\n');
}
