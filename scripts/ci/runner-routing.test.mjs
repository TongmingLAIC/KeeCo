import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';

const {
  on: triggers,
  jobs: { scope }
} = parse(readFileSync(new URL('../../.github/workflows/verify.yml', import.meta.url), 'utf8'));
const step = scope.steps[0];
const approval = {
  user: { type: 'User', login: 'reviewer' },
  state: 'APPROVED',
  commit_id: 'current'
};

function route({
  enabled = 'true',
  wait = 60,
  eventName = 'pull_request',
  ref = 'refs/heads/main',
  association = 'COLLABORATOR',
  actor = 'author',
  fork = false,
  headRepo = { id: fork ? 2 : 1, fork },
  trusted = '',
  permission = 'write',
  reviewer = 'write',
  reviews = [],
  head = 'current',
  online = true
} = {}) {
  const job = {
    name: 'scope',
    status: 'in_progress',
    labels: ['ubuntu-latest'],
    created_at: new Date(0).toISOString(),
    started_at: new Date(wait * 1000).toISOString()
  };
  const context = {
    eventName,
    ref,
    actor,
    runId: 100,
    repo: { owner: 'TongmingLAIC', repo: 'KeeCo' },
    payload: {
      repository: { id: 1 },
      pull_request: {
        number: 7,
        author_association: association,
        user: { type: 'User', login: 'author' },
        head: { sha: 'current', repo: headRepo }
      }
    }
  };
  const github = {
    rest: {
      actions: {
        listJobsForWorkflowRunAttempt: ({ run_id, attempt_number }) => {
          assert.equal(run_id, 100);
          assert.equal(attempt_number, 2);
          if (!online) throw Error('API unavailable');
          return { data: { jobs: [job] } };
        }
      },
      repos: {
        getCollaboratorPermissionLevel: ({ username }) => ({
          data: { permission: username === 'author' ? permission : reviewer }
        })
      },
      pulls: { get: () => ({ data: { head: { sha: head }, state: 'open' } }), listReviews() {} }
    },
    paginate: () => reviews
  };
  return runInNewContext('(async () => {' + step.with.script + '})()', {
    context,
    github,
    core: { info() {} },
    process: {
      env: { ENABLE_OVERFLOW: enabled, GITHUB_RUN_ATTEMPT: '2', TRUSTED_MEMBERS: trusted }
    }
  });
}

test('the current hosted gate measures queue time before checkout and defaults to hosted', async () => {
  assert.equal(step.id, 'overflow');
  assert.equal(step.if, "github.repository == 'TongmingLAIC/KeeCo'");
  assert.equal(step['continue-on-error'], true);
  assert.equal(step.env.ENABLE_OVERFLOW, '${{ vars.HYGON_OVERFLOW }}');
  assert.equal(
    scope.outputs['build-runner'],
    "${{ steps.overflow.outcome == 'success' && steps.overflow.outputs.result == 'true' && 'keeco-hygon' || 'ubuntu-latest' }}"
  );
  assert.equal(
    scope.outputs['backend-runner'],
    "${{ (steps.backend_canary.outputs.result == 'true' || (steps.overflow.outcome == 'success' && steps.overflow.outputs.result == 'true' && vars.HYGON_BACKEND_OVERFLOW == 'true')) && 'keeco-hygon-backend' || 'ubuntu-latest' }}"
  );
  for (const enabled of ['', 'false', '1']) {
    assert.equal(await route({ enabled, wait: 90, online: false }), false);
  }
  assert.equal(await route({ wait: 59.999 }), false);
  assert.equal(await route(), true);
  assert.equal(await route({ wait: 61 }), true);
  await assert.rejects(route({ online: false }), /API unavailable/);
});

test('only a manual main dispatch by a writer can request a backend canary', async () => {
  const input = triggers.workflow_dispatch.inputs.hygon_backend_canary;
  assert.equal(input.type, 'boolean');
  assert.equal(input.default, false);
  const canary = scope.steps.find((entry) => entry.id === 'backend_canary');
  assert.equal(
    canary.if,
    "github.repository == 'TongmingLAIC/KeeCo' && github.event_name == 'workflow_dispatch' && inputs.hygon_backend_canary"
  );
  assert.notEqual(canary['continue-on-error'], true);
  const invoke = (ref, permission) =>
    runInNewContext('(async () => {' + canary.with.script + '})()', {
      context: { ref, actor: 'operator', repo: { owner: 'TongmingLAIC', repo: 'KeeCo' } },
      github: {
        rest: {
          repos: {
            getCollaboratorPermissionLevel: ({ username }) => {
              assert.equal(username, 'operator');
              return { data: { permission } };
            }
          }
        }
      }
    });
  for (const permission of ['write', 'maintain', 'admin'])
    assert.equal(await invoke('refs/heads/main', permission), true);
  await assert.rejects(invoke('refs/heads/main', 'read'), /write access/);
  await assert.rejects(invoke('refs/heads/other', 'admin'), /requires main/);
  await assert.rejects(invoke('refs/tags/main', 'admin'), /requires main/);
});

test('trusted branch and membership checks do not extend to arbitrary refs, actors or forks', async () => {
  assert.equal(await route({ eventName: 'push' }), true);
  assert.equal(await route({ eventName: 'workflow_dispatch', ref: 'refs/tags/main' }), false);
  assert.equal(await route({ eventName: 'merge_group' }), false);
  assert.equal(await route({ actor: 'other' }), false);
  assert.equal(await route({ permission: 'read', trusted: 'author' }), false);
  assert.equal(
    await route({
      association: 'MEMBER',
      permission: 'read',
      actor: 'Author',
      trusted: 'other, AUTHOR'
    }),
    true
  );
  assert.equal(await route({ association: 'MEMBER', permission: 'read' }), false);
  assert.equal(await route({ fork: true }), false);
});

test('same-repo contributors need an independent write review on the current head', async () => {
  const contributor = {
    fork: false,
    association: 'CONTRIBUTOR',
    permission: 'read',
    reviews: [approval]
  };
  assert.equal(await route({ ...contributor, fork: true }), false);
  for (const headRepo of [null, { id: 2, fork: false }, { id: 1, fork: true }])
    assert.equal(await route({ ...contributor, headRepo }), false);
  assert.equal(await route(contributor), true);
  assert.equal(await route({ ...contributor, reviews: [] }), false);
  assert.equal(await route({ ...contributor, reviewer: 'read' }), false);
  assert.equal(await route({ ...contributor, head: 'newer' }), false);
  assert.equal(
    await route({ ...contributor, reviews: [{ ...approval, commit_id: 'old' }] }),
    false
  );
  for (const state of ['DISMISSED', 'CHANGES_REQUESTED'])
    assert.equal(
      await route({ ...contributor, reviews: [approval, { ...approval, state }] }),
      false
    );
  for (const association of ['FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR', 'NONE'])
    assert.equal(await route({ ...contributor, association }), false);
});
