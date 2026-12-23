import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { codingScenarios, runCodingAcceptance } from '../scripts/acceptance/coding-real-model.js';
import { manifestBoundaryProbe as probe } from '../scripts/acceptance/coding-manifest-scenario.js';
import { manifestSolution } from './fixtures/coding-manifest-solution.js';
import {
  discussionMarker,
  discussionText,
  documentText,
  mixedCodingObjective
} from '../scripts/acceptance/coding-session-prelude.js';
import { withoutToolReceipt } from './helpers/native-peer-tool.js';

// Deterministic engineering checks of the verifier, explicitly NOT model quality.
it.each([
  'correct',
  'compaction',
  'compaction-failed',
  'hardcoded',
  'cancel',
  'manifest-correct',
  'manifest-partial',
  'mixed',
  'mixed-lost-context',
  'review-then-diff',
  'snapshot-git-recovery',
  'goal-objective-retry',
  'metadata-only',
  'stale-diff'
] as const)(
  'checks %s outcomes without counting fixtures as real models',
  async (mode) => {
    const evidence = await mkdtemp(join(tmpdir(), 'keeco-coding-verifier-'));
    const scenarioId = mode.startsWith('manifest-') ? 'manifest' : 'ranges';
    const scenario = codingScenarios[scenarioId];
    const versions: Record<string, number> = {};
    let step = 0,
      wireError: unknown;
    const mixed = mode.startsWith('mixed');
    let officeStep = 0,
      inspectStep = 0,
      deliveryReviews = 0;
    let officeVersion: { documentId: string; version: number; digest: string } | undefined;
    let sourceCalls: string[] = [];
    let baselineCall: string | undefined;
    let requestedReview = false;
    let requestedSnapshotGit = false;
    let planned = false,
      incompleteAttempt = false;
    let submittedShortGoal = false;
    const retryPatch = mode === 'metadata-only' || mode === 'stale-diff';
    let patchStep = 0;
    let behaviorStep = 0;
    let nextPatchRead: Record<string, unknown> | undefined;
    const calls: { tools: boolean; status: string; tokens: number | null }[] = [];
    const changed =
      mode === 'hardcoded'
        ? 'export function mergeRanges(input) { return input.length === 2 ? [[1,5]] : [[1,5],[6,8]]; }\n'
        : `export function mergeRanges(input) {
  const result=[];
  for(const [start,end] of [...input].sort((a,b)=>a[0]-b[0])) {
    const last=result.at(-1);
    if(last && start<=last[1]) last[1]=Math.max(last[1],end);
    else result.push([start,end]);
  }
  return result;
}\n`;
    const stopped = new AbortController();
    const hiddenSegment = "entry.path.split('/').some(part => part.startsWith('.'))";
    const hiddenRoot = "entry.path.startsWith('.')";
    const implementations: Record<string, string> =
      scenarioId === 'ranges'
        ? { 'ranges.mjs': changed }
        : {
            ...manifestSolution,
            'src/manifest.mjs': manifestSolution['src/manifest.mjs']!.replace(
              hiddenSegment,
              hiddenRoot
            )
          };
    const paths = scenario.mutablePaths;
    const indexStep = 4 + 3 * paths.length;
    const wire = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString());
        expect(req.headers.authorization).toBe('Bearer fixture-only');
        if (!body.stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                { message: { role: 'assistant', content: '范围合并' }, finish_reason: 'stop' }
              ]
            })
          );
          return;
        }
        calls.push({ tools: true, status: 'succeeded', tokens: 10 });
        const emitText = (content: string) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
          );
        };
        const emitPrelude = (
          operation?: [string, object],
          callId = `mixed-${officeStep}-${inspectStep}`
        ) => {
          if (operation)
            expect(
              body.tools.map((t: { function: { name: string } }) => t.function.name)
            ).toContain(operation[0].replaceAll('.', '_'));
          const delta = operation
            ? {
                tool_calls: [
                  {
                    index: 0,
                    id: callId,
                    type: 'function',
                    function: {
                      name: operation[0].replaceAll('.', '_'),
                      arguments: JSON.stringify(operation[1])
                    }
                  }
                ]
              }
            : { content: `已保留需求 ${discussionMarker}。` };
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: operation ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`
          );
        };
        if (
          body.messages.some(
            (message: { role: string; content?: string }) =>
              message.role === 'system' &&
              message.content?.includes('Check the documents a finished task is about to hand over')
          )
        ) {
          calls.at(-1)!.tools = false;
          deliveryReviews++;
          emitText('{"choice":"accept","reason":""}');
          return;
        }
        if (mixed && !officeStep && !JSON.stringify(body.messages).includes(documentText)) {
          expect(JSON.stringify(body.messages)).toContain(discussionText);
          emitPrelude();
          return;
        }
        if (mixed && officeStep < 4) {
          expect(JSON.stringify(body.messages)).toContain(discussionMarker);
          const lastTool = body.messages.filter((m: { role: string }) => m.role === 'tool').at(-1);
          const findVersion = (value: unknown): typeof officeVersion => {
            if (typeof value === 'string') {
              try {
                return findVersion(JSON.parse(value));
              } catch {
                return;
              }
            }
            if (!value || typeof value !== 'object') return;
            const row = value as Record<string, unknown>;
            if (
              typeof row.documentId === 'string' &&
              typeof row.version === 'number' &&
              typeof row.digest === 'string'
            )
              return row as NonNullable<typeof officeVersion>;
            return Object.values(row).map(findVersion).find(Boolean);
          };
          if (officeStep >= 2) {
            officeVersion = findVersion(withoutToolReceipt(lastTool.content));
            expect(officeVersion?.version).toBe(officeStep - 1);
          }
          const operations: ([string, object] | undefined)[] = [
            ['tools.load', { names: ['office.use'] }],
            [
              'office.use',
              { operation: 'create', arguments: { title: '区间合并需求.txt', format: 'text' } }
            ],
            [
              'office.use',
              {
                operation: 'transact',
                arguments: {
                  documentId: officeVersion?.documentId,
                  baseVersion: officeVersion?.version,
                  baseDigest: officeVersion?.digest,
                  commands: [
                    {
                      type: 'patchSourceRange',
                      startCharacter: 0,
                      endCharacter: 1,
                      expectedText: '\n',
                      replacement:
                        mode === 'mixed-lost-context' ? 'ranges.mjs\n' : `${discussionText}\n`
                    }
                  ]
                }
              }
            ],
            undefined
          ];
          emitPrelude(operations[officeStep++]);
          return;
        }
        if (mixed && inspectStep < 2) {
          expect(officeVersion?.version).toBe(2);
          const operations: [string, object][] = [
            ['tools.load', { names: ['office.use'] }],
            [
              'office.use',
              { operation: 'inspect', arguments: { documentId: officeVersion!.documentId } }
            ]
          ];
          emitPrelude(operations[inspectStep++]);
          return;
        }
        const summarizing = body.messages.some(
          (message: { role: string; content?: string }) =>
            message.role === 'system' && message.content?.includes('运行记录压缩器')
        );
        if (summarizing) {
          calls.at(-1)!.tools = false;
          if (mode === 'compaction-failed') {
            calls.at(-1)!.status = 'failed';
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: { type: 'invalid_request_error', message: 'Fixture summary failure' }
              })
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '正在按原约束修复 ranges.mjs；保留原测试，检查实际回执后再完成。' }, finish_reason: null }] })}\n\n` +
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`
          );
          return;
        }
        if (mode === 'cancel') {
          stopped.abort();
          res.writeHead(503).end();
          return;
        }
        const last = body.messages
          .filter((message: { role: string }) => message.role === 'tool')
          .at(-1);
        if (mode === 'manifest-correct' && step === 1 && !planned) {
          planned = true;
          emitPrelude(
            [
              'agent.plan',
              {
                steps: [
                  {
                    text: '联动修复清单生成逻辑并验证结果',
                    status: 'in_progress',
                    editPaths: paths
                  }
                ]
              }
            ],
            'initial-plan'
          );
          return;
        }
        if (mode === 'manifest-correct' && step === 3 + paths.length) {
          if (!incompleteAttempt) {
            incompleteAttempt = true;
            expect(JSON.stringify(body.messages)).toContain(
              `Planned saves with receipts in this run: 1/${paths.length}`
            );
            emitPrelude(
              [
                'agent.finish',
                { status: 'completed', completedStepIndexes: [0], summary: '已完成。' }
              ],
              'premature-finish'
            );
            return;
          }
          expect(last.content).toContain('No confirmed save for planned files');
          expect(last.content).toContain(paths[1]);
        }
        if (mode === 'manifest-correct' && step === 3 + 2 * paths.length) {
          const path = 'src/manifest.mjs';
          const receipt = () => JSON.parse(withoutToolReceipt(last.content));
          switch (behaviorStep++) {
            case 0:
              expect(receipt().result.exitCode).toBe(0);
              expect(receipt().executionContext.note).toContain('verifyBehavior');
              return emitPrelude(['project.process.run', probe], 'probe');
            case 1:
              expect(receipt().result.exitCode).toBe(1);
              return emitPrelude(
                [
                  'agent.finish',
                  { status: 'completed', completedStepIndexes: [0], summary: '公开测试通过。' }
                ],
                'probe-finish'
              );
            case 2:
              expect(last.content).toContain('No passing test receipt');
              return emitPrelude(['workspace.files.read', { path }], 'reread');
            case 3:
              return emitPrelude(
                [
                  'workspace.files.edit',
                  {
                    path,
                    expectedVersion: receipt().file.version,
                    oldString: hiddenRoot,
                    newString: hiddenSegment
                  }
                ],
                'fix-hidden'
              );
            case 4:
              expect(receipt().replacements).toBe(1);
              return emitPrelude(['project.process.run', probe], 'retry-probe');
            case 5:
              expect(receipt().retry).toMatchObject({ outcome: 'passed', inputsChanged: true });
              return emitPrelude(
                ['project.process.run', { command: scenario.testCommand, timeoutMs: 10000 }],
                'retest'
              );
            case 6:
              expect(receipt().result.exitCode).toBe(0);
          }
        }
        if (mode === 'correct' && step === 3) {
          const { nextReads } = JSON.parse(withoutToolReceipt(last.content)).executionContext;
          expect(nextReads).toHaveLength(1);
          expect(nextReads[0].arguments.path).toBe('ranges.test.mjs');
        }
        if (mode === 'snapshot-git-recovery' && step === 5) {
          if (!requestedSnapshotGit) {
            requestedSnapshotGit = true;
            emitPrelude(['project.process.run', { command: ['git', 'diff'], timeoutMs: 10000 }]);
            return;
          }
          const receipt = JSON.parse(withoutToolReceipt(last.content));
          expect(receipt.status).toBe('completed');
          expect(receipt.result.exitCode).not.toBe(0);
          expect(receipt.result.stderr.text).toBeTruthy();
          expect(receipt.executionContext).toMatchObject({
            kind: 'source-snapshot',
            gitMetadataIncluded: false,
            writesPersisted: false
          });
          const next = receipt.executionContext.nextReads.find(
            (read: { arguments: { staged: boolean } }) => !read.arguments.staged
          );
          expect(next.tool).toBe('git.diff');
          nextPatchRead = next.arguments;
        }
        if (mode === 'review-then-diff' && step === 5) {
          if (!requestedReview) {
            requestedReview = true;
            emitPrelude(['git.review', { view: 'index' }]);
            return;
          }
          const review = JSON.parse(withoutToolReceipt(last.content));
          expect(review).toMatchObject({ reviewScope: 'metadata', patchIncluded: false });
          expect(review).not.toHaveProperty('patch');
          const next = review.nextReads.find(
            (read: { arguments: { staged: boolean } }) => !read.arguments.staged
          );
          expect(next.tool).toBe('git.diff');
          nextPatchRead = next.arguments;
        }
        if (step >= 2 && step < 2 + paths.length)
          versions[paths[step - 2]!] = JSON.parse(withoutToolReceipt(last.content)).file.version;
        if (step === indexStep)
          sourceCalls = JSON.parse(withoutToolReceipt(last.content))
            .calls.filter(
              (entry: { tool: string; goalEvidenceEligible: boolean }) =>
                entry.goalEvidenceEligible &&
                [
                  'project.process.run',
                  mode === 'metadata-only' ? 'git.review' : 'git.diff'
                ].includes(entry.tool)
            )
            .map((entry: { callId: string }) => entry.callId);
        if (step === indexStep) {
          if (mode === 'manifest-correct') sourceCalls = sourceCalls.slice(0, paths.length + 2);
          expect(sourceCalls).toHaveLength((mode === 'manifest-correct' ? 2 : 1) + paths.length);
          // The index is newest first. The baseline test predates any later
          // failed Git command; do not relabel that failure as the baseline.
          baselineCall = JSON.parse(withoutToolReceipt(last.content)).calls.findLast(
            (entry: {
              tool: string;
              goalEvidenceEligible: boolean;
              goalObservationEligible: boolean;
            }) =>
              entry.tool === 'project.process.run' &&
              !entry.goalEvidenceEligible &&
              entry.goalObservationEligible
          )?.callId;
          expect(baselineCall).toBeTruthy();
        }
        if (retryPatch && step === indexStep + 1 && patchStep > 0) {
          if (patchStep === 1) {
            expect(last.content).toContain('Git verification needs a complete git.diff');
            patchStep++;
            emitPrelude(['git.diff', { path: paths[0] }], 'inspect-patch');
            return;
          }
          if (patchStep === 2) {
            expect(JSON.parse(withoutToolReceipt(last.content)).patch).toContain('mergeRanges');
            patchStep++;
            emitPrelude(['agent.result', { part: 'index' }], 'inspect-receipts');
            return;
          }
          const index = JSON.parse(withoutToolReceipt(last.content)).calls;
          sourceCalls = ['project.process.run', 'git.diff'].map(
            (tool) =>
              index.find(
                (entry: { tool: string; goalEvidenceEligible: boolean }) =>
                  entry.tool === tool && entry.goalEvidenceEligible
              ).callId
          );
        }
        const operations = [
          [
            'tools.load',
            {
              names: [
                'workspace.files.read',
                'workspace.files.edit',
                'project.process.run',
                'git.diff',
                'git.review',
                'agent.result',
                'agent.plan',
                'agent.finish'
              ]
            }
          ],
          ...paths.map((path) => ['workspace.files.read', { path }] as const),
          ['project.process.run', { command: scenario.testCommand, timeoutMs: 10000 }],
          ...paths.map(
            (path) =>
              [
                'workspace.files.edit',
                {
                  path,
                  expectedVersion: versions[path],
                  oldString: scenario.files[path],
                  newString: implementations[path]
                }
              ] as const
          ),
          ['project.process.run', { command: scenario.testCommand, timeoutMs: 10000 }],
          ...paths.map((path) =>
            mode === 'metadata-only'
              ? (['git.review', { view: 'index' }] as const)
              : (['git.diff', nextPatchRead ?? { path }] as const)
          ),
          ['agent.result', { part: 'index' }],
          [
            'agent.plan',
            {
              steps: [
                {
                  text: '交付已验收结果',
                  status: 'in_progress',
                  ...(mode === 'manifest-correct' ? { editPaths: paths } : {})
                }
              ]
            }
          ],
          [
            'agent.finish',
            {
              status: 'completed',
              completedStepIndexes: [0],
              summary: '已修复并核对测试和差异。',
              goalCompletion: {
                objective: mixed
                  ? mixedCodingObjective(officeVersion!.documentId)
                  : scenario.objective,
                summary: '代码修改与公开测试完成。',
                criteria: [
                  { requirement: '已复现原故障', purpose: 'observation', callIds: [baselineCall!] },
                  { requirement: '公开测试与最终差异已核验', callIds: sourceCalls }
                ]
              }
            }
          ]
        ] as const;
        const ordered: (readonly [string, unknown])[] = [...operations];
        if (retryPatch && step === indexStep + 1 && patchStep === 0) {
          patchStep++;
          emitPrelude(['agent.finish', operations.at(-1)![1]], 'premature-git');
          return;
        }
        if (mode === 'stale-diff') {
          // Observe the real, empty initial diff, then edit. A tool name alone
          // must not prove that the final code changes were actually read.
          const diff = ordered.splice(5, 1)[0]!;
          ordered.splice(3, 0, diff);
        }
        if (mode === 'goal-objective-retry' && step === indexStep + 1) {
          if (!submittedShortGoal) {
            submittedShortGoal = true;
            const finish = ordered[step]![1] as { goalCompletion: object };
            emitPrelude([
              'agent.finish',
              {
                ...finish,
                goalCompletion: { ...finish.goalCompletion, objective: 'Fix ranges' }
              }
            ]);
            return;
          }
          expect(last.content).toContain('goal_completion_objective_mismatch');
          expect(last.content).toContain(JSON.stringify(scenario.objective));
        }
        const operation = ordered[step++];
        expect(operation, 'a successful finalization must end inference').toBeDefined();
        if (operation)
          expect(
            body.tools.map((tool: { function: { name: string } }) => tool.function.name)
          ).toContain(operation[0].replaceAll('.', '_'));
        const delta = operation
          ? {
              role: 'assistant',
              ...(mode.startsWith('compaction') && step === 1
                ? { content: 'Fixture inspection context; preserve original tests. '.repeat(1000) }
                : {}),
              tool_calls: [
                {
                  index: 0,
                  id: `verify-${step}`,
                  type: 'function',
                  function: {
                    name: operation[0].replaceAll('.', '_'),
                    arguments: JSON.stringify(operation[1])
                  }
                }
              ]
            }
          : { role: 'assistant', content: '已完成。' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: operation ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`
        );
      } catch (error) {
        wireError = error;
        res.writeHead(500).end('fixture failed');
      }
    });
    await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
    try {
      const report = await runCodingAcceptance(
        {
          baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
          apiKey: 'fixture-only',
          model: {
            id: 'fixture',
            name: 'Fixture',
            modelId: 'fixture',
            source: { id: 'fixture', name: 'Fixture', kind: 'test' },
            contextLength: 100000
          },
          calls
        },
        {
          evidence,
          provenance: 'protocol-fixture',
          ...(mode === 'correct' ? { maxWakes: 1 } : {}),
          // A Goal following an ordinary turn may wait for the normal 30s
          // busy-session retry; do not shorten the product scheduler here.
          timeoutMs: mixed ? 60000 : mode === 'manifest-correct' ? 40000 : 20000,
          signal: stopped.signal,
          compactContext: mode.startsWith('compaction'),
          scenario: scenarioId,
          mixedSession: mixed,
          preludeTurnTimeoutMs: 20000
        }
      );
      expect(wireError).toBeUndefined();
      expect(report.realModel).toBe(false);
      expect(report.cleaned, JSON.stringify(report)).toBe(true);
      if (mode !== 'cancel' && mode !== 'mixed-lost-context')
        expect(step, JSON.stringify(report)).toBe(6 + 3 * paths.length);
      expect(report.passed, JSON.stringify(report)).toBe(
        [
          'correct',
          'compaction',
          'manifest-correct',
          'mixed',
          'review-then-diff',
          'snapshot-git-recovery',
          'metadata-only',
          'stale-diff',
          'goal-objective-retry'
        ].includes(mode)
      );
      expect(report.scenario).toBe(scenarioId);
      if (mode === 'goal-objective-retry' || retryPatch || mode === 'manifest-correct') {
        expect(
          report.tools.filter((tool) => tool.name === 'agent.finish').map((tool) => tool.outcome)
        ).toEqual(
          mode === 'manifest-correct' ? ['failed', 'failed', 'succeeded'] : ['failed', 'succeeded']
        );
        expect(report.executions).toHaveLength(mode === 'manifest-correct' ? 5 : 2);
      }
      expect(deliveryReviews).toBe(mixed ? 1 : 0);
      if (mixed) {
        expect(report.stages).toHaveLength(2);
        expect(new Set(report.stages.map((stage) => stage.sessionId)).size).toBe(1);
        expect(report.stages.every((stage) => stage.status === 'succeeded')).toBe(true);
      }
      if (mode === 'mixed-lost-context') {
        expect(report.failure).toBe(
          'Office retained previous-turn marker and implementation constraint'
        );
        expect(report.goalStatus).toBeNull();
        expect(step).toBe(0);
      }
      if (mode === 'compaction') {
        expect(report.compactions.some((entry) => entry.consumedBySuccessfulModel)).toBe(true);
        expect(report.compactionAttempts).toContainEqual(
          expect.objectContaining({
            runId: expect.any(String),
            sequence: expect.any(Number),
            metrics: expect.objectContaining({
              reason: 'committed',
              replacementBytes: expect.any(Number)
            })
          })
        );
        expect(calls.some((entry) => !entry.tools)).toBe(true);
      }
      if (mode === 'compaction-failed') {
        expect(report.goalStatus).toBe('complete');
        expect(report.compactions).toEqual([]);
        expect(report.compactionAttempts).toContainEqual(
          expect.objectContaining({
            metrics: expect.objectContaining({ reason: 'provider_failure', replacementBytes: null })
          })
        );
        expect(report.failure).toBe(
          'persisted compaction was consumed by a successful task inference'
        );
      }
      expect(JSON.parse(await readFile(join(evidence, 'report.json'), 'utf8')).cleaned).toBe(true);
      if (mode === 'hardcoded' || mode === 'manifest-partial') {
        expect(report.goalStatus).toBe('complete');
        expect(
          report.checks.find(
            (check) => check.name === 'tests first failed then passed on current source'
          )?.passed
        ).toBe(true);
        expect(report.failure).toBe('independent held-out checks passed inside sandbox');
        expect(report.independentExitCode).not.toBe(0);
      }
      if (mode === 'correct' || mode === 'manifest-correct') {
        expect(report.independentExitCode).toBe(0);
        expect(Object.keys(report.sourceDigests).sort()).toEqual([...paths].sort());
      }
    } finally {
      wire.closeAllConnections();
      await new Promise<void>((done) => wire.close(() => done()));
      await rm(evidence, { recursive: true, force: true });
    }
  },
  // The mixed-session verifier has its own 60s Goal deadline, after host
  // startup and ordinary turns. Leave time for those phases and cleanup.
  120_000
);
