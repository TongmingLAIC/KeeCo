import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { ConfigProvider } from 'antd';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { inspectLocalEntries } from '../localPluginPreview';
import { CreatorPluginEditor } from './CreatorPluginEditor';
import { downloadPackage, pluginManifestFile, pluginStarterFiles } from './workPackages';

vi.mock('@keeco/shared/api/client', () => ({ apiCommand: vi.fn(), apiGet: vi.fn() }));
// The package writers stay real; only the save to the user's disk is replaced.
vi.mock('./workPackages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./workPackages')>()),
  downloadPackage: vi.fn()
}));
// The real parser runs for every case but one: its skill reader meets bytes of another realm here.
vi.mock('../localPluginPreview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../localPluginPreview')>()),
  inspectLocalEntries: vi.fn()
}));

const starter = pluginStarterFiles({ packageName: 'my-plugin-7f3a', title: '我的插件' });

/** A picked directory: each file carries its path below the directory, as a browser reports it. */
function directory(data: Record<string, string>) {
  return Object.entries(data).map(([path, content]) => {
    const file = new File([content], path.split('/').pop()!);
    Object.defineProperty(file, 'webkitRelativePath', { value: 'project/' + path });
    return file;
  });
}

function mount(onSaved = vi.fn()) {
  render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <CreatorPluginEditor onClose={vi.fn()} onSaved={onSaved} />
    </ConfigProvider>
  );
  return onSaved;
}
const dialog = () => within(screen.getByRole('dialog'));
const save = () => dialog().getByRole('button', { name: /保\s*存/ });
const editor = () => dialog().getByRole('textbox', { name: 'keeco.yaml' }) as HTMLTextAreaElement;
async function pick(files: File[]) {
  const input = screen.getByLabelText('插件目录') as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, { target: { files } });
}
/** Waits for the check of the manifest on screen and opens its editor. */
async function openManifest() {
  await waitFor(() => expect(dialog().queryByRole('tab', { name: 'keeco.yaml' })).toBeTruthy());
  fireEvent.click(dialog().getByRole('tab', { name: 'keeco.yaml' }));
  return editor();
}
const sent = (call = 0) =>
  vi.mocked(apiCommand).mock.calls[call]![1] as unknown as {
    format: string;
    authored?: boolean;
    expectedHeadDigest?: string;
    files: { path: string; contentBase64: string }[];
  };

