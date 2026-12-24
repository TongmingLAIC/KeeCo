import { SecretsBox } from '@keeco/secrets';
import { readNodeCredential, writeNodeCredential } from './interaction-node-credential.js';
import { nodeCredentialClaimsSchema } from '@keeco/interaction-contracts';
import {
  FileNodeJournal,
  NodeBrokerClient,
  NodeWsClient,
  NodeRemoteLink,
  type NodeProviderReport
} from '@keeco/interaction-node';
import { NodeBrowserExecutor, RemoteAttachmentBridge } from '@keeco/browser-use';
import { newEntityId } from '@keeco/ids';
import { browserIntegration } from '@keeco/plugins/composition/libraries/browser-integration';
import type { AppConfig } from '@keeco/config';
import { pairingCodeFromCarrier } from '@keeco/contracts';

/**
 * Remote interaction node process (WP10/WP11 remote-provider slice, design
 * §14) — the OS process a node machine runs:
 *
 *   interaction-node pair --code ABCD   consume a pairing code → credential
 *   interaction-node serve              journal + driver + broker + WS link
 *
 * The process is deliberately database-free and single-provider in this
 * slice: browser capability via the pinned Playwright adapter. Everything
 * account-, session- and resource-shaped stays control-plane side; this
 * process owns exactly three durable things — the AES-GCM sealed 0600 credential file, the
 * FileNodeJournal (accept/effect/cancel, fsync before ack) and the Chromium
 * profiles under launchRoot. Attachment bytes are NOT bridged in this slice:
 * downloads/uploads refuse control-plane side already, and the port here is
 * the honest backstop should a provider path ever reach it node-side.
 */

function credentialBox(config: AppConfig): SecretsBox {
  if (!config.secrets?.masterKey)
    throw new Error(
      'Remote nodes require a managed secrets.masterKey; development fallback is forbidden'
    );
  return new SecretsBox({
    ...config.secrets,
    masterKey: config.secrets.masterKey,
    allowDevFallback: false
  });
}

function requireNodeConfig(config: AppConfig): NonNullable<AppConfig['interactionNode']> {
  if (!config.interactionNode)
    throw new Error('Configure the interactionNode section in YAML before running the node');
  return config.interactionNode;
}

function wsUrlOf(apiOrigin: string): string {
  return `${apiOrigin.replace(/^http:\/\//, 'ws://').replace(/^https:\/\//, 'wss://')}/api/v1/interactions/node`;
}

function printUsage(): void {
  console.log(
    'interaction-node pair --code ABCD [--config file]   consume a pairing code into the credential file\n' +
      'interaction-node serve [--config file]             run the node process (journal + driver + broker + WS link)\n' +
      'interaction-node status [--config file]            print the paired credential claims (never the secret)'
  );
}

export async function interactionNodeCommand(args: string[], config: AppConfig): Promise<void> {
  const sub = args[0];
  if (sub === undefined || sub === '--help' || sub === 'help') {
    printUsage();
    return;
  }
  if (sub === 'pair') return pairCommand(args.slice(1), config);
  if (sub === 'serve') return serveCommand(config);
  if (sub === 'status') return statusCommand(config);
  printUsage();
  process.exitCode = 1;
}

// ---- pair ---------------------------------------------------------------------

async function pairCommand(args: string[], config: AppConfig): Promise<void> {
  const nodeConfig = requireNodeConfig(config);
  const box = credentialBox(config);
  const codeIndex = args.indexOf('--code');
  if (codeIndex === -1 || args.lastIndexOf('--code') !== codeIndex)
    throw new Error('Specify --code exactly once (the pairing code the account side issued)');
  const presented = args[codeIndex + 1];
  if (!presented || presented.startsWith('--'))
    throw new Error('--code requires the pairing code value');
  const code = pairingCodeFromCarrier(presented);
  // A fresh node identity per pairing (re-pairing a device mints a new node);
  // the control plane binds it to the pairing's reused device identity.
  const nodeId = newEntityId();
  const response = await fetch(
    `${nodeConfig.apiOrigin}/api/v1/interactions/node-pairings/consume`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, nodeId }),
      signal: AbortSignal.timeout(15_000)
    }
  );
  if (!response.ok) {
    const detail = await response
      .json()
      .then((body: unknown) => (body as { error?: { code?: string } })?.error?.code ?? '')
      .catch(() => '');
    throw new Error(
      `Pairing refused (HTTP ${response.status}${detail ? `, ${detail}` : ''}); the code is single-use — request a fresh one`
    );
  }
  const body = (await response.json()) as { claims?: unknown; secret?: unknown };
  const claims = nodeCredentialClaimsSchema.safeParse(body.claims);
  if (!claims.success || typeof body.secret !== 'string' || body.secret.length < 32)
    throw new Error('Pairing response malformed (claims/secret); nothing was written');
  writeNodeCredential(nodeConfig.credentialFile, { claims: claims.data, secret: body.secret }, box);
  console.log(
    JSON.stringify(
      {
        paired: true,
        credentialFile: nodeConfig.credentialFile,
        claims: claims.data
      },
      null,
      2
    )
  );
  // The secret is never logged; it exists in memory; only authenticated ciphertext is persisted.
}

// ---- status -------------------------------------------------------------------

function statusCommand(config: AppConfig): void {
  const nodeConfig = requireNodeConfig(config);
  const { claims } = readNodeCredential(nodeConfig.credentialFile, credentialBox(config));
  console.log(JSON.stringify({ credentialFile: nodeConfig.credentialFile, claims }, null, 2));
}

