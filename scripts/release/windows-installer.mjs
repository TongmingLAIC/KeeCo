import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const helper = fileURLToPath(new URL('./windows-installer-files.cjs', import.meta.url));

export async function configureWindowsInstaller(config, work, { appHooks, sevenZip } = {}) {
  const directory = resolve(work, 'nsis');
  await mkdir(directory, { recursive: true });
  if (!sevenZip) {
    const { downloadBuilderToolset } = require('app-builder-lib/out/util/electronGet.js');
    const filename = '7zip-win-x64.tar.gz';
    const root = await downloadBuilderToolset({
      releaseName: '7zip@1.0.0',
      filenameWithExt: filename,
      checksums: { [filename]: 'be071f15bd6da2f78fe81c6ddef2009b0c4d8a51f36b780cb806c7e6df95e1b3' },
      githubOrgRepo: 'electron-userland/electron-builder-binaries'
    });
    sevenZip = join(root, 'bin/7za.exe');
  }
  const node = join(config.extraResources.find((entry) => entry.to === 'node').from, 'node.exe');
  const include = join(directory, 'hooks.nsh');
  const appInclude = appHooks ? `!include "${appHooks}"\n\n` : '';
  await writeFile(
    include,
    `!define KEECO_NSIS_7ZIP "${sevenZip}"

${appInclude}!macro customRemoveFiles
  InitPluginsDir
  SetOutPath $PLUGINSDIR
  File /oname=$PLUGINSDIR\\keeco-node.exe "${node}"
  File /oname=$PLUGINSDIR\\remove.cjs "${helper}"
  nsExec::ExecToLog '"$PLUGINSDIR\\keeco-node.exe" "$PLUGINSDIR\\remove.cjs" "$INSTDIR"'
  Pop $R0
  \${If} $R0 != 0
    MessageBox MB_OK|MB_ICONSTOP "$(uninstallFailed) ($R0)" /SD IDOK
    SetErrorLevel 2
    Quit
  \${EndIf}
  RMDir "$INSTDIR"
!macroend
`
  );
  config.nsis.include = include;
}
