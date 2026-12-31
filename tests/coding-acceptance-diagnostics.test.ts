import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

const startPersonalLocalMock = vi.hoisted(() => vi.fn());
vi.mock('../apps/api/src/local-entry.js', () => ({
  startPersonalLocal: startPersonalLocalMock
}));

import {
  formatAcceptanceFailure,
  formatSandboxFailureCode,
  runCodingAcceptance
} from '../scripts/acceptance/coding-real-model.js';

const fixtureProvider = {
  baseUrl: 'http://127.0.0.1:1/v1',
  apiKey: 'sk-fixture-secret-key-do-not-leak',
  model: {
    id: 'fixture',
    name: 'Fixture',
    modelId: 'fixture',
    source: { id: 'fixture', name: 'Fixture', kind: 'test' as const },
    contextLength: 100000
  },
  calls: []
};

afterEach(() => {
  startPersonalLocalMock.mockReset();
});

describe('formatAcceptanceFailure and formatSandboxFailureCode', () => {
  it('surfaces a closed-set diagnostic code for native bwrap sandbox probe failures', () => {
    const bwrapError = new Error(
      '原生代码沙箱探测失败。Command failed: /usr/bin/bwrap --unshare-all --die-with-parent --ro-bind / / -- /bin/true\nbwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n'
    );
    expect(formatAcceptanceFailure(bwrapError)).toBe(
      'sandbox_unavailable:bubblewrap:native_unavailable:rtm_newaddr_eperm'
    );
    expect(
      formatAcceptanceFailure(
        new Error('bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted')
      )
    ).toBe('sandbox_unavailable:bubblewrap:native_unavailable:rtm_newaddr_eperm');
    expect(
      formatAcceptanceFailure(
        new Error(
          '原生代码沙箱探测失败。bwrap: Creating new namespace failed: Operation not permitted'
        )
      )
    ).toBe('sandbox_unavailable:bubblewrap:native_unavailable:userns_eperm');
  });

  it('classifies Docker and typed sandbox unavailability without echoing raw details or secrets', () => {
    expect(
      formatSandboxFailureCode(
        'docker_missing',
        'docker',
        'spawn docker ENOENT secret=sk-live-secret-123'
      )
    ).toBe('sandbox_unavailable:docker:docker_missing:enoent');
    expect(
      formatAcceptanceFailure(
        new Error('project_sandbox_unavailable: 无法连接 Docker secret=sk-live-secret-123')
      )
    ).toBe('project_sandbox_unavailable');
    expect(
      formatAcceptanceFailure(
        Object.assign(new Error('raw error body with model text'), { code: 'sandbox_unavailable' })
      )
    ).toBe('sandbox_unavailable');
    expect(formatAcceptanceFailure(new DOMException('aborted', 'AbortError'))).toBe(
      'acceptance_aborted'
    );
  });

  it('preserves model-text and secret redaction for arbitrary errors and API error bodies', () => {
    const secret = 'SECRET_MODEL_OUTPUT_sk-live-987654';
    expect(formatAcceptanceFailure(new Error(`Model replied: ${secret}`))).toBe(
      'acceptance_run_failed'
    );
    expect(
      formatAcceptanceFailure(new Error(`api_500:/api/v1/sessions {"body":"${secret}"}`))
    ).toBe('acceptance_run_failed');
    expect(
      formatAcceptanceFailure(
        Object.assign(new Error('Provider error body with model text'), {
          code: `provider_${secret}`
        })
      )
    ).toBe('acceptance_run_failed');
    expect(formatAcceptanceFailure(new Error(`原生代码沙箱探测失败。${secret}`))).toBe(
      'sandbox_unavailable:native_unavailable'
    );
    expect(formatAcceptanceFailure(new Error('api_502:/api/v1/sessions'))).toBe(
      'api_502:/api/v1/sessions'
    );
    expect(
      formatAcceptanceFailure(new Error(`Model replied: ${secret}`), 'failed check name')
    ).toBe('failed check name');
    expect(formatAcceptanceFailure(new Error('sandbox_unavailable:untrusted_secret_123'))).toBe(
      'acceptance_run_failed'
    );
    expect(formatAcceptanceFailure(new Error('sandbox_unavailable:bubblewrap:unknown_code'))).toBe(
      'acceptance_run_failed'
    );
    expect(formatAcceptanceFailure(new Error('sandbox_unavailable:docker:docker:docker'))).toBe(
      'acceptance_run_failed'
    );
  });
});

