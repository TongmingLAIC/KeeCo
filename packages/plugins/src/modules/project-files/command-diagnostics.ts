import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { truncateText } from '@keeco/contracts/utf8';
import type { ProjectCommandResult, ProjectExecutionRecord } from '@keeco/contracts';
import type { CodeSnapshot } from './local-files.js';

type Diagnostics = NonNullable<ProjectExecutionRecord['diagnostics']>;

// Process output is untrusted. Resolve hints only against the files already supplied
// to this command, never by probing the host or matching an arbitrary suffix.
function sourcePath(raw: string, cwd: string) {
  let path = raw;
  if (path.startsWith('file:///')) {
    try {
      path = decodeURIComponent(path.slice(7));
    } catch {
      return;
    }
  }
  if (path.startsWith('/')) {
    const sandbox = /^\/(?:workspace|(?:[^/]+\/)*keeco-native-snapshot-[\w-]+\/work)\//u.exec(path);
    if (!sandbox) return;
    path = path.slice(sandbox[0].length);
  } else if (cwd) path = cwd + '/' + path;
  return posix.normalize(path);
}

function location(line: string) {
  const python = /^File "([^"]+)", line (\d+)/u.exec(line);
  if (python) return python;
  // Node stack frames, test locations, TypeScript and common path:line:column reporters.
  const text = line.replace(/^(?:at (?:.*? \()?|test at |[❯>]+\s+|location:\s*['"]?)/u, '');
  return (
    /^([^:()]+)\((\d+),(\d+)\)/u.exec(text) ??
    /^((?:file:\/\/\/)?[^:]+):(\d+)(?::(\d+))?(?=$|[\s:)'"\]])/u.exec(text)
  );
}

export function commandDiagnostics(
  result: ProjectCommandResult,
  snapshot: CodeSnapshot,
  cwd: string
): Diagnostics | undefined {
  const kind = result.timedOut
    ? 'timeout'
    : result.canceled
      ? 'canceled'
      : result.signal
        ? 'signal'
        : result.exitCode !== 0
          ? 'command'
          : result.verifiedSourceDigest !== snapshot.digest
            ? 'unverified'
            : undefined;
  if (!kind) return;
  const versions = new Map(snapshot.files.map((file) => [file.path, file.version]));
  const locations: Diagnostics['locations'] = [];
  const excerpts = new Set<string>();
  const large = result.stderr.text.length + result.stdout.text.length > 2048;
  for (const stream of [result.stderr, result.stdout]) {
    for (const raw of stripVTControlCharacters(stream.text).split(/\r?\n/u)) {
      const text = raw.trim().slice(0, 1536);
      if (!text) continue;
      if (
        excerpts.size < 5 &&
        /(?:error\b|\b(?:expected|actual|failed|fail|not ok|cannot find|assertion)\b|!==|^✖)/iu.test(
          text
        )
      )
        excerpts.add(truncateText(text, 200));
      if (locations.length >= 5) continue;
      const match = location(text);
      if (!match) continue;
      const path = sourcePath(match[1]!, cwd);
      const version = path && versions.get(path);
      const line = Number(match[2]);
      const column = Number(match[3]);
      if (
        !path ||
        !version ||
        !Number.isSafeInteger(line) ||
        line < 1 ||
        locations.some((v) => v.path === path && v.line === line)
      )
        continue;
      locations.push({
        path,
        version,
        line,
        ...(Number.isSafeInteger(column) && column > 0 ? { column } : {})
      });
    }
  }
  const diagnostics: Diagnostics = {
    kind,
    locations,
    ...(large && excerpts.size ? { excerpts: [...excerpts] } : {})
  };
  if (kind === 'command' && result.exitCode !== null) {
    // A new sandbox and different test timings should not hide a repeated error.
    const messages = excerpts.size ? [...excerpts] : [result.stderr.text, result.stdout.text];
    const evidence = messages.map((text) =>
      stripVTControlCharacters(text)
        .replace(/keeco-native-snapshot-[\w-]+\/work\//gu, 'keeco-native-snapshot/work/')
        .replace(/\(\d+(?:\.\d+)?\s*ms\)$/gmu, '')
    );
    diagnostics.failureKey = createHash('sha256')
      .update(
        JSON.stringify([result.exitCode, locations.map(({ path, line }) => [path, line]), evidence])
      )
      .digest('base64url')
      .slice(0, 22);
  }
  return diagnostics;
}
