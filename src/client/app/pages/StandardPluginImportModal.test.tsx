import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { i18n } from '../../shared/i18n';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiCommand, apiGet } from '../../shared/api/client';
import { ApiError } from '../../shared/api/errors';
import { StandardPluginImportModal } from './StandardPluginImportModal';

vi.mock('../../shared/api/client', () => ({ apiCommand: vi.fn(), apiGet: vi.fn() }));
beforeEach(() => {
  vi.mocked(apiGet).mockResolvedValue({ import: true, catalog: true });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const pluginSchema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const skillText = '---\nname: notes\ndescription: Notes\n---\nUse these notes.';

function pluginFiles(name = 'my-plugin') {
  const data = {
    'plugin.json': JSON.stringify({
      $schema: pluginSchema,
      name,
      version: '1.2',
      author: { name: 'Example' }
    }),
    'mcp.json': JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: { calendar: { type: 'stdio', command: 'node' } }
    }),
    'skills/notes/SKILL.md': skillText
  };
  return Object.entries(data).map(([path, content]) => {
    const file = new File([content], path.split('/').pop()!);
    Object.defineProperty(file, 'webkitRelativePath', { value: name + '/' + path });
    return file;
  });
}

it('reviews the desktop import against installed revisions before uploading the folder', async () => {
  const close = vi.fn();
  render(
    <StandardPluginImportModal
      page
      installations={[
        {
          installation: { id: 'installed', observedState: 'active' },
          revision: {
            packageId: 'old',
            packageKey: 'my-plugin',
            digest: 'previous-release',
            originalVersion: '1.1',
            components: []
          }
        }
      ]}
      onClose={close}
      onImported={vi.fn()}
    />
  );
  const input = screen.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, { target: { files: pluginFiles() } });
  expect(await screen.findByText('已安装其他版本', {}, { timeout: 10_000 })).toBeTruthy();
  expect(screen.getByText('plugin.json')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '确认导入并安装' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看插件' }));
  expect(screen.getByRole('button', { name: '确认导入并安装' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  expect(close).toHaveBeenCalledOnce();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('imports immutable folder bytes, retaining the idempotency key when retrying a refused request', async () => {
  const imported = vi.fn();
  vi.mocked(apiCommand).mockRejectedValueOnce(new ApiError(403, 'unauthorized'));
  render(<StandardPluginImportModal onClose={() => {}} onImported={imported} />);
  await waitFor(() =>
    expect((screen.getByLabelText('插件目录') as HTMLInputElement).disabled).toBe(false)
  );
  fireEvent.change(screen.getByLabelText('插件目录'), { target: { files: pluginFiles() } });
  fireEvent.click(
    await screen.findByRole('button', { name: '确认导入并安装' }, { timeout: 10_000 })
  );
  await screen.findByText('无权管理该范围的插件；企业插件需要相应的企业授权。');
  const payload = vi.mocked(apiCommand).mock.calls[0]![1] as {
    idempotencyKey: string;
    files: { path: string; contentBase64: string }[];
  };
  expect(payload.files.map((file) => file.path)).toEqual([
    'plugin.json',
    'mcp.json',
    'skills/notes/SKILL.md'
  ]);
  expect(JSON.parse(atob(payload.files[0]!.contentBase64))).toMatchObject({ name: 'my-plugin' });
  expect(imported).not.toHaveBeenCalled();
  vi.mocked(apiCommand).mockResolvedValueOnce({
    revision: { packageId: 'server-issued-package', packageKey: 'my-plugin' }
  });
  fireEvent.click(await screen.findByRole('button', { name: '确认导入并安装' }));
  await waitFor(() =>
    expect(imported).toHaveBeenCalledWith({
      packageId: 'server-issued-package',
      packageKey: 'my-plugin'
    })
  );
  expect(vi.mocked(apiCommand).mock.calls[1]![1]).toEqual(payload);
  expect(apiCommand).toHaveBeenNthCalledWith(3, '/api/v1/standard-plugins/installations', {
    packageId: 'server-issued-package',
    scopeKind: 'user',
    idempotencyKey: payload.idempotencyKey + ':install'
  });
  expect(apiCommand).toHaveBeenCalledTimes(3);
});

it('reviews declared website hosts without displaying authorization URLs or installing', async () => {
  const metadata = { name: 'ticket', version: '1.0.0', title: '工单提交', description: '提交工单' };
  const manifest = {
    apiVersion: 'keeco.dev/v1alpha1',
    kind: 'Plugin',
    metadata,
    spec: {
      patches: { insert: [{ id: 'ticket', name: '@example/ticket' }] },
      connections: {
        support: {
          title: '客服工作台',
          appTypes: ['personal'],
          clientTypes: ['public'],
          authMethods: ['secret-input'],
          scopes: {},
          endpoints: {
            authorize: 'https://support.example.com/authorize?client_id=private',
            origins: ['https://support.example.com', 'https://help.example.com:8443']
          }
        }
      }
    }
  };
  const files = [
    new File([JSON.stringify(manifest)], 'keeco.yaml'),
    new File(
      [
        JSON.stringify({
          name: '@example/ticket',
          version: metadata.version,
          type: 'module',
          main: 'index.js'
        })
      ],
      'package.json'
    ),
    new File(['export function apply() {}'], 'index.js')
  ];
  render(
    <StandardPluginImportModal page installations={[]} onClose={vi.fn()} onImported={vi.fn()} />
  );
  const input = screen.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, { target: { files } });
  await screen.findByText('support.example.com · help.example.com:8443');
  expect(screen.queryByText(/client_id/)).toBeNull();
  expect(screen.getByText('网站范围')).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('imports the Model directory unchanged and installs for the organization pending approval', async () => {
  const imported = vi.fn();
  const revision = { packageId: 'atlas', components: [{ kind: 'model-service' }] };
  vi.mocked(apiCommand).mockResolvedValueOnce({ revision });
  const dir = resolve(import.meta.dirname, '../../../../examples/model-provider');
  const files = ['keeco.yaml', 'adapter.js'].map((path) => {
    const file = new File([readFileSync(resolve(dir, path), 'utf8')], path);
    Object.defineProperty(file, 'webkitRelativePath', { value: 'model-provider/' + path });
    return file;
  });
  render(<StandardPluginImportModal onClose={vi.fn()} onImported={imported} />);
  const input = screen.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, { target: { files } });
  await screen.findByText(/模型服务将安装到当前组织/);
  fireEvent.click(screen.getByRole('button', { name: '确认导入并安装' }));
  await waitFor(() => expect(imported).toHaveBeenCalledWith(revision));
  expect(apiCommand).toHaveBeenCalledTimes(2);
  expect(vi.mocked(apiCommand).mock.calls[0]![1]).toMatchObject({
    format: 'keeco-manifest',
    files: files.map(({ name }) => ({
      path: name,
      contentBase64: readFileSync(resolve(dir, name), 'base64')
    }))
  });
  expect(apiCommand).toHaveBeenNthCalledWith(2, '/api/v1/standard-plugins/installations', {
    packageId: 'atlas',
    scopeKind: 'tenant',
    idempotencyKey: expect.stringMatching(/:install$/)
  });
});

it.each([
  [403, '插件已导入。当前账号没有安装权限。'],
  [409, '插件已导入。请在安装管理中检查现有版本，再决定是否升级。'],
  [503, '插件已导入。请查看当前安装状态，必要时重试安装。']
] as const)(
  'opens the imported revision with the installation failure (%s)',
  async (status, message) => {
    const imported = vi.fn();
    const revision = { packageId: 'server-issued-package', packageKey: 'my-plugin' };
    vi.mocked(apiCommand)
      .mockResolvedValueOnce({ revision })
      .mockRejectedValueOnce(new ApiError(status, 'Install failed'));
    render(<StandardPluginImportModal onClose={() => {}} onImported={imported} />);
    const input = screen.getByLabelText('插件目录') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { files: pluginFiles() } });
    fireEvent.click(await screen.findByRole('button', { name: '确认导入并安装' }));
    await waitFor(() => expect(imported).toHaveBeenCalledWith(revision, message));
    expect(apiCommand).toHaveBeenCalledTimes(2);
  }
);

it('previews members of all four declared groups before installing their Bundle', async () => {
  const manifest = {
    name: '@example/review',
    version: '1.0.0',
    exports: { './client': './client.js' },
    keeco: {
      runtime: {
        schemaVersion: 1,
        bundle: { patch: 'cordis.patch.yaml' },
        client: { platform: 'web' }
      }
    }
  };
  const declaration = {
    specVersion: '1.1',
    displayName: '审阅插件',
    summary: '审阅月报',
    purpose: 'tasks',
    capabilities: [],
    agents: [{ id: 'review', title: '审阅智能体', description: '核对账目' }],
    workflows: [{ id: 'close', title: '月结工作流', description: '完成本期结算' }],
    skills: ['notes'],
    mcps: ['calendar']
  };
  render(<StandardPluginImportModal onClose={() => {}} onImported={() => {}} />);
  const input = screen.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, {
    target: {
      files: [
        new File([JSON.stringify(manifest)], 'package.json'),
        new File([JSON.stringify([{ keeco: declaration }])], 'cordis.patch.yaml'),
        new File(['export function apply() {}'], 'client.js'),
        ...pluginFiles().filter((file) => file.name !== 'plugin.json')
      ]
    }
  });
  await screen.findByText('审阅智能体');
  expect(screen.getByText('月结工作流')).toBeTruthy();
  expect(screen.getByText('notes')).toBeTruthy();
  expect(screen.getByText('calendar')).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('previews a versioned KeeCo resource with a short external use before any installation', async () => {
  const yaml =
    'apiVersion: keeco.dev/v1alpha1\nkind: Skill\nmetadata:\n  name: notes\n  icon: mark.svg\n  title: Meeting brief\n  description: 汇总下一场会议的议程。\n  i18n:\n    zh-CN: {title: 会议简报}\n    zh: {title: 会议简报}\nspec:\n  path: SKILL.md\n  dependencies: {linkeemem: {package: linkeemem, version: "~0.1.0"}}\n  uses:\n    skills:\n      - linkeemem';
  render(<StandardPluginImportModal onClose={() => {}} onImported={() => {}} />);
  const input = screen.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, {
    target: {
      files: [
        new File([yaml], 'keeco.yaml'),
        new File([skillText], 'SKILL.md'),
        new File(['<svg/>'], 'mark.svg')
      ]
    }
  });
  await screen.findByText('linkeemem');
  const preview = screen.getByRole('region', { name: '导入预览' });
  const image = preview.querySelector('header img')!;
  expect(image.getAttribute('src')).toBe('data:image/svg+xml;base64,' + btoa('<svg/>'));
  const declaredSource = image.getAttribute('src');
  fireEvent.error(image);
  expect(preview.querySelector('header img')?.getAttribute('src')).not.toBe(declaredSource);
  expect(screen.getAllByText('会议简报').length).toBeGreaterThan(0);
  expect(screen.getAllByText('汇总下一场会议的议程。').length).toBeGreaterThan(0);
  expect(screen.getByRole('button', { name: '确认导入并安装' })).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('matches and installs a declared dependency from a single selected YAML file', async () => {
  const source = 'keeco://plugins/codex/keeco.yaml';
  const parentManifest = [
    'apiVersion: keeco.dev/v1alpha1',
    'kind: Agent',
    'metadata: {name: reviewer}',
    'spec:',
    '  dependencies: {codex: ' + source + '}',
    '  uses: {agents: [codex]}'
  ].join('\n');
  render(<StandardPluginImportModal onClose={() => {}} onImported={vi.fn()} />);
  const input = screen.getByLabelText('清单或技能文件') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, { target: { files: [new File([parentManifest], 'keeco.yaml')] } });
  const button = await screen.findByRole('button', { name: '安装依赖' });
  expect(screen.getByText(source)).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(button);
  await screen.findByRole('button', { name: '已安装' });
  expect(apiCommand).toHaveBeenCalledWith(
    '/api/v1/standard-plugins/manifest-dependencies/installations',
    expect.objectContaining({ alias: 'codex', source, parentManifest }),
    expect.anything()
  );
});

it('switches names, descriptions and resource-local tags for all five manifest kinds in the open preview', async () => {
  const dir = resolve(import.meta.dirname, '../../../../docs/integration/examples/feishu');
  const files = [
    'keeco.yaml',
    'agents/calendar-assistant.json',
    'workflows/morning-agenda.json',
    'skills/agenda-brief/SKILL.md',
    'skills/extract-action-items/SKILL.md',
    'mcp.json'
  ].map((path) => {
    const file = new File([readFileSync(resolve(dir, path), 'utf8')], path.split('/').pop()!);
    Object.defineProperty(file, 'webkitRelativePath', { value: 'feishu/' + path });
    return file;
  });
  const original = i18n.language;
  try {
    await act(async () => {
      await i18n.changeLanguage('zh-CN');
    });
    render(<StandardPluginImportModal onClose={() => {}} onImported={() => {}} />);
    const input = screen.getByLabelText('插件目录') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { files } });
    const header = (await screen.findByRole('heading', { name: '飞书' })).closest('header')!;
    expect(within(header).getByText('日历')).toBeTruthy();
    const row = (title: string) =>
      within(screen.getByText(title, { selector: 'strong' }).closest('li')!);
    expect(row('会前简报').getByText('会前准备')).toBeTruthy();
    expect(row('飞书日程助手').queryByText('会前准备')).toBeNull();
    await act(async () => {
      await i18n.changeLanguage('en-US');
    });
    expect(within(header).getByRole('heading', { name: 'Feishu' })).toBeTruthy();
    expect(within(header).getByText('Scheduling')).toBeTruthy();
    for (const [name, tag] of [
      ['Feishu calendar assistant', 'Calendar assistance'],
      ['Pre-meeting brief', 'Meeting preparation'],
      ['Feishu calendar lookup', 'Read-only lookup'],
      ['Feishu meeting notes', 'Meeting notes'],
      ['List meeting titles', 'Meeting titles'],
      ['Extract action items', 'Action items']
    ] as const)
      expect(row(name).getByText(tag)).toBeTruthy();
    expect(
      row('Pre-meeting brief').getByText(
        'Summarize the meeting time, participants, and preparation items.'
      )
    ).toBeTruthy();
    expect(row('Feishu calendar assistant').queryByText('Meeting preparation')).toBeNull();
    expect(apiCommand).not.toHaveBeenCalled();
    await act(async () => {
      await i18n.changeLanguage('zh-CN');
    });
    expect(row('飞书日历查询').getByText('只读查询')).toBeTruthy();
  } finally {
    await act(async () => {
      await i18n.changeLanguage(original);
    });
  }
});

it('shows the migration action for a Bundle with the retired manifest field', async () => {
  const imported = vi.fn();
  render(<StandardPluginImportModal onClose={() => {}} onImported={imported} />);
  const input = screen.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, {
    target: {
      files: [
        new File(
          [JSON.stringify({ name: 'retired', version: '1.0.0', keeco: { plugin: {} } })],
          'package.json'
        )
      ]
    }
  });
  await screen.findByText(/keeco\.plugin 移到 Cordis patch 的 keeco 行/);
  expect(apiCommand).not.toHaveBeenCalled();
  expect(imported).not.toHaveBeenCalled();
});

it('rejects an incomplete folder without sending an import', async () => {
  render(<StandardPluginImportModal onClose={() => {}} onImported={() => {}} />);
  await waitFor(() =>
    expect((screen.getByLabelText('插件目录') as HTMLInputElement).disabled).toBe(false)
  );
  fireEvent.change(screen.getByLabelText('插件目录'), {
    target: { files: [new File(['text'], 'README.md')] }
  });
  await screen.findByText('请选择包含 keeco.yaml、plugin.json、package.json 或 SKILL.md 的目录。');
  expect(apiCommand).not.toHaveBeenCalled();
});

it('names a package diagnostic in the UI language instead of the server message', async () => {
  render(<StandardPluginImportModal onClose={() => {}} onImported={() => {}} />);
  const input = screen.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, {
    target: {
      files: [
        new File(
          [
            JSON.stringify({
              $schema: pluginSchema,
              name: 'my-plugin',
              version: '1.2',
              extraField: true
            })
          ],
          'plugin.json'
        )
      ]
    }
  });
  await screen.findByText(/plugin\.json\/extraField/);
  expect(screen.getByText(/未知顶层字段/)).toBeTruthy();
  expect(screen.queryByText(/Unknown top-level field/)).toBeNull();
});