// ---- serve --------------------------------------------------------------------

async function serveCommand(config: AppConfig): Promise<void> {
  const nodeConfig = requireNodeConfig(config);
  const { claims, secret } = readNodeCredential(nodeConfig.credentialFile, credentialBox(config));
  // This slice serves browser capability through the pinned Playwright
  // adapter — a credential scoped to other kinds is an honest refusal, not a
  // guess. providers are pairing ALIASES the control plane addresses this
  // node under, not family ids: the primary alias is translated to the
  // Playwright family at the executor seam below, and any alias the executor
  // cannot translate fail-closes there — so no provider membership is
  // demanded here (a pure-alias credential is the normal remote pairing).
  const integration = browserIntegration;
  if (!integration) throw Error('browser_provider_unavailable');
  if (!claims.kinds.includes('browser'))
    throw new Error(
      `Credential scope (kinds ${claims.kinds.join('/')}) cannot be served by this node (browser/${integration.providerId}); re-pair with the right scope`
    );

  const journal = new FileNodeJournal(nodeConfig.journalFile);
  const broker = new NodeBrokerClient({
    baseUrl: `${nodeConfig.apiOrigin}/api/v1/interactions/node-broker`,
    nodeId: claims.nodeId,
    secret
  });
  const attachments = new RemoteAttachmentBridge(broker);
  const provider = integration.driver({
    launch: {
      rootDir: nodeConfig.launchRoot,
      headless: nodeConfig.headless,
      ...(nodeConfig.viewport ? { viewport: nodeConfig.viewport } : {}),
      closeTimeoutMs: nodeConfig.closeTimeoutMs,
      // This node's OWN egress admissions — the control plane's dev-service
      // mappings never travel over the link; the node operator declares what
      // loopback endpoints this machine's Chromium may reach.
      ...(nodeConfig.devServices.length === 0 ? {} : { devServices: [...nodeConfig.devServices] })
    },
    attachments
  });
  // The control plane addresses this node under the pairing alias; the local
  // driver validates its real family id — translate at the executor seam.
  const providerAliases = new Map<string, string>([[claims.providers[0]!, integration.providerId]]);
  const executor = new NodeBrowserExecutor({ provider, broker, providerAliases, attachments });
  const link = new NodeRemoteLink({
    claims,
    secret,
    journal,
    executor,
    // §14 freshness: without a qualification push inside this window the node
    // refuses NEW commands (fail-closed), matching the control-plane lease.
    freshnessMs: 120_000
  });
  const client = new NodeWsClient({ url: wsUrlOf(nodeConfig.apiOrigin), claims, secret, link });

  /** The node's provider facts — pushed from the real describe(), never guessed. */
  const pushCapabilities = async (): Promise<void> => {
    const described = await provider.describe();
    // Reported under the pairing ALIAS (the scope the credential carries);
    // the payload is the real describe() — the control plane presents the
    // alias as the provider identity and routes on it.
    const report: NodeProviderReport = {
      providerId: claims.providers[0]!,
      providerVersion: integration.version(),
      available: described.available,
      ...(described.availabilityReason !== undefined
        ? { availabilityReason: described.availabilityReason }
        : {}),
      attachRefs: provider.registeredAttachRefs(),
      modes: [...described.observationModes],
      capabilities: described
    };
    const outcome = await broker.putCapabilities({ providers: [report] });
    if (outcome.status !== 'ok')
      console.error(
        `capabilities push failed: ${outcome.status === 'miss' ? 'miss (broker route absent?)' : outcome.detail}`
      );
  };

  let stopping = false;
  let stopped = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    console.error(`${signal} received; closing node link`);
    client.close(); // graceful 1000; the CP unregisters and quarantines reassignment
    // Give the close handshake a short window, then finish teardown.
    setTimeout(() => {
      journal.close();
      stopped = true;
    }, 250);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  let backoffMs = nodeConfig.reconnectInitialMs;
  while (!stopping) {
    const connected = await client.connect();
    if (connected.status === 'refused') {
      const { refusal } = connected;
      // A refused credential or wrong authority domain is terminal — retrying
      // cannot fix either; exit so the operator re-pairs instead of a hot loop.
      if (refusal.kind === 'credential_refused' || refusal.kind === 'authority_domain') {
        console.error(`node link refused (${refusal.kind}: ${refusal.detail}); exiting`);
        process.exitCode = 1;
        break;
      }
      console.error(`node link connect failed (${refusal.kind}); retrying in ${backoffMs}ms`);
    } else {
      console.error(`node link connected (${claims.nodeId})`);
      backoffMs = nodeConfig.reconnectInitialMs;
      await pushCapabilities();
      const pushTimer =
        nodeConfig.capabilitiesPushIntervalMs > 0
          ? setInterval(() => void pushCapabilities(), nodeConfig.capabilitiesPushIntervalMs)
          : null;
      try {
        // The socket's close handler detached the link already; poll the
        // client's liveness until the link drops (or the operator stops us).
        while (!stopping && client.connected)
          await new Promise((resolve) => setTimeout(resolve, 250));
      } finally {
        if (pushTimer !== null) clearInterval(pushTimer);
      }
      if (stopping) break;
      console.error(`node link dropped; retrying in ${backoffMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
    backoffMs = Math.min(backoffMs * 2, nodeConfig.reconnectMaxMs);
  }
  // Terminal-refusal path: stop()'s deferred close never ran — close here
  // (FileNodeJournal.close is idempotent, so a racing stop() is harmless).
  if (!stopped) journal.close();
}
