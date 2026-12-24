/**
 * Runtime package deployment compiler (P12c batch 6 b-3b), ported from the
 * legacy Go `agent/integration/sandbox/deployment_compiler.go` (490 lines).
 *
 * The pipeline is: authoring decode → compiler-input gate → Docker Compose
 * projection → Kubernetes projection → compatibility notices. The Kubernetes
 * output is valid but never executable (kubernetes_executor_not_configured),
 * matching the legacy static verdict.
 *
 * Documented substitutions:
 * - the CUE #Input schema is ported as direct checks over the decoded
 *   manifest (same bounds and patterns; failures surface as plain errors,
 *   exactly the legacy generic-error → HTTP 500 path);
 * - CUE YAML encoding is replaced by the `yaml` package with alphabetically
 *   sorted mapping keys (CUE emits sorted struct fields); documents are
 *   semantically identical, not byte-identical;
 * - the compose-go loader round-trip (a self-check of generated content) is
 *   omitted: the generated document is deterministic and re-validated by the
 *   YAML parser at read time.
 */

import { stringify as stringifyYaml } from 'yaml';
import {
  decodeAuthoringPackageManifest,
  type PackageManifest,
  type PackageManifestDecodeMode,
  type PackageServiceSpec
} from './package-manifest.js';

export const RUNTIME_PACKAGE_COMPILER_V1 = 'cue-runtime-package-v1';

export type RuntimePackageDeploymentTarget = 'docker' | 'kubernetes';

export interface RuntimePackageCompiledOutput {
  readonly target: RuntimePackageDeploymentTarget;
  readonly format: 'yaml';
  readonly content: string;
  readonly valid: boolean;
  readonly executable: boolean;
  readonly reasonCode?: string;
}

export interface RuntimePackageCompatibilityNotice {
  readonly target: RuntimePackageDeploymentTarget;
  readonly level: 'info' | 'warning' | 'error';
  readonly code: string;
  readonly message: string;
}

export interface RuntimePackageCompilation {
  readonly digest: string;
  readonly compiler: string;
  readonly outputs: readonly RuntimePackageCompiledOutput[];
  readonly compatibility: readonly RuntimePackageCompatibilityNotice[];
}

const COMPILER_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{0,62}$/;
const COMPILER_IMAGE_PATTERN = /^.+@sha256:[0-9a-f]{64}$/;

/**
 * Compiler-input gate failure (legacy CUE #Input validation). Deliberately a
 * plain internal error: the legacy path surfaced it as HTTP 500, not a
 * contract issue.
 */
export class RuntimePackageInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimePackageInputError';
  }
}

/** Legacy CUE #Input gate: same bounds, plain error on failure (→ HTTP 500). */
function validateCompilerInput(manifest: PackageManifest): void {
  const problems: string[] = [];
  if (!COMPILER_NAME_PATTERN.test(manifest.metadata.key)) problems.push('name');
  if (!COMPILER_IMAGE_PATTERN.test(manifest.spec.image.ref)) problems.push('image');
  if (manifest.spec.resources.cpuUnits < 1) problems.push('cpu');
  if (manifest.spec.resources.memoryMB < 128) problems.push('memoryMB');
  if (manifest.spec.resources.pidsLimit < 1) problems.push('pidsLimit');
  if (manifest.spec.lifecycle.startupGraceSeconds < 1) problems.push('startupGraceSeconds');
  if (manifest.spec.lifecycle.stopDeadlineSeconds < 1) problems.push('stopDeadlineSeconds');
  if (problems.length > 0) {
    throw new RuntimePackageInputError(
      `runtime package CUE validation: invalid fields: ${problems.join(', ')}`
    );
  }
}

function primaryServiceIndex(manifest: PackageManifest): number {
  const index = manifest.spec.services.findIndex(
    (service) => service.primary && service.name.trim() !== ''
  );
  if (index >= 0) return index;
  return manifest.spec.services.length > 0 && manifest.spec.services[0]!.name.trim() !== ''
    ? 0
    : -1;
}

function primaryServiceName(manifest: PackageManifest): string {
  const index = primaryServiceIndex(manifest);
  return index >= 0 ? manifest.spec.services[index]!.name : 'agent';
}

function nonEmptyStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value !== ''))].sort();
}

type YamlObject = { [key: string]: unknown };

/** Deterministic YAML: mapping keys sorted alphabetically like CUE output. */
function encodeYaml(value: unknown): string {
  return stringifyYaml(sortDeep(value), { indent: 2 });
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (typeof value === 'object' && value !== null) {
    const sorted: YamlObject = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortDeep((value as YamlObject)[key]);
    }
    return sorted;
  }
  return value;
}

function composeEnvironment(manifest: PackageManifest): YamlObject | null {
  const values: YamlObject = {};
  for (const item of manifest.spec.process.environment) {
    if (item.source === 'literal') values[item.name] = item.value;
  }
  for (const item of manifest.spec.operatorConfig) {
    values[item.name] = `\${${item.name}}`;
  }
  return Object.keys(values).length > 0 ? values : null;
}