beforeEach(async () => {
  const { inspectLocalEntries: real } =
    await vi.importActual<typeof import('../localPluginPreview')>('../localPluginPreview');
  vi.mocked(inspectLocalEntries).mockImplementation(real);
  vi.mocked(apiGet).mockResolvedValue({ import: true, catalog: true } as never);
  vi.mocked(apiCommand).mockResolvedValue({
    revision: { packageId: 'package-one', packageKey: 'my-plugin-7f3a' }
  } as never);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('offers a starter that is a whole plugin until a directory is chosen', async () => {
  mount();
  await waitFor(() =>
    expect((screen.getByLabelText('插件目录') as HTMLInputElement).disabled).toBe(false)
  );
  expect(screen.queryByRole('button', { name: /保\s*存/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '下载' }));
  const [filename, files] = vi.mocked(downloadPackage).mock.calls[0]! as [string, typeof starter];
  expect(filename).toBe('keeco-plugin-starter');
  expect(Object.keys(files).sort()).toEqual(['index.js', 'keeco.yaml', 'package.json']);
  // The starter names one package in all three of its files.
  const name = JSON.parse(files['package.json']!).name as string;
  expect(files['keeco.yaml']).toContain(`name: ${name}`);
  expect(files['index.js']).toContain(`keeco-${name}`);
});

it('saves a directory as a plugin the user developed, installing what it imported', async () => {
  const onSaved = mount();
  await pick(directory(starter));
  await dialog().findByText('我的插件');
  expect((save() as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith());
  expect(sent()).toMatchObject({
    format: 'keeco-manifest',
    authored: true,
    files: expect.arrayContaining([
      expect.objectContaining({ path: 'keeco.yaml' }),
      expect.objectContaining({ path: 'index.js' })
    ])
  });
  expect(sent().files.map((file) => file.path)).not.toContain('expectedHeadDigest');
  expect(apiCommand).toHaveBeenNthCalledWith(2, '/api/v1/standard-plugins/installations', {
    packageId: 'package-one',
    scopeKind: 'user',
    idempotencyKey: expect.stringMatching(/:install$/)
  });
});

it('saves a Model with its script for the organization without enabling it', async () => {
  const onSaved = mount();
  const example = (file: string) =>
    readFileSync(import.meta.dirname + '/../../../../../examples/model-provider/' + file, 'utf8');
  vi.mocked(apiCommand).mockResolvedValueOnce({
    revision: { packageId: 'atlas', components: [{ kind: 'model-service' }] }
  });
  await pick(
    directory({ 'keeco.yaml': example('keeco.yaml'), 'adapter.js': example('adapter.js') })
  );
  await dialog().findByText(/模型服务将安装到当前组织/);
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith());
  expect(sent().authored).toBe(true);
  expect(apiCommand).toHaveBeenCalledTimes(2);
  expect(apiCommand).toHaveBeenNthCalledWith(2, '/api/v1/standard-plugins/installations', {
    packageId: 'atlas',
    scopeKind: 'tenant',
    idempotencyKey: expect.stringMatching(/:install$/)
  });
});

it('checks every change of the manifest with the parser KeeCo installs from', async () => {
  const onSaved = mount();
  await pick(directory(starter));
  const text = await openManifest();
  await waitFor(() => expect((save() as HTMLButtonElement).disabled).toBe(false));
  fireEvent.change(text, {
    target: { value: starter['keeco.yaml']!.replace('kind: Plugin\n', '') }
  });
  await dialog().findByText(/无法解析安装包/);
  expect((save() as HTMLButtonElement).disabled).toBe(true);
  const fixed = starter['keeco.yaml']!.replace('title: 我的插件', 'title: 周报工具');
  fireEvent.change(text, { target: { value: fixed } });
  await waitFor(() => expect((save() as HTMLButtonElement).disabled).toBe(false));
  expect(dialog().queryByText(/无法解析安装包/)).toBeNull();
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  const manifest = sent().files.find((file) => file.path === 'keeco.yaml')!;
  expect(
    new TextDecoder().decode(Uint8Array.from(atob(manifest.contentBase64), (c) => c.charCodeAt(0)))
  ).toBe(fixed);
});

it('writes a first manifest for a code directory that has none', async () => {
  const onSaved = mount();
  await pick(
    directory({
      'package.json': JSON.stringify({ name: 'team-tools', version: '1.0.0', main: 'index.js' }),
      'index.js': 'export default { name: "keeco-team-tools", inject: ["tools"], apply() {} };\n'
    })
  );
  await dialog().findByText('这个目录没有 keeco.yaml，已按模板生成一份。请补全后保存。');
  const text = await openManifest();
  expect(text.value).toBe(pluginManifestFile({ packageName: 'team-tools', title: 'team-tools' }));
  await waitFor(() => expect((save() as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(
    sent()
      .files.map((file) => file.path)
      .sort()
  ).toEqual(['index.js', 'keeco.yaml', 'package.json']);
});

it('keeps a manifest that is not a plugin from being saved as one', async () => {
  mount();
  vi.mocked(inspectLocalEntries).mockResolvedValueOnce({
    format: 'keeco-manifest',
    files: [],
    view: {
      name: 'notes',
      description: 'Notes',
      version: '1.0.0',
      groups: [],
      warnings: [],
      rootKind: 'Skill'
    }
  } as never);
  await pick(directory({ 'keeco.yaml': 'kind: Skill\n' }));
  await dialog().findByText('这份清单是技能，不是插件。');
  expect((save() as HTMLButtonElement).disabled).toBe(true);
  expect(vi.mocked(apiCommand)).not.toHaveBeenCalled();
});

it('names an unknown root kind in Chinese instead of leaking the raw code', async () => {
  mount();
  vi.mocked(inspectLocalEntries).mockResolvedValueOnce({
    format: 'keeco-manifest',
    files: [],
    view: {
      name: 'notes',
      description: 'Notes',
      version: '1.0.0',
      groups: [],
      warnings: [],
      rootKind: 'FutureKind'
    }
  } as never);
  await pick(directory({ 'keeco.yaml': 'kind: FutureKind\n' }));
  await dialog().findByText('这份清单是其他资源，不是插件。');
  expect(screen.queryByText(/FutureKind/)).toBeNull();
  expect((save() as HTMLButtonElement).disabled).toBe(true);
});

it('says upgrading is what is left when the plugin is installed at another release', async () => {
  const onSaved = mount();
  // The release is new; an installation of the plugin already exists.
  vi.mocked(apiCommand).mockResolvedValueOnce({
    revision: { packageId: 'package-two', packageKey: 'my-plugin-7f3a' }
  } as never);
  vi.mocked(apiCommand).mockRejectedValueOnce(new ApiError(409, 'conflict'));
  await pick(directory(starter));
  await dialog().findByText('我的插件');
  await waitFor(() => expect((save() as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(onSaved).toHaveBeenCalledWith('插件已导入。请在安装管理中检查现有版本，再决定是否升级。');
});

it('says what a directory without a manifest and without a package is missing', async () => {
  mount();
  await pick(directory({ 'README.md': '# Notes' }));
  await dialog().findByText('请选择包含 keeco.yaml 的插件目录。');
  expect(screen.queryByRole('tab', { name: 'keeco.yaml' })).toBeNull();
});

it('adds a release to the package when a plugin of this name already exists', async () => {
  const onSaved = mount();
  vi.mocked(apiCommand).mockRejectedValueOnce(
    new ApiError(409, 'Package head changed', {
      error: { code: 'archive_version_exists', expectedHeadDigest: 'sha256:' + 'a'.repeat(64) }
    })
  );
  await pick(directory(starter));
  await dialog().findByText('我的插件');
  await waitFor(() => expect((save() as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(save());
  await dialog().findByText('已有这个插件。再保存一次会把它导入为新版本。');
  fireEvent.click(dialog().getByRole('button', { name: '导入新版本' }));
  expect(apiCommand).toHaveBeenCalledTimes(1);
  fireEvent.click(await screen.findByRole('button', { name: '确认导入' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(sent(1)).toMatchObject({ expectedHeadDigest: 'sha256:' + 'a'.repeat(64), authored: true });
});

it('keeps the directory closed to a user who cannot import plugins', async () => {
  vi.mocked(apiGet).mockResolvedValue({ import: false, catalog: true } as never);
  mount();
  await dialog().findByText('无权管理该范围的插件；企业插件需要相应的企业授权。');
  expect((screen.getByLabelText('插件目录') as HTMLInputElement).disabled).toBe(true);
  expect(vi.mocked(apiCommand)).not.toHaveBeenCalled();
});