describe('runCodingAcceptance safe failure reporting', () => {
  it('surfaces a secret-safe sandbox code when the native sandbox readiness probe fails', async () => {
    const evidence = await mkdtemp(join(tmpdir(), 'keeco-coding-diag-'));
    const secret = 'SECRET_HOST_TOKEN_DO_NOT_LEAK';
    startPersonalLocalMock.mockResolvedValue({
      runtime: {
        context: {
          codingSandbox: {
            backend: 'bubblewrap',
            readiness: {
              refresh: vi.fn().mockResolvedValue({
                ready: false,
                code: 'native_unavailable',
                message: `原生代码沙箱探测失败。Command failed: /usr/bin/bwrap --unshare-all -- /bin/true\nbwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n${secret}`
              })
            },
            run: vi.fn()
          }
        }
      },
      owners: { bootstrap: vi.fn() },
      app: { inject: vi.fn() },
      close: vi.fn().mockResolvedValue(undefined)
    });
    try {
      const report = await runCodingAcceptance(fixtureProvider, {
        evidence,
        provenance: 'protocol-fixture'
      });
      expect(report.passed).toBe(false);
      expect(report.cleaned).toBe(true);
      expect(report.failure).toBe(
        'sandbox_unavailable:bubblewrap:native_unavailable:rtm_newaddr_eperm'
      );
      const saved = await readFile(join(evidence, 'report.json'), 'utf8');
      expect(saved).toContain(
        'sandbox_unavailable:bubblewrap:native_unavailable:rtm_newaddr_eperm'
      );
      expect(saved).not.toContain(secret);
      expect(saved).not.toContain(fixtureProvider.apiKey);
    } finally {
      await rm(evidence, { recursive: true, force: true });
    }
  });

  it('surfaces a secret-safe sandbox probe code when sandbox.run throws after readiness', async () => {
    const evidence = await mkdtemp(join(tmpdir(), 'keeco-coding-diag-'));
    const secret = 'SECRET_MODEL_OR_PATH_DO_NOT_LEAK';
    startPersonalLocalMock.mockResolvedValue({
      runtime: {
        context: {
          codingSandbox: {
            backend: 'bubblewrap',
            readiness: {
              refresh: vi.fn().mockResolvedValue({ ready: true, imageId: 'bubblewrap-linux' })
            },
            run: vi
              .fn()
              .mockRejectedValue(
                Object.assign(new Error(`Operation not permitted ${secret}`), { code: 'EPERM' })
              )
          }
        }
      },
      owners: { bootstrap: vi.fn() },
      app: { inject: vi.fn() },
      close: vi.fn().mockResolvedValue(undefined)
    });
    try {
      const report = await runCodingAcceptance(fixtureProvider, {
        evidence,
        provenance: 'protocol-fixture'
      });
      expect(report.passed).toBe(false);
      expect(report.cleaned).toBe(true);
      expect(report.failure).toBe('sandbox_unavailable:bubblewrap:probe_failed:eperm');
      const saved = await readFile(join(evidence, 'report.json'), 'utf8');
      expect(saved).not.toContain(secret);
    } finally {
      await rm(evidence, { recursive: true, force: true });
    }
  });

  it('rejects non-closed-set sandbox_unavailable strings thrown by sandbox.run', async () => {
    const evidence = await mkdtemp(join(tmpdir(), 'keeco-coding-diag-'));
    startPersonalLocalMock.mockResolvedValue({
      runtime: {
        context: {
          codingSandbox: {
            backend: 'bubblewrap',
            readiness: {
              refresh: vi.fn().mockResolvedValue({ ready: true, imageId: 'bubblewrap-linux' })
            },
            run: vi.fn().mockRejectedValue(new Error('sandbox_unavailable:untrusted_secret_123'))
          }
        }
      },
      owners: { bootstrap: vi.fn() },
      app: { inject: vi.fn() },
      close: vi.fn().mockResolvedValue(undefined)
    });
    try {
      const report = await runCodingAcceptance(fixtureProvider, {
        evidence,
        provenance: 'protocol-fixture'
      });
      expect(report.passed).toBe(false);
      expect(report.cleaned).toBe(true);
      expect(report.failure).toBe('sandbox_unavailable:bubblewrap:probe_failed');
      const saved = await readFile(join(evidence, 'report.json'), 'utf8');
      expect(saved).not.toContain('untrusted_secret_123');
    } finally {
      await rm(evidence, { recursive: true, force: true });
    }
  });

  it('keeps model text and secrets out of report.json on HTTP API and unexpected failures', async () => {
    const evidenceApi = await mkdtemp(join(tmpdir(), 'keeco-coding-diag-api-'));
    const evidenceErr = await mkdtemp(join(tmpdir(), 'keeco-coding-diag-err-'));
    const modelSecret = 'SECRET_MODEL_COMPLETION_TEXT_12345';
    const readySandbox = {
      backend: 'bubblewrap',
      readiness: {
        refresh: vi.fn().mockResolvedValue({ ready: true, imageId: 'bubblewrap-linux' })
      },
      run: vi.fn().mockResolvedValue({ exitCode: 0 })
    };
    try {
      startPersonalLocalMock.mockResolvedValueOnce({
        runtime: { context: { codingSandbox: readySandbox } },
        owners: { bootstrap: vi.fn().mockResolvedValue({ token: 'session-cookie-secret' }) },
        app: {
          inject: vi.fn().mockResolvedValue({
            statusCode: 500,
            body: JSON.stringify({ error: modelSecret }),
            json: () => ({ error: modelSecret })
          })
        },
        close: vi.fn().mockResolvedValue(undefined)
      });
      const apiReport = await runCodingAcceptance(fixtureProvider, {
        evidence: evidenceApi,
        provenance: 'protocol-fixture'
      });
      expect(apiReport.passed).toBe(false);
      expect(apiReport.cleaned).toBe(true);
      expect(apiReport.failure).toBe('api_500:/api/v1/me');
      const savedApi = await readFile(join(evidenceApi, 'report.json'), 'utf8');
      expect(savedApi).not.toContain(modelSecret);
      expect(savedApi).not.toContain('session-cookie-secret');
      expect(savedApi).not.toContain(fixtureProvider.apiKey);

      startPersonalLocalMock.mockResolvedValueOnce({
        runtime: { context: { codingSandbox: readySandbox } },
        owners: { bootstrap: vi.fn().mockResolvedValue({ token: 'session-cookie-secret' }) },
        app: {
          inject: vi.fn().mockRejectedValue(new Error(`Unexpected model output: ${modelSecret}`))
        },
        close: vi.fn().mockResolvedValue(undefined)
      });
      const errReport = await runCodingAcceptance(fixtureProvider, {
        evidence: evidenceErr,
        provenance: 'protocol-fixture'
      });
      expect(errReport.passed).toBe(false);
      expect(errReport.cleaned).toBe(true);
      expect(errReport.failure).toBe('acceptance_run_failed');
      const savedErr = await readFile(join(evidenceErr, 'report.json'), 'utf8');
      expect(savedErr).not.toContain(modelSecret);
      expect(savedErr).not.toContain(fixtureProvider.apiKey);
    } finally {
      await rm(evidenceApi, { recursive: true, force: true });
      await rm(evidenceErr, { recursive: true, force: true });
    }
  });
});
