import type {
  ApprovalPresentation,
  CallPresentation
} from '@keeco/shared/pluginUI/callPresentation';
import { record } from '@keeco/shared/pluginUI/callValues';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { externalAgentNames, type ExternalAgentProvider } from '@keeco/contracts';
export const externalApproval: ApprovalPresentation = {
  describe({ tool, view }) {
    const file = record(view.input);
    const memory = /^external\.(codex|claude-code)\.memory\.(read|write)$/.exec(String(tool));
    if (
      memory &&
      typeof file?.scope === 'string' &&
      (memory[2] === 'read'
        ? typeof file.content === 'string'
        : typeof file.before === 'string' && typeof file.after === 'string')
    ) {
      const reading = memory[2] === 'read';
      return {
        action: `${externalAgentNames[memory[1] as ExternalAgentProvider]} · ${interfaceCopy(reading ? '读取记忆' : '更新记忆')}`,
        target: file.scope,
        category: reading ? 'read' : 'edit',
        reason: interfaceCopy(
          reading
            ? '将所示记忆提供给当前智能体任务，内容可能发送到它使用的模型服务。仅供当前任务使用该版本。'
            : '仅保存下面这一次改动，后续获准的智能体可读取。记忆发生变化时，本次写入将被拒绝。'
        ),
        changes: [],
        more: 0,
        ...(reading
          ? { fileContent: file.content as string, contentLabel: interfaceCopy('共享记忆') }
          : { fileChange: { before: file.before as string, after: file.after as string } })
      };
    }
    const external =
      /^external\.(codex|zcode|workbuddy|deepseek-harness|hermes-agent|openclaw)\.file\.(write|edit)$/.exec(
        String(tool)
      );
    if (
      external &&
      typeof file?.path === 'string' &&
      (file.before === null || typeof file.before === 'string') &&
      typeof file.after === 'string'
    ) {
      return {
        action: `${externalAgentNames[external[1] as ExternalAgentProvider]} · ${file.before === null ? interfaceCopy('创建文件') : interfaceCopy('修改文件')}`,
        target: file.path,
        category: 'edit',
        reason: interfaceCopy(
          '仅允许下面这一次修改，范围限于当前会话任务目录。批准前内容发生变化时，本次修改将被拒绝。'
        ),
        changes: [],
        fileChange: { before: file.before, after: file.after },
        more: 0
      };
    }
  }
};

export const externalCalls: CallPresentation = {
  activityNotice(value, context) {
    const payload = record(value);
    const activity = record(payload?.externalActivity);
    if (!activity) return;
    const provider = activity.provider;
    const name =
      typeof provider === 'string' && Object.hasOwn(externalAgentNames, provider)
        ? externalAgentNames[provider as ExternalAgentProvider]
        : interfaceCopy('外部智能体');
    if (context === 'plan') {
      const status = payload?.status;
      const suffix =
        status === 'unknown'
          ? interfaceCopy(' · 当前进度待核对')
          : status === 'canceled' || status === 'cancelled'
            ? interfaceCopy(' · 已停止')
            : status === 'failed'
              ? interfaceCopy(' · 本轮未完成')
              : '';
      return name + ' ' + interfaceCopy(' 报告的步骤') + suffix;
    }
    if (activity.evidence === 'external-agent-reported')
      return name + ' ' + interfaceCopy('报告的工具活动');
    if (activity.evidence === 'keeco-observed') return interfaceCopy('KeeCo 已观察到的资源操作');
  },
  status(payload, language) {
    const result = payload.externalActivity ? record(payload.externalResult) : undefined;
    if (result?.outcome === 'nonzero_exit' && Number.isSafeInteger(result.exitCode))
      return {
        completed: true,
        label: interfaceCopy(
          '命令结束，退出码 {{code}}',
          { code: String(result.exitCode) },
          language
        )
      };
    if (result?.outcome === 'declined')
      return { completed: false, label: interfaceCopy('未获准执行', {}, language) };
  },
  fallback(tool, language) {
    const memory = /^external\.(codex|claude-code)\.memory\.(read|write)$/.exec(tool ?? '');
    if (memory)
      return `${externalAgentNames[memory[1] as ExternalAgentProvider]} ${interfaceCopy(memory[2] === 'read' ? '读取记忆' : '更新记忆', {}, language)}`;

    const external = /^external\.([\w-]+)\.(run|status)$/.exec(tool ?? '');
    if (external && Object.hasOwn(externalAgentNames, external[1]!)) {
      const name = externalAgentNames[external[1] as ExternalAgentProvider];
      return `${name} ${external[2] === 'run' ? interfaceCopy('执行任务', {}, language) : interfaceCopy('查看连接状态', {}, language)}`;
    }
  }
};
