import {
  ConnectorInvokeError,
  personalOperations,
  requirePersonalGrant,
  type PersonalConnectorDefinition,
  type ConnectorInvokeContext,
  type ConnectorOperation,
  type ConnectorRefreshResult
} from './connectors.js';

/**
 * Isolated test connector — the labeled dev/test stand-in in the
 * EchoModelAdapter tradition: an in-process "external service" with mutable
 * server-side state so authorization lifecycle behavior (revoke propagation,
 * token expiry, one refresh retry, cancel) is testable without any network.
 *
 * Never compose this on a production profile: it exists so tests can rotate
 * and expire credentials deterministically. It exposes no capability beyond
 * echoing input and honoring its abort signal.
 */

export interface TestConnectorController {
  /** Simulates server-side token rotation: every minted token stops working. */
  rotateTokens(): void;
  /** Makes the next refresh answer 'expired' (terminal authorization death). */
  expireOnNextRefresh(): void;
  /** One-shot terminal failure for the next invoke (not token expiry). */
  failNextInvoke(code: string): void;
  invokeCount(): number;
  refreshCount(): number;
  lastInput(): Record<string, unknown> | null;
}

export interface TestConnectorHandle {
  readonly adapter: PersonalConnectorDefinition;
  readonly controller: TestConnectorController;
}

export const TEST_CONNECTOR_ID = 'test-service';

export function createInMemoryTestConnector(): TestConnectorHandle {
  interface TestCredential {
    readonly token: string;
    readonly refreshToken: string;
  }

  const validTokens = new Set<string>();
  let tokenCounter = 0;
  let refreshCounter = 0;
  let invokeCounter = 0;
  let expireNextRefresh = false;
  let pendingInvokeFailure: string | null = null;
  let lastInput: Record<string, unknown> | null = null;

  const mint = (): TestCredential => {
    tokenCounter += 1;
    const credential: TestCredential = {
      token: `test-token-${tokenCounter}`,
      refreshToken: `test-refresh-${tokenCounter}`
    };
    validTokens.add(credential.token);
    return credential;
  };

  const isCredential = (value: unknown): value is TestCredential => {
    if (typeof value !== 'object' || value === null) return false;
    const object = value as Record<string, unknown>;
    return typeof object['token'] === 'string' && typeof object['refreshToken'] === 'string';
  };

  const operations: readonly ConnectorOperation[] = [
    {
      id: 'echo',
      title: 'Echo (test)',
      effect: 'none',
      description: 'Returns the invocation input unchanged (test adapter).',
      inputSchema: {
        type: 'object',
        properties: { message: { type: 'string' } },
        additionalProperties: false
      }
    },
    {
      id: 'submit',
      title: 'Submit (test)',
      effect: 'external-unknown',
      description: 'Counts as an external side effect for approval-path tests.',
      inputSchema: {
        type: 'object',
        properties: { payload: { type: 'string' } },
        required: ['payload'],
        additionalProperties: false
      }
    },
    {
      id: 'wait',
      title: 'Wait (test)',
      effect: 'none',
      description: 'Runs until aborted — cancel-propagation test hook.',
      inputSchema: {
        type: 'object',
        properties: { label: { type: 'string' } },
        additionalProperties: false
      }
    }
  ];

  const requireLiveToken = (credential: unknown): void => {
    if (!isCredential(credential))
      throw new ConnectorInvokeError(
        'test_bad_credential',
        'credential is not a test-service token'
      );
    if (!validTokens.has(credential.token))
      throw new ConnectorInvokeError('test_token_expired', 'token was rotated out', true);
  };

  const adapter: PersonalConnectorDefinition = {
    id: TEST_CONNECTOR_ID,
    provider: TEST_CONNECTOR_ID,
    version: '1.0.0',

    operations: personalOperations(TEST_CONNECTOR_ID, operations),
    invoke: requirePersonalGrant,
    personalGrant: {
      title: 'Test Service (dev/test only)',

      async connect(input: Record<string, unknown>) {
        // The "consent" handshake: a pairing code stands in for a real OAuth
        // redirect; refusal is testable with code 'deny'.
        if (input['consentCode'] === 'deny')
          throw new ConnectorInvokeError('test_consent_denied', 'the test account refused consent');
        return mint();
      },
      async refresh(credential): Promise<ConnectorRefreshResult> {
        refreshCounter += 1;
        if (expireNextRefresh) {
          expireNextRefresh = false;
          return { kind: 'expired' };
        }
        if (!isCredential(credential))
          throw new ConnectorInvokeError(
            'test_bad_credential',
            'credential is not a test-service token'
          );
        return { kind: 'refreshed', credential: mint(), expiresAt: null };
      },
      async invoke(
        operation: string,
        credential: unknown,
        input: Record<string, unknown>,
        context: ConnectorInvokeContext
      ): Promise<Record<string, unknown>> {
        invokeCounter += 1;
        lastInput = input;
        if (pendingInvokeFailure) {
          const code = pendingInvokeFailure;
          pendingInvokeFailure = null;
          throw new ConnectorInvokeError(code, `injected test failure (${code})`);
        }
        requireLiveToken(credential);
        if (operation === 'echo') return { echo: input };
        if (operation === 'submit') return { accepted: true, sequence: invokeCounter };
        if (operation === 'wait') {
          // Honor §151 cancel: resolve on the caller's signal, never spin.
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => resolve(), 120_000);
            const signal = context.signal;
            if (signal) {
              const onAbort = () => {
                clearTimeout(timer);
                reject(new ConnectorInvokeError('test_aborted', 'wait was aborted'));
              };
              if (signal.aborted) onAbort();
              else signal.addEventListener('abort', onAbort, { once: true });
            }
          });
          return { waited: true };
        }
        throw new ConnectorInvokeError(
          'test_unknown_operation',
          `unknown test operation ${operation}`
        );
      }
    }
  };

  return {
    adapter,
    controller: {
      rotateTokens() {
        validTokens.clear();
      },
      expireOnNextRefresh() {
        expireNextRefresh = true;
      },
      failNextInvoke(code: string) {
        pendingInvokeFailure = code;
      },
      invokeCount: () => invokeCounter,
      refreshCount: () => refreshCounter,
      lastInput: () => lastInput
    }
  };
}
