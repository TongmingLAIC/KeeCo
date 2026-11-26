import { sessionPresetIdSchema, type SessionPresetId } from '@keeco/contracts';
import type { SessionAdmissionStore, SessionInputRecord } from '@keeco/session';

/** Each entry names existing capability providers. The host still resolves their executors. */
interface SessionPreset {
  capabilities: 'host' | readonly string[];
  initialTools: readonly string[];
  instruction?: string;
}

const session = [
  'tools.load',
  'agent.plan',
  'agent.finish',
  'agent.result',
  'session.question',
  'session.evidence.read',
  'session.attachment.read',
  'session.resource.read',
  'skill.read'
];
const source = [
  'local.paths.search',
  'project.files.list',
  'project.files.glob',
  'project.files.search',
  'project.files.read',
  'project.git.status',
  'project.git.diff',
  'project.git.log',
  'project.git.review'
];
const development = [
  ...session,
  ...source,
  'project.files.write',
  'project.files.edit',
  'project.files.mkdir',
  'project.files.observe',
  'project.files.move',
  'project.files.copy',
  'project.files.remove',
  'project.files.remove_node',
  'project.process.review',
  'project.process.run',
  'project.environment.review',
  'project.environment.prepare',
  'project.shell.run',
  'project.shell.wait',
  'project.shell.stop'
];
const inspectSource = ['project.files.read', 'project.files.search', 'project.git.diff'];
const developSource = [...inspectSource, 'project.files.edit', 'project.process.run'];

export const nativeSessionPresets: Readonly<Record<SessionPresetId, SessionPreset>> = {
  standard: { capabilities: 'host', initialTools: [] },
  'code-review': {
    capabilities: [...session, ...source],
    initialTools: inspectSource,
    instruction: '审查代码时先读取变更和相关调用处，按文件与行号报告可验证的问题。'
  },
  development: {
    capabilities: development,
    initialTools: developSource,
    instruction:
      '可直接在对话中交付代码。需要修改项目时使用当前会话关联的项目，读取文件版本并用实际执行结果验证改动。'
  },
  'web-development': {
    capabilities: [
      ...development,
      'browser.open',
      'browser.tabs',
      'browser.observe',
      'browser.act',
      'browser.wait',
      'browser.read',
      'browser.diagnostics',
      'browser.close'
    ],
    initialTools: [...developSource, 'browser.open'],
    instruction:
      '修改网页前先读取相关项目文件。需要验证交互时，使用可用的浏览器打开预览并检查实际结果。'
  }
};

/** Only admitted mainline inputs by this member determine their next native task's default. */
export async function recordedSessionPreset(
  admission: Pick<SessionAdmissionStore, 'listInputs'>,
  session: { id: string; tenantId: string; nextInputSeq: number },
  userId: string,
  historyFromInputSeq: number,
  latestInput?: SessionInputRecord
): Promise<SessionPresetId> {
  const first = Math.max(1, historyFromInputSeq);
  for (let end = session.nextInputSeq; end > first;) {
    const start = Math.max(first, end - (end === session.nextInputSeq ? 1 : 32));
    const inputs =
      latestInput && latestInput.inputSeq === end - 1 && end === session.nextInputSeq
        ? [latestInput]
        : await admission.listInputs({ tenantId: session.tenantId }, session.id, {
            afterSeq: start - 1,
            limit: end - start,
            historyFromInputSeq: first,
            withAuthorityCeiling: true
          });
    for (const input of inputs.toReversed()) {
      if (
        input.inputSeq >= end ||
        input.actorType !== 'human' ||
        input.actorId !== userId ||
        (input.kind !== 'advance' && input.kind !== 'queue') ||
        input.status === 'withdrawn' ||
        input.status === 'rejected'
      )
        continue;
      const ceiling = input.authorityCeiling as {
        externalAgent?: unknown;
        agentSelection?: unknown[];
        commandBinding?: unknown;
        documentReferences?: unknown[];
        executionBinding?: {
          sessionPreset?: { id: unknown };
          agent?: unknown;
          graph?: unknown;
          goalOperation?: unknown;
        };
      } | null;
      const binding = ceiling?.executionBinding;
      if (
        !binding ||
        binding.agent ||
        binding.graph ||
        binding.goalOperation ||
        ceiling?.externalAgent ||
        ceiling?.commandBinding ||
        ceiling?.documentReferences?.length ||
        ceiling?.agentSelection?.length
      )
        continue;
      if (binding.sessionPreset) return sessionPresetIdSchema.parse(binding.sessionPreset.id);
      // Earlier ordinary native bindings predate named presets.
      return 'standard';
    }
    end = start;
  }
  return 'standard';
}