function composeVolumes(manifest: PackageManifest): { volumes: YamlObject; mounts: string[] } {
  const volumes: YamlObject = {};
  const mounts: string[] = [];
  for (const item of manifest.spec.storage) {
    if (item.class !== 'persistent') continue;
    volumes[item.slot] = {};
    mounts.push(`${item.slot}:${item.mountPath}${item.readOnly ? ':ro' : ''}`);
  }
  return { volumes, mounts };
}

function compileCompose(manifest: PackageManifest): string {
  const serviceName = primaryServiceName(manifest);
  const container: YamlObject = {
    image: manifest.spec.image.ref,
    read_only: manifest.spec.security.readOnlyRootFS,
    user: `${manifest.spec.security.runAs.uid}:${manifest.spec.security.runAs.gid}`,
    cap_drop: nonEmptyStrings(manifest.spec.security.capabilityDrop),
    pids_limit: manifest.spec.resources.pidsLimit,
    cpus: manifest.spec.resources.cpuUnits,
    mem_limit: `${manifest.spec.resources.memoryMB}M`,
    stop_signal: manifest.spec.lifecycle.stopSignal,
    networks: ['agent-internal']
  };
  if (manifest.spec.security.noNewPrivileges) {
    container['security_opt'] = ['no-new-privileges:true'];
  }
  if (!manifest.spec.process.useImageDefaults) {
    container['entrypoint'] = [...manifest.spec.process.entrypoint];
    container['command'] = [...manifest.spec.process.arguments];
  }
  const workingDirectory = manifest.spec.process.workingDirectory.trim();
  if (workingDirectory !== '') container['working_dir'] = workingDirectory;
  const environment = composeEnvironment(manifest);
  if (environment) container['environment'] = environment;
  const ports = manifest.spec.services
    .filter((service) => service.containerPort > 0)
    .map((service) => String(service.containerPort));
  if (ports.length > 0) container['expose'] = ports;
  const { volumes, mounts } = composeVolumes(manifest);
  if (mounts.length > 0) container['volumes'] = mounts;
  if (manifest.spec.resources.shmSizeMB > 0) {
    container['shm_size'] = `${manifest.spec.resources.shmSizeMB}M`;
  }
  container['tmpfs'] = ['/tmp:size=256m,noexec,nosuid'];

  const project: YamlObject = {
    name: manifest.metadata.key,
    services: { [serviceName]: container },
    networks: { 'agent-internal': {} }
  };
  if (Object.keys(volumes).length > 0) project['volumes'] = volumes;
  return encodeYaml(project);
}

function kubernetesEnvironment(manifest: PackageManifest): YamlObject[] {
  const values: YamlObject[] = [];
  for (const item of manifest.spec.process.environment) {
    if (item.source === 'literal') values.push({ name: item.name, value: item.value });
  }
  for (const item of manifest.spec.operatorConfig) {
    if (item.sensitive) {
      values.push({
        name: item.name,
        valueFrom: { secretKeyRef: { name: 'agent-runtime-secrets', key: item.name } }
      });
    } else {
      values.push({ name: item.name, value: `\${${item.name}}` });
    }
  }
  return values;
}

function kubernetesProbe(
  kind: string,
  path: string,
  timeoutSeconds: number,
  port: number
): YamlObject | null {
  if (port <= 0) return null;
  const result: YamlObject = {
    periodSeconds: 5,
    timeoutSeconds: Math.max(timeoutSeconds, 1),
    failureThreshold: 6
  };
  switch (kind) {
    case 'http': {
      const trimmed = path.trim();
      result['httpGet'] = { path: trimmed === '' ? '/' : trimmed, port, scheme: 'HTTP' };
      break;
    }
    case 'tcp':
      result['tcpSocket'] = { port };
      break;
    default:
      return null;
  }
  return result;
}

