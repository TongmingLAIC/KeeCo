import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(
  new URL('../../apps/desktop/native/computer-use-windows/', import.meta.url)
);
const references = [
  'mscorlib',
  'System',
  'System.Core',
  'System.Drawing',
  'System.Web.Extensions',
  'System.Windows.Forms',
  'WindowsBase',
  'UIAutomationTypes',
  'UIAutomationClient'
];

function toolchain() {
  if (process.platform === 'win32') {
    const root = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
    for (const kind of ['Framework64', 'Framework']) {
      const framework = join(root, kind, 'v4.0.30319');
      const compiler = join(framework, 'csc.exe');
      if (existsSync(compiler)) return { command: compiler, args: [], framework };
    }
    throw new Error('Install .NET Framework 4.8 to build the Windows computer helper.');
  }

  // Cross-compilation must use Windows reference assemblies, never the build host's runtime.
  const framework = resolve(
    process.env.FrameworkPathOverride ??
      join(
        process.env.NUGET_PACKAGES ?? join(homedir(), '.nuget', 'packages'),
        'microsoft.netframework.referenceassemblies.net48',
        '1.0.3',
        'build',
        '.NETFramework',
        'v4.8'
      )
  );
  if (!existsSync(join(framework, 'mscorlib.dll')))
    throw new Error(
      'Set FrameworkPathOverride to the .NET Framework 4.8 reference assembly directory.'
    );
  const command = process.env.DOTNET_ROOT ? join(process.env.DOTNET_ROOT, 'dotnet') : 'dotnet';
  const sdks = execFileSync(command, ['--list-sdks'], { encoding: 'utf8' });
  const latest = [...sdks.matchAll(/^(\S+) \[(.+)\]\r?$/gm)].at(-1);
  if (!latest) throw new Error('Install a .NET SDK to cross-compile the Windows computer helper.');
  return { command, args: [join(latest[2], latest[1], 'Roslyn', 'bincore', 'csc.dll')], framework };
}

export async function buildWindowsComputer(output) {
  const { command, args, framework } = toolchain();
  const sources = (await readdir(source, { withFileTypes: true }))
    .filter((file) => file.isFile() && file.name.endsWith('.cs'))
    .map((file) => join(source, file.name))
    .sort();
  if (!sources.length) throw new Error('Windows computer helper sources are missing.');
  await mkdir(dirname(output), { recursive: true });
  execFileSync(
    command,
    [
      ...args,
      '/nologo',
      '/noconfig',
      '/nostdlib+',
      '/codepage:65001',
      '/langversion:5',
      '/optimize+',
      '/target:exe',
      '/platform:anycpu',
      `/out:${resolve(output)}`,
      ...references.map((name) => {
        const file = name + '.dll';
        const path = join(framework, file);
        return '/reference:' + (existsSync(path) ? path : join(framework, 'WPF', file));
      }),
      ...sources
    ],
    { stdio: 'inherit', windowsHide: true }
  );
}

if (import.meta.main) {
  if (!process.argv[2]) throw new Error('Supply an isolated output executable path');
  await buildWindowsComputer(process.argv[2]);
}
