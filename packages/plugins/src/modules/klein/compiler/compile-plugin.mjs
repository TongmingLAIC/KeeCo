import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
export async function analyzeProject({ source, compiler, python, path, options, signal }) {
  return new Promise((done, fail) => {
    const child = execFile(
      python,
      [join(here, 'engine/extract.py')],
      {
        timeout: 180000,
        signal,
        maxBuffer: 8 * 1024 * 1024,
        env: { PATH: path ?? process.env.PATH ?? '', PYTHONDONTWRITEBYTECODE: '1' }
      },
      (error, stdout) => {
        if (error) return fail(error);
        try {
          done(JSON.parse(stdout));
        } catch (cause) {
          fail(cause);
        }
      }
    );
    child.stdin.end(JSON.stringify({ source, compiler, options }) + '\n');
  });
}

export async function packageFiles(root) {
  const files = [];
  let bytes = 0;
  async function visit(path, prefix = '', depth = 0) {
    if (depth > 32) throw Error('包嵌套层数超限');
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const name = prefix + entry.name,
        location = join(path, entry.name);
      if (entry.isSymbolicLink()) throw Error('拒绝包中的符号链接');
      if (entry.isDirectory()) await visit(location, name + '/', depth + 1);
      else if (entry.isFile()) {
        const data = await readFile(location);
        bytes += data.length;
        if (bytes > 64 * 1024 * 1024 || files.length >= 4096) throw Error('包大小超过限制');
        files.push({ path: name, contentBase64: data.toString('base64') });
      } else throw Error('包只能包含普通文件');
    }
  }
  await visit(root);
  return files;
}
