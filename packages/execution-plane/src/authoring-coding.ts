import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import type { CodeSandboxPort } from '@keeco/plugins/composition/libraries/workspace/sandbox';
import type { AuthoringExecutionPort } from './authoring-execution.js';
import { createLocalCodeSandbox } from './local-code-sandbox.js';
import { DEFAULT_PROJECT_IMAGE } from './project-sandbox.js';

const pathSchema = z
  .string()
  .max(240)
  .regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_./-]*$/)
  .refine((path) => path.split('/').every((part) => part !== '..' && part !== '.' && part !== ''));
const definitions = [
  {
    id: 'workspace.files.write',
    // Same id as the session surface but an isolated sandbox; content is the
    // session-surface parameter name, text stays accepted for saved examples.
    description:
      '在本样例的临时隔离目录写入代码或测试文件；不修改用户项目。content 与 text 等价，任选其一。',
    schema: z.union(
      [
        z.strictObject({ path: pathSchema, content: z.string().max(256_000) }),
        z.strictObject({ path: pathSchema, text: z.string().max(256_000) })
      ],
      // Supplying both names is ambiguous and supplying neither is empty: neither
      // may be resolved silently into file contents.
      { error: 'Supply exactly one of content or text.' }
    )
  },
  {
    id: 'workspace.files.read',
    description: '读取本样例临时目录中的输入文件。',
    schema: z.strictObject({ path: pathSchema })
  },
  {
    id: 'project.process.run',
    description:
      '通过 KeeCo 代码沙箱运行临时目录快照。网络关闭，不挂载用户文件，不在宿主执行命令；命令产生的文件不写回输入快照，结果通过 stdout/stderr 返回。',
    schema: z.strictObject({
      command: z.array(z.string().min(1).max(2000)).min(1).max(64),
      cwd: z.union([z.literal('.'), pathSchema]).default('.'),
      timeoutMs: z.number().int().min(1).max(60_000).default(30_000)
    })
  }
];

/** Actual Coding core, with an ephemeral snapshot and the existing OS-isolated
 * CodeSandboxPort. A missing container image never becomes a host-shell fallback. */
export function createAuthoringCodingExecution(options: {
  image?: string;
  sandbox?: CodeSandboxPort;
  ready?: () => Promise<boolean>;
  authorize: AuthoringExecutionPort['validate'];
}): AuthoringExecutionPort {
  const image = options.image ?? DEFAULT_PROJECT_IMAGE;
  const sandbox = options.sandbox ?? createLocalCodeSandbox(image);
  const ready =
    options.ready ??
    (async () => {
      try {
        const result = await promisify(execFile)(
          'docker',
          ['image', 'inspect', image, '--format', '{{.Id}}'],
          { timeout: 5000, maxBuffer: 4096 }
        );
        return /^sha256:[a-f0-9]{64}$/.test(result.stdout.trim());
      } catch {
        return false;
      }
    });
  const tools = definitions.map(({ id, description, schema }) => ({
    id,
    description,
    inputSchema: z.toJSONSchema(schema)
  }));
  const validate: AuthoringExecutionPort['validate'] = async (actor, policy) => {
    await options.authorize(actor, policy);
    if (policy.tools.some((id) => !tools.some((tool) => tool.id === id)))
      throw new Error('authoring_tool_unavailable');
    if (!(await ready())) throw new Error('authoring_coding_sandbox_unavailable');
  };
  return {
    async catalog(actor) {
      await options.authorize(actor, { tools: tools.map((tool) => tool.id), maxToolCalls: 24 });
      const available = await ready();
      return {
        tools: available ? tools : [],
        limitations: available
          ? ['代码测试使用独立目录和禁网沙箱；命令输出不回写用户项目。']
          : ['Coding 隔离测试需要可用的 Docker 与已安装沙箱镜像。']
      };
    },
    validate,
    async open(input) {
      await validate(input.actor, input.policy);
      input.signal.throwIfAborted();
      const root = await mkdtemp(join(tmpdir(), 'keeco-authoring-'));
      let closed = false,
        bytes = 0;
      return {
        id: newEntityId(),
        tools: tools.filter((tool) => input.policy.tools.includes(tool.id)),
        async invoke(tool, args, _callId, signal) {
          if (closed) throw new Error('authoring_environment_closed');
          signal.throwIfAborted();
          await validate(input.actor, input.policy);
          if (!input.policy.tools.includes(tool)) throw new Error('authoring_tool_not_authorized');
          if (tool === 'workspace.files.write') {
            const value = definitions[0]!.schema.parse(args) as {
              path: string;
              content?: string;
              text?: string;
            };
            const content = value.content ?? value.text!;
            bytes += Buffer.byteLength(content);
            if (bytes > 2_000_000) throw new Error('authoring_file_budget_exhausted');
            const path = join(root, value.path);
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, content, { signal });
            return { ok: true, path: value.path, bytes: Buffer.byteLength(content) };
          }
          if (tool === 'workspace.files.read') {
            const value = definitions[1]!.schema.parse(args) as { path: string };
            return {
              ok: true,
              path: value.path,
              text: await readFile(join(root, value.path), { encoding: 'utf8', signal })
            };
          }
          const value = definitions[2]!.schema.parse(args) as {
            command: string[];
            cwd: string;
            timeoutMs: number;
          };
          return sandbox.run({
            directory: root,
            ...value,
            cwd: value.cwd === '.' ? '' : value.cwd,
            signal
          });
        },
        async close() {
          closed = true;
          await rm(root, { recursive: true, force: true });
        }
      };
    }
  };
}
