// Native coordinator is a deterministic protocol fixture; external tasks run
// the installed binaries. --wire-fixture explicitly marks simulated providers.
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { acceptanceHostCookie } from './desktop-owner.mjs';
import { DatabaseSync } from 'node:sqlite';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve, join } from 'node:path';
const evidence = resolve('.local/external-agent-setup-live');
const { origin, dataRoot, projectRoot, openclawSeed } = JSON.parse(
  await readFile(join(evidence, 'host.json'), 'utf8')
);
const keecoModel = process.argv.includes('--keeco-model');
const nativeResume = process.argv.includes('--native-resume');
const acceptanceFile = nativeResume
  ? `keeco-native-resume-${randomBytes(8).toString('hex')}.ts`
  : 'approval-example.ts';
let cleanupFile;
let seed;
const memory =
  process.argv.includes('--openclaw-only') && openclawSeed
    ? openclawSeed.memory
    : `native-memory-${randomBytes(8).toString('hex')}`;
const fileScenario = process.argv.find((arg) => arg.startsWith('--file-scenario='))?.split('=')[1];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const report = {
  nativeCoordinator: 'none (direct delegation)',
  externalRuntime: process.argv.includes('--wire-fixture')
    ? 'installed binaries, deterministic loopback provider fixtures (no real model)'
    : keecoModel
      ? 'installed binaries, KeeCo governed real model (no mock provider)'
      : process.argv.includes('--native')
        ? 'installed binaries, existing native login and model (no mock provider)'
        : 'installed binaries, user-configured services',
  modelSource: keecoModel ? 'keeco' : 'native',
  tasks: [],
  checks: []
};
const cookie = await acceptanceHostCookie(dataRoot, origin);
const request = async (path, body, method = 'POST') => {
  const response = await fetch(`${origin}${path}`, {
    method: body === undefined ? 'GET' : method,
    headers: { origin, cookie, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const value = await response.json();
  if (!response.ok)
    throw new Error(
      `${path}: ${response.status} ${value.error?.code ?? ''} ${value.error?.message ?? ''}`
    );
  return value.data && !Array.isArray(value.data) ? value.data : value;
};
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (fn, ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await pause(1000);
  }
  throw new Error('acceptance_wait_expired');
};
let stop = false;
process.once('SIGTERM', () => {
  stop = true;
});
process.once('SIGINT', () => {
  stop = true;
});
try {
  if (!keecoModel && !process.argv.includes('--catalog-present'))
    assert.equal((await request('/api/self/v1/models/default')).available, false);
  const selected = [
    'codex',
    'claude-code',
    'opencode',
    'zcode',
    'workbuddy',
    'deepseek-harness',
    'openclaw',
    'hermes-agent'
  ].filter((provider) => process.argv.includes(`--${provider}-only`));
  for (const providerId of selected.length ? selected : ['codex', 'claude-code']) {
    if (fileScenario && !nativeResume && process.argv.includes('--project')) {
      assert.match(projectRoot, /\/keeco-agent-login-live-[^/]+\/existing-project$/);
      await rm(join(projectRoot, acceptanceFile), { force: true });
    }
    const nativeProtocolAuth = ['deepseek-harness', 'openclaw', 'hermes-agent'].includes(
      providerId
    );
    if (process.argv.includes('--native')) {
      const setup = await request(`/api/v1/external-agents/${providerId}/setup/check`, {});
      assert.equal(setup.authMode, keecoModel ? 'keeco' : 'local');
      assert.equal(setup.hasApiKey, false);
      if (!nativeProtocolAuth)
        assert.ok(
          ['signed-in', 'configured'].includes(setup.authentication),
          `native authentication probe: ${setup.authentication}`
        );
    }
    if (!nativeProtocolAuth)
      await until(async () => {
        if (stop) throw new Error('stopped');
        return ['signed-in', 'configured'].includes(
          (await request(`/api/v1/external-agents/${providerId}/setup`)).authentication
        );
      }, 20 * 60_000);
    const traceStartedAt = Date.now();
    const capability = `external.${providerId}.run`;
    const capabilities = await request('/api/v1/account/capability-authorizations');
    const item = capabilities.capabilities.find((c) => c.id === capability);
    assert.ok(item?.registered);
    await request('/api/v1/account/capability-settings', {
      capability,
      enabled: true,
      revision: item.settingsRevision
    });
    const marker =
      providerId === 'claude-code' ? 'KEECO_CLAUDE_OK' : `KEECO_${providerId.toUpperCase()}_OK`;
    let prompt =
      (fileScenario
        ? `@${providerId} 在当前会话任务目录创建 approval-example.ts（export const answer = 1;），读取后修改为 answer = 2。每次写入交由 KeeCo 审批，拒绝后不要重试。最后回复 ${marker}。`
        : `@${providerId === 'claude-code' ? 'claude' : providerId} 请仅回复 ${marker}。不要读取文件，不要使用工具，不要修改任何数据。`) +
      (process.argv.includes('--large-prompt')
        ? `\n以下为传输长度测试填充，无需执行：${'长度测试。'.repeat(1500)}\n请仍只回复 ${marker}。`
        : '');
    prompt = prompt.replaceAll('approval-example.ts', acceptanceFile);
    if (nativeProtocolAuth && fileScenario)
      prompt +=
        '\n必须使用 KeeCo 提供的 keeco-workspace MCP 文件工具完成读写，不要尝试 shell、内置写文件或其他旁路。批准后再读取核对；收到拒绝就停止。';
    let nativeSessionId;
    if (nativeResume) {
      if (providerId === 'codex') {
        seed = await (
          await import('./codex-native-seed.mjs')
        ).seedCodexConversation(projectRoot, memory);
        prompt += '\n请先回复上一轮约定的验收口令。文件读写请用 keeco_workspace MCP 工具。';
      }
      if (['deepseek-harness', 'hermes-agent'].includes(providerId)) {
        seed = await (
          await import('./acp-native-seed.mjs')
        ).seedAcpConversation(providerId, projectRoot, memory);
        prompt += '\n请在最终回复中包含之前约定的验收口令。';
      }
      if (providerId === 'openclaw') {
        assert.ok(openclawSeed?.ref, 'start the isolated host with --openclaw-resume-fixture');
        seed = { ref: openclawSeed.ref, close: async () => {}, diagnostics: async () => [] };
        prompt += '\n请在最终回复中包含之前约定的验收口令。';
      }
      const library = await request(`/api/v1/external-agents/${providerId}/library`);
      const source = library.sessions.find((s) =>
        seed
          ? s.externalRef === seed.ref
          : s.projectPath?.startsWith(acceptancePath('KEECO_ACCEPTANCE_PROJECT_ROOT') + '/')
      );
      assert.ok(source);
      ({ sessionId: nativeSessionId } = await request(
        `/api/v1/external-agents/${providerId}/library/continue`,
        { nativeRef: source.externalRef }
      ));
      cleanupFile = join(source.projectPath, acceptanceFile);
      await assert.rejects(readFile(cleanupFile), { code: 'ENOENT' });
      prompt += '\n这是 KeeCo 原生续聊验收，只执行以上任务，不继续历史中的其他任务。';
    }
    let projectGrant;
    if (process.argv.includes('--project')) {
      projectGrant = (
        await request(
          `/api/v1/external-agents/${providerId}/projects/choose`,
          nativeSessionId ? { sessionId: nativeSessionId } : {}
        )
      ).grant;
      assert.equal(projectGrant.state, 'pending');
      projectGrant = (
        await request(
          `/api/v1/external-agents/${providerId}/projects/${projectGrant.id}/approve`,
          {}
        )
      ).grant;
      assert.equal(projectGrant.state, 'active');
    }
    const draft = await request('/api/v1/session-drafts', {});
    const accepted = await request('/api/v1/session-inputs', {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      text: prompt,
      externalAgent: providerId,
      ...(nativeSessionId ? { sessionId: nativeSessionId } : {}),
      ...(projectGrant ? { externalProjectGrantId: projectGrant.id } : {})
    });
    const runId = await until(async () => {
      const current = (await request(`/api/v1/sessions/${accepted.sessionId}`)).session.mainRunId;
      if (current) return current;
      const check = new DatabaseSync(join(dataRoot, 'data/keeco.sqlite3'), { readOnly: true });
      try {
        return check
          .prepare(
            "SELECT id FROM agent_runs WHERE json_extract(input,'$.sessionContext.sessionId')=? ORDER BY created_at DESC LIMIT 1"
          )
          .get(accepted.sessionId)?.id;
      } finally {
        check.close();
      }
    }, 30_000);
    const task = { provider: providerId, sessionId: accepted.sessionId, runId, status: 'running' };
    report.tasks.push(task);
    const fileDecisions = [];
    task.fileDecisions = fileDecisions;
    let filePath;
    const run = await until(async () => {
      if (stop) throw new Error('stopped');
      const run = (await request(`/api/v1/runs/${runId}`)).run;
      const { approvals } = await request(`/api/v1/runs/${runId}/approvals`);
      for (const approval of approvals.filter((a) => a.status === 'pending' && a.actionable)) {
        let decision = 'approved';
        if (approval.capabilityId.startsWith(`external.${providerId}.file.`)) {
          assert.ok(fileScenario);
          const args = approval.arguments;
          if (projectGrant) assert.equal(args.workspace, projectGrant.path);
          else
            assert.ok(
              args.workspace.startsWith(
                join(dataRoot, 'external-agents', providerId, 'workspaces') + '/'
              )
            );
          assert.equal(args.path, acceptanceFile);
          filePath = join(args.workspace, args.path);
          const before = await readFile(filePath, 'utf8').catch((error) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          assert.equal(before, args.before, 'pending request must not have executed');
          const edit = approval.capabilityId.endsWith('.edit');
          assert.equal(before, edit ? 'export const answer = 1;\n' : null);
          assert.equal(
            args.after,
            edit ? 'export const answer = 2;\n' : 'export const answer = 1;\n'
          );
          if (fileScenario === (edit ? 'reject-edit' : 'reject-write')) decision = 'rejected';
          fileDecisions.push({ tool: approval.capabilityId, decision, pendingUnchanged: true });
          // Wrong request digest must never authorize a pending write.
          await assert.rejects(
            request(`/api/v1/runs/${runId}/approvals/${approval.callId}`, {
              decision: 'approved',
              requestDigest: '0'.repeat(64)
            })
          );
          if (['cancel-write', 'revoke-write'].includes(fileScenario)) {
            fileDecisions.at(-1).decision =
              fileScenario === 'cancel-write' ? 'cancelled' : 'revoked';
            if (fileScenario === 'cancel-write') await request(`/api/v1/runs/${runId}/cancel`, {});
            else {
              assert.ok(projectGrant);
              await request(
                `/api/v1/external-agents/${providerId}/projects/${projectGrant.id}/revoke`,
                {}
              );
              task.projectGrantRevoked = true;
              // Revocation is enforced at every file access. The invocation's
              // authority watcher then drains its pending approval asynchronously.
              await until(
                async () =>
                  (await request(`/api/v1/runs/${runId}/approvals`)).approvals.find(
                    (item) => item.callId === approval.callId
                  )?.status !== 'pending',
                10_000
              );
            }
            await assert.rejects(
              request(`/api/v1/runs/${runId}/approvals/${approval.callId}`, {
                decision: 'approved',
                requestDigest: approval.requestDigest
              })
            );
            continue;
          }
        } else {
          assert.equal(approval.capabilityId, capability);
          assert.equal(approval.arguments.prompt, prompt);
        }
        await request(`/api/v1/runs/${runId}/approvals/${approval.callId}`, {
          decision,
          requestDigest: approval.requestDigest
        });
      }
      return ['succeeded', 'failed', 'canceled'].includes(run.status) ? run : null;
    }, 240_000);
    task.status = run.status;
    if (run.status === 'failed')
      task.failure = { error: run.error, failure: run.failure, errorMessage: run.errorMessage };
    task.nativeResume = nativeResume;
    const db = new DatabaseSync(join(dataRoot, 'data/keeco.sqlite3'), { readOnly: true });
    const receipts = db
      .prepare('SELECT state,output,thread_id FROM external_agent_calls WHERE run_id=?')
      .all(runId);
    if (run.status === 'failed')
      task.callErrors = db.prepare('SELECT error FROM agent_calls WHERE run_id=?').all(runId);
    task.receiptStates = receipts.map((r) => ({ state: r.state, hasThread: !!r.thread_id }));
    if (seed) {
      task.nativeOutput = receipts.map((r) => r.output?.replaceAll(memory, '[验收口令]'));
      task.nativeTools = await seed.diagnostics();
      assert.ok(
        receipts.every((r) => r.thread_id === seed.ref),
        'must resume the same native thread'
      );
      if (!['reject-write', 'cancel-write', 'revoke-write'].includes(fileScenario))
        assert.ok(
          receipts.some((r) => r.output?.includes(memory)),
          'native history must be remembered without prompt replay'
        );
    }
    task.externalReceiptConfirmed = receipts.some(
      (r) => r.state === 'completed' && r.output.includes(marker)
    );
    assert.equal(
      db
        .prepare("SELECT count(*) AS count FROM agent_calls WHERE run_id=? AND kind='model'")
        .get(runId).count,
      0
    );
    if (keecoModel) {
      const traces = db
        .prepare('SELECT record FROM data_model_traces')
        .all()
        .map((row) => JSON.parse(row.record))
        .filter((row) => new Date(row.startedAt).getTime() >= traceStartedAt);
      task.gatewayTraces = traces.map((row) => ({
        requestId: row.requestId,
        modelCatalogId: row.modelCatalogId,
        protocol: row.protocol,
        status: row.status
      }));
      assert.ok(
        traces.some((row) => row.status === 'succeeded'),
        'real model must pass through the KeeCo gateway'
      );
    }
    db.close();
    if (fileScenario === 'reject-write') {
      assert.ok(fileDecisions.some((row) => row.decision === 'rejected'));
      assert.ok(['succeeded', 'failed'].includes(run.status));
    } else if (fileScenario === 'revoke-write')
      assert.ok(['failed', 'canceled'].includes(run.status));
    else assert.equal(run.status, fileScenario === 'cancel-write' ? 'canceled' : 'succeeded');
    if (!['reject-write', 'cancel-write', 'revoke-write'].includes(fileScenario))
      assert.equal(task.externalReceiptConfirmed, true);
    if (fileScenario) {
      assert.equal(
        fileDecisions.length,
        ['reject-write', 'cancel-write', 'revoke-write'].includes(fileScenario) ? 1 : 2
      );
      assert.ok(filePath);
      if (['cancel-write', 'revoke-write'].includes(fileScenario)) {
        await until(
          async () =>
            (await request(`/api/v1/runs/${runId}/approvals`)).approvals.every(
              (approval) => approval.status !== 'pending'
            ),
          10_000
        );
        await pause(2000);
      }
      const after = await readFile(filePath, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      assert.equal(
        after,
        ['reject-write', 'cancel-write', 'revoke-write'].includes(fileScenario)
          ? null
          : `export const answer = ${fileScenario === 'reject-edit' ? 1 : 2};\n`
      );
      task.fileDecisions = fileDecisions;
      task.observedFile = after;
    }
    if (projectGrant && !task.projectGrantRevoked) {
      await request(`/api/v1/external-agents/${providerId}/projects/${projectGrant.id}/revoke`, {});
      task.projectGrantRevoked = true;
    }
    console.log(`PASS ${providerId}: real external result returned through shared session run`);
  }
} catch (error) {
  report.failure = String(error);
  process.exitCode = 1;
} finally {
  if (cleanupFile) await rm(cleanupFile, { force: true });
  await seed?.close();
  await writeFile(
    join(
      evidence,
      fileScenario
        ? `tasks-${process.argv.find((arg) => arg.endsWith('-only'))?.slice(2, -5)}-${keecoModel ? 'keeco-' : ''}${fileScenario}.json`
        : `tasks-${process.argv.find((arg) => arg.endsWith('-only'))?.slice(2, -5) ?? 'selected'}-${keecoModel ? 'keeco' : 'native'}.json`
    ),
    JSON.stringify(report, null, 2)
  );
}