it('names an unparseable package failure in the UI language instead of the parser error', async () => {
  render(<StandardPluginImportModal onClose={() => {}} onImported={() => {}} />);
  const input = screen.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, {
    target: { files: [new File(['{not json'], 'plugin.json')] }
  });
  await screen.findByText(/plugin\.json 不是有效的 JSON/);
  expect(screen.queryByText(/is not valid JSON/)).toBeNull();
});

it('keeps a manifest location while naming the parser failure in the UI language', async () => {
  const yaml = [
    'apiVersion: keeco.dev/v1alpha1',
    'kind: Plugin',
    'metadata:',
    '  name: notes',
    '  version: 1.0.0',
    'spec:',
    '  dependencies:',
    '    other:',
    '      package: other',
    '      version: "not-a-range"'
  ].join('\n');
  render(<StandardPluginImportModal onClose={() => {}} onImported={() => {}} />);
  const input = screen.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, {
    target: { files: [new File([yaml], 'keeco.yaml')] }
  });
  await screen.findByText(/Plugin\/notes\.spec\.dependencies\.other\.version/);
  expect(screen.getByText(/版本范围格式无效/)).toBeTruthy();
  expect(screen.queryByText(/invalid SemVer range/)).toBeNull();
});

it('does not stage an import when the host has no import capability', async () => {
  vi.mocked(apiGet).mockResolvedValue({ import: false, catalog: true });
  render(<StandardPluginImportModal onClose={() => {}} onImported={() => {}} />);
  await waitFor(() => expect(apiGet).toHaveBeenCalled());
  expect((screen.getByLabelText('插件目录') as HTMLInputElement).disabled).toBe(true);
  expect(screen.queryByRole('button', { name: '确认导入并安装' })).toBeNull();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('imports a standalone SKILL.md through the plugin package endpoint', async () => {
  const imported = vi.fn();
  vi.mocked(apiCommand).mockResolvedValue({
    revision: { packageId: 'skill', packageKey: 'notes' }
  });
  render(<StandardPluginImportModal onClose={() => {}} onImported={imported} />);
  const input = screen.getByLabelText('清单或技能文件') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, {
    target: { files: [new File(['---\nname: notes\ndescription: Notes\n---\nNotes'], 'SKILL.md')] }
  });
  fireEvent.click(await screen.findByRole('button', { name: '确认导入技能' }));
  await waitFor(() => expect(imported).toHaveBeenCalled());
  expect(apiCommand).toHaveBeenCalledWith(
    '/api/v1/standard-plugins/imports',
    expect.objectContaining({
      format: 'skill',
      files: [expect.objectContaining({ path: 'SKILL.md' })]
    }),
    expect.anything()
  );
  expect(apiCommand).toHaveBeenCalledTimes(1);
});

it('imports a skill directory with its own package.json as skill assets', async () => {
  const imported = vi.fn();
  vi.mocked(apiCommand).mockResolvedValue({ revision: { packageId: 'one', packageKey: 'notes' } });
  render(<StandardPluginImportModal skillOnly onClose={() => {}} onImported={imported} />);
  const input = screen.getByLabelText('技能目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, { target: { files: [new File(['{}'], 'package.json')] } });
  await screen.findByText('请选择 SKILL.md 文件或包含它的技能目录。');
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.change(input, {
    target: { files: [new File([skillText], 'SKILL.md'), new File(['{}'], 'package.json')] }
  });
  fireEvent.click(await screen.findByRole('button', { name: '确认导入技能' }));
  await waitFor(() => expect(imported).toHaveBeenCalled());
  expect(apiCommand).toHaveBeenCalledWith(
    '/api/v1/standard-plugins/imports',
    expect.objectContaining({
      format: 'skill',
      files: [
        expect.objectContaining({ path: 'SKILL.md' }),
        expect.objectContaining({ path: 'package.json' })
      ]
    }),
    expect.anything()
  );
});

it('requires explicit confirmation against the current digest before importing a new skill version', async () => {
  const imported = vi.fn();
  const digest = 'sha256:' + '1'.repeat(64);
  vi.mocked(apiCommand)
    .mockRejectedValueOnce(
      new ApiError(409, 'Conflict', {
        error: { code: 'skill_version_exists', expectedHeadDigest: digest }
      })
    )
    .mockResolvedValueOnce({ revision: { packageId: 'second', packageKey: 'notes' } });
  render(<StandardPluginImportModal onClose={() => {}} onImported={imported} />);
  const input = screen.getByLabelText('清单或技能文件') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, { target: { files: [new File([skillText], 'SKILL.md')] } });
  fireEvent.click(await screen.findByRole('button', { name: '确认导入技能' }));
  const update = await screen.findByRole('button', { name: '导入新版本' });
  expect(apiCommand).toHaveBeenCalledTimes(1);
  fireEvent.click(update);
  expect(apiCommand).toHaveBeenCalledTimes(1);
  fireEvent.click(await screen.findByRole('button', { name: '确认导入' }));
  await waitFor(() => expect(imported).toHaveBeenCalled());
  expect(vi.mocked(apiCommand).mock.calls[1]![1]).toMatchObject({
    format: 'skill',
    expectedHeadDigest: digest
  });
});

it('previews local contents, can change the selection and cancels without uploading any files', async () => {
  const close = vi.fn();
  render(<StandardPluginImportModal onClose={close} onImported={vi.fn()} />);
  const choose = async (name: string) => {
    const input = screen.getByLabelText('插件目录') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { files: pluginFiles(name) } });
    await screen.findByRole('heading', { name });
  };
  await choose('first');
  expect(screen.getByText('calendar')).toBeTruthy();
  expect(screen.getByText('notes')).toBeTruthy();
  expect(screen.getByText(/Example · 版本 1.2/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重新选择' }));
  expect(screen.queryByRole('button', { name: '确认导入并安装' })).toBeNull();
  await choose('second');
  expect(screen.queryByRole('heading', { name: 'first' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(close).toHaveBeenCalledOnce();
  expect(apiCommand).not.toHaveBeenCalled();
});
it('previews a Bundle using the capability declaration in its selected Cordis patch', async () => {
  render(<StandardPluginImportModal onClose={vi.fn()} onImported={vi.fn()} />);
  const input = screen.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  const manifest = {
    name: 'readme-helper',
    version: '1.0.0',
    keeco: { runtime: { schemaVersion: 1, bundle: { patch: 'cordis.yml' } } }
  };
  const patch = [
    {
      keeco: {
        specVersion: '1.1',
        displayName: '文档助手',
        summary: '读取项目说明',
        purpose: 'content',
        capabilities: []
      }
    }
  ];
  fireEvent.change(input, {
    target: {
      files: [
        new File([JSON.stringify(manifest)], 'package.json'),
        new File([JSON.stringify(patch)], 'cordis.yml')
      ]
    }
  });
  await screen.findByRole('heading', { name: '文档助手' });
  expect(screen.getByText('读取项目说明')).toBeTruthy();
  expect(screen.getByRole('button', { name: '确认导入并安装' })).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
});

it.each(['cancel', 'replace', 'identical'])(
  'handles a local plugin conflict with the %s path',
  async (action) => {
    const close = vi.fn();
    const imported = vi.fn();
    const digest = 'sha256:' + 'a'.repeat(64);
    vi.mocked(apiCommand).mockRejectedValueOnce(
      new ApiError(409, 'Conflict', {
        error: {
          code: 'archive_version_exists',
          expectedHeadDigest: digest,
          alreadyInstalled: action === 'identical',
          installation: { id: 'installed', packageId: 'first', controlVersion: 4 }
        }
      })
    );
    render(<StandardPluginImportModal onClose={close} onImported={imported} />);
    const input = screen.getByLabelText('插件目录') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { files: pluginFiles() } });
    fireEvent.click(await screen.findByRole('button', { name: '确认导入并安装' }));
    const preview = screen.getByRole('region', { name: '导入预览' });
    const notice = await within(preview).findByText(
      action === 'identical'
        ? '所选安装包与已安装的插件完全一致。'
        : '已有同名插件，导入发生冲突。请选择覆盖导入或取消。'
    );
    const intro = preview.querySelector('header')!;
    const firstGroup = within(preview).getAllByRole('heading', { level: 3 })[0]!;
    expect(intro.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      notice.compareDocumentPosition(firstGroup) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    if (action === 'identical') {
      expect(screen.queryByRole('button', { name: '覆盖导入' })).toBeNull();
      expect(apiCommand).toHaveBeenCalledTimes(1);
      return;
    }

    if (action === 'cancel') {
      fireEvent.click(screen.getByRole('button', { name: '取消' }));
      expect(close).toHaveBeenCalledOnce();
      expect(apiCommand).toHaveBeenCalledTimes(1);
      return;
    }

    const revision = { packageId: 'second', packageKey: 'my-plugin' };
    vi.mocked(apiCommand)
      .mockResolvedValueOnce({ revision })
      .mockResolvedValueOnce({ observedState: 'installed_disabled' });
    fireEvent.click(screen.getByRole('button', { name: '覆盖导入' }));
    expect(apiCommand).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByRole('button', { name: '覆盖' }));
    await waitFor(() => expect(imported).toHaveBeenCalledWith(revision));
    expect(vi.mocked(apiCommand).mock.calls[1]![1]).toMatchObject({
      checkForReplacement: true,
      expectedHeadDigest: digest
    });
    expect(apiCommand).toHaveBeenLastCalledWith(
      '/api/v1/standard-plugins/installations/installed/upgrade',
      {
        targetPackageId: 'second',
        expectedControlVersion: 4
      }
    );
  }
);