function compileKubernetes(manifest: PackageManifest): string {
  const name = manifest.metadata.key;
  const serviceName = primaryServiceName(manifest);
  const labels: YamlObject = {
    'app.kubernetes.io/name': name,
    'app.kubernetes.io/component': 'agent'
  };
  const container: YamlObject = {
    name: serviceName,
    image: manifest.spec.image.ref,
    securityContext: {
      runAsNonRoot: manifest.spec.security.runAs.uid !== 0,
      runAsUser: manifest.spec.security.runAs.uid,
      runAsGroup: manifest.spec.security.runAs.gid,
      readOnlyRootFilesystem: manifest.spec.security.readOnlyRootFS,
      allowPrivilegeEscalation: !manifest.spec.security.noNewPrivileges,
      capabilities: {
        drop: nonEmptyStrings(manifest.spec.security.capabilityDrop),
        add: nonEmptyStrings(manifest.spec.security.capabilityAdd)
      }
    },
    resources: {
      requests: {
        cpu: String(manifest.spec.resources.cpuUnits),
        memory: `${manifest.spec.resources.memoryMB}Mi`
      },
      limits: {
        cpu: String(manifest.spec.resources.cpuUnits),
        memory: `${manifest.spec.resources.memoryMB}Mi`
      }
    }
  };
  if (!manifest.spec.process.useImageDefaults) {
    container['command'] = [...manifest.spec.process.entrypoint];
    container['args'] = [...manifest.spec.process.arguments];
  }
  const workingDirectory = manifest.spec.process.workingDirectory.trim();
  if (workingDirectory !== '') container['workingDir'] = workingDirectory;
  const environment = kubernetesEnvironment(manifest);
  if (environment.length > 0) container['env'] = environment;
  if (manifest.spec.services.length > 0) {
    container['ports'] = manifest.spec.services.map((service) => ({
      name: service.name,
      containerPort: service.containerPort,
      protocol: 'TCP'
    }));
  }
  const serviceIndex = primaryServiceIndex(manifest);
  if (serviceIndex >= 0) {
    const service: PackageServiceSpec = manifest.spec.services[serviceIndex]!;
    const readiness = kubernetesProbe(
      service.readiness.kind,
      service.readiness.path,
      service.readiness.timeoutSeconds,
      service.containerPort
    );
    if (readiness) container['readinessProbe'] = readiness;
    const liveness = kubernetesProbe(
      service.liveness.kind,
      service.liveness.path,
      service.liveness.timeoutSeconds,
      service.containerPort
    );
    if (liveness) container['livenessProbe'] = liveness;
  }
  if (manifest.spec.storage.length > 0) {
    container['volumeMounts'] = manifest.spec.storage.map((slot) => ({
      name: slot.slot,
      mountPath: slot.mountPath,
      readOnly: slot.readOnly
    }));
  }
  const podSpec: YamlObject = {
    containers: [container],
    volumes: manifest.spec.storage.map((slot) =>
      slot.class === 'persistent'
        ? { name: slot.slot, persistentVolumeClaim: { claimName: slot.slot } }
        : { name: slot.slot, emptyDir: {} }
    )
  };
  const objects: YamlObject[] = manifest.spec.storage
    .filter((slot) => slot.class === 'persistent')
    .map((slot) => ({
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: { name: slot.slot },
      spec: {
        accessModes: ['ReadWriteOnce'],
        resources: {
          requests: { storage: `${slot.capacityMB > 0 ? slot.capacityMB : 1024}Mi` }
        }
      }
    }));
  objects.push({
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name, labels },
    spec: {
      replicas: 1,
      selector: { matchLabels: labels },
      template: { metadata: { labels }, spec: podSpec }
    }
  });
  if (manifest.spec.services.length > 0) {
    objects.push({
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name },
      spec: {
        selector: labels,
        ports: manifest.spec.services.map((service) => ({
          name: service.name,
          port: service.containerPort,
          targetPort: service.name,
          protocol: 'TCP'
        }))
      }
    });
  }
  return `${objects.map((object) => encodeYaml(object).trim()).join('\n---\n')}\n`;
}

function compatibilityNotices(
  manifest: PackageManifest
): readonly RuntimePackageCompatibilityNotice[] {
  const notices: RuntimePackageCompatibilityNotice[] = [
    {
      target: 'docker',
      level: 'info',
      code: 'docker_readiness_platform_probe',
      message:
        'Docker Compose does not provide an independent readiness gate; the platform performs readiness probes after startup.'
    },
    {
      target: 'kubernetes',
      level: 'warning',
      code: 'kubernetes_executor_not_configured',
      message:
        'Kubernetes manifests are generated, but this environment has no Kubernetes executor configured.'
    }
  ];
  if (manifest.spec.resources.pidsLimit > 0) {
    notices.push({
      target: 'kubernetes',
      level: 'info',
      code: 'kubernetes_pids_limit_runtime_policy',
      message:
        'Kubernetes applies the PIDs limit through cluster runtime policy rather than the Pod manifest.'
    });
  }
  return notices;
}

/** Legacy DeploymentCompilerAdapter.Compile: authoring decode + projections. */
export function compileRuntimePackage(manifestBody: string): RuntimePackageCompilation {
  const document = decodeAuthoringPackageManifest(manifestBody);
  validateCompilerInput(document.manifest);
  return {
    digest: document.digest,
    compiler: RUNTIME_PACKAGE_COMPILER_V1,
    outputs: [
      {
        target: 'docker',
        format: 'yaml',
        content: compileCompose(document.manifest),
        valid: true,
        executable: true
      },
      {
        target: 'kubernetes',
        format: 'yaml',
        content: compileKubernetes(document.manifest),
        valid: true,
        executable: false,
        reasonCode: 'kubernetes_executor_not_configured'
      }
    ],
    compatibility: compatibilityNotices(document.manifest)
  };
}

/** Unused-mode re-export guard: the compiler only ever decodes in authoring mode. */
export const COMPILER_DECODE_MODE: PackageManifestDecodeMode = 'authoring';
