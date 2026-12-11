import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectExecutionRecord } from '@keeco/contracts';

/** Assertions live outside the selected checkout. Only the user-facing symptom is submitted. */
export async function verifySelfCoding(input: {
  repository: string;
  evidence: string;
  executions: ProjectExecutionRecord[];
  tools: string[];
  reply: string;
  run(command: string[]): Promise<ProjectExecutionRecord>;
}) {
  const { repository, evidence } = input;
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' });
  const path = 'packages/plugins/src/modules/knowledge/client/knowledgePresentation.ts';
  const original = git('show', 'HEAD:' + path);
  const changed = await readFile(join(repository, path), 'utf8');
  assert.notEqual(changed, original);
  assert(input.tools.includes('workspace.files.read'));
  assert(
    input.tools.includes('workspace.files.edit') || input.tools.includes('workspace.files.write')
  );
  assert(input.tools.includes('git.diff'), 'model must inspect the real working-tree diff');
  const sourceDiff = git('diff', 'HEAD', '--', path);
  assert(
    input.reply.includes('+++ b/' + path) &&
      sourceDiff.split('\n').some((line) => line.startsWith('@@ ') && input.reply.includes(line)),
    'the Session reply must show a hunk from the delivered diff'
  );
  const passed = input.executions.find(
    (record) =>
      record.sourceCurrent &&
      record.result?.exitCode === 0 &&
      record.result.verifiedSourceDigest === record.sourceDigest &&
      record.command[0] === 'node' &&
      record.command.includes('--test')
  );
  assert(passed, 'missing passing model test on the delivered source');
  assert(
    input.executions.some(
      (record) =>
        record.result?.exitCode === 1 &&
        record.completedAt !== null &&
        record.completedAt <= passed.startedAt &&
        JSON.stringify(record.command) === JSON.stringify(passed.command)
    ),
    'missing red test before the fix'
  );
  const independent = [
    'node',
    '--input-type=module',
    '-e',
    `import assert from 'node:assert/strict'; import {documentTypeLabel as label} from './${path}';
    assert.equal(label('TEXT/MARKDOWN; charset=us-ascii'), 'Markdown');
    assert.equal(label('text/plain; charset=UTF-8'), 'TXT');
    assert.equal(label('application/x-unknown; version=1'), 'application/x-unknown; version=1');`
  ];
  const verified = await input.run(independent);
  assert.equal(verified.result?.exitCode, 0, verified.result?.stderr.text ?? verified.error);
  assert.equal(verified.sourceDigest, passed.sourceDigest);
  try {
    await writeFile(join(repository, path), original);
    assert.equal(
      (await input.run(passed.command)).result?.exitCode,
      1,
      'test must detect the original issue'
    );
  } finally {
    await writeFile(join(repository, path), changed);
  }
  // Include newly created regression tests in the exported patch after the model finishes.
  const added = git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
  if (added.length) git('add', '--intent-to-add', '--', ...added);
  await writeFile(join(evidence, 'fix.patch'), git('diff', '--binary', 'HEAD'), { mode: 0o600 });
  return passed.sourceDigest;
}
