import type { SkillFramework } from '../../libraries/external-protocol.js';
export type { FrameworkSkill, SkillFramework } from '../../libraries/external-protocol.js';
import { basename, isAbsolute } from 'node:path';
import { z } from 'zod';
import { AgentRpc } from './rpc.js';
import { discoverCodexExecutable } from './codex.js';

const inventory = z.object({
  data: z.array(
    z.object({
      skills: z.array(
        z.object({
          name: z.string().min(1),
          description: z.string(),
          path: z.string(),
          scope: z.string(),
          enabled: z.boolean(),
          pluginId: z.string().nullable().optional()
        })
      ),
      errors: z.array(z.unknown())
    })
  )
});

export function codexSkillFramework(
  home: string,
  profile: string,
  searchPath: string
): SkillFramework {
  return {
    key: 'codex',
    label: 'Codex',
    destination: (project) => ({ base: project ?? home, directories: ['.agents', 'skills'] }),
    async discover(project) {
      const executable = await discoverCodexExecutable(searchPath);
      if (!executable) throw new Error('未找到 Codex，请安装 Codex 后重试。');
      const cwd = project ?? home;
      const rpc = new AgentRpc({
        command: executable,
        args: ['app-server', '--listen', 'stdio://'],
        cwd,
        env: {
          HOME: home,
          USERPROFILE: home,
          CODEX_HOME: profile,
          PATH: searchPath,
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {})
        }
      });
      try {
        await rpc.request('initialize', {
          clientInfo: { name: 'keeco', version: '1' },
          capabilities: {}
        });
        rpc.notify('initialized');
        const result = inventory.parse(
          await rpc.request('skills/list', { cwds: [cwd], forceReload: true })
        );
        const rows = result.data.flatMap((row) => row.skills);
        if (!rows.length && result.data.some((row) => row.errors.length))
          throw new Error('技能清单读取失败');
        return rows.filter((row) => isAbsolute(row.path) && basename(row.path) === 'SKILL.md');
      } catch {
        throw new Error('无法读取 Codex 技能清单，请检查 Codex 配置并重试。');
      } finally {
        await rpc.close();
      }
    }
  };
}
