import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

/** Toolchain discovery stays local to the trusted host, not the backend PATH. */
export function appweaveToolchainPath(): string {
  const paths = [dirname(process.execPath), process.env.PATH ?? ''];
  if (process.platform === 'win32') {
    const drive = (process.env.SystemRoot ?? 'C:\\Windows').slice(0, 2);
    const git = join(process.env.ProgramFiles ?? `${drive}\\Program Files`, 'Git', 'cmd');
    if (existsSync(join(git, 'git.exe'))) paths.push(git);
  }
  return paths.filter(Boolean).join(delimiter);
}
