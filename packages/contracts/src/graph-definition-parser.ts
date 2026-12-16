import { assetI18nSchema, compatibleTextSchema, localizedText } from './asset-localization.js';
import { authoringExecutionSchema } from './authoring-execution.js';
import { agentResearchSchema } from './research.js';
import { sessionConnectorSelectionSchema } from './session-connectors.js';

// Pure shared grammar. Publication digests and execution authorization remain
// in their existing versioned owners; parsing neither grants nor binds tools.
import {
  AGENT_API_VERSION,
  AGENT_GRAPH_SCHEMA_VERSION,
  AGENT_KIND,
  AGENT_NATIVE_NODE_KINDS,
  DEPENDENCY_KINDS,
  EXPERIENCE_SURFACE_KINDS,
  EXPRESSION_KINDS,
  FAILURE_MODES,
  JOIN_MERGE_STRATEGIES,
  LOOP_AGGREGATION_MODES,
  NATIVE_NODE_KINDS,
  JSON_OPERATIONS,
  NODE_KIND_VERSION,
  PREDICATE_SELECTION_MODES,
  SCHEMA_FORMATS,
  TEXT_OPERATIONS,
  TRIGGER_KINDS,
  WORKFLOW_API_VERSION,
  WORKFLOW_KIND,
  WORKFLOW_NATIVE_NODE_KINDS,
  WORKFLOW_SCHEMA_VERSION,
  type AgentSpec,
  type Expression,
  type NativeNodeKind,
  type NodeConfigKey,
  type ScalarValue,
  type ValueSchema,
  type WorkflowSpec
} from './graph-definition.js';

type UnknownObject = Record<string, unknown>;

const identifierPattern = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const dependencyIdentifierPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const schemaNamePattern = /^[A-Za-z][A-Za-z0-9]{0,127}$/;
// JSON field names are user-facing data keys. Keep workflow identifiers
// ASCII-only, but allow Unicode letters/numbers for schema properties.
const schemaPropertyNamePattern = /^\p{L}[\p{L}\p{N}_-]{0,127}$/u;
const schemaRefPattern = /^#\/schemas\/[A-Za-z][A-Za-z0-9]{0,127}$/;
const immutableDigestPattern = /^sha256:[0-9a-f]{64}$/;
const canonicalNumberPattern = /^(?!-0$)-?(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/;
const environmentNamePattern = /^[A-Z_][A-Z0-9_]*$/;
const governedSecretReferencePattern =
  /^secret:\/\/[a-z0-9][a-z0-9_-]{0,127}(?:\/[a-z0-9][a-z0-9_-]{0,127})+$/;
const plaintextSecretPattern =
  /(?:^|[^a-z0-9])(?:sk-[a-z0-9_-]{17,}|AKIA[0-9A-Z]{16})(?:$|[^a-z0-9])/i;

const AGENT_TOP_LEVEL_KEYS = [
  'research',
  'authoringExecution',
  'apiVersion',
  'kind',
  'metadata',
  'interface',
  'graph',
  'instructions',
  'conversation',
  'protocolPolicy',
  'workflowId',
  'connectorBindings',
  'pluginBindings',
  'stateContract',
  'triggerContract',
  'executionRequirements',
  'experience',
  'evaluationPolicy',
  'observabilityPolicy',
  'dependencyRequirements'
] as const;

const AGENT_TOP_LEVEL_REQUIRED = [
  'apiVersion',
  'kind',
  'metadata',
  'interface',
  'graph',
  'instructions',
  'pluginBindings',
  'stateContract',
  'triggerContract',
  'executionRequirements',
  'experience',
  'evaluationPolicy',
  'observabilityPolicy',
  'dependencyRequirements'
] as const;

const WORKFLOW_TOP_LEVEL_KEYS = [
  'apiVersion',
  'kind',
  'metadata',
  'interface',
  'graph',
  'pluginBindings',
  'stateContract',
  'triggerContract',
  'executionRequirements',
  'evaluationPolicy',
  'observabilityPolicy',
  'dependencyRequirements'
] as const;

const NODE_CONFIG_KEYS = [
  'prompt',
  'modelCall',
  'agentStep',
  'transform',
  'condition',
  'router',
  'loop',
  'batch',
  'parallel',
  'join',
  'pluginCall',
  'enterpriseAction',
  'knowledgeRetrieve',
  'memoryRead',
  'memoryWrite',
  'agentCall',
  'subWorkflow',
  'humanApproval',
  'wait',
  'schedule',
  'eventReceive',
  'checkpoint',
  'compensate',
  'artifactExecution',
  'toolLoop',
  'variableAggregator',
  'intentDetector',
  'text',
  'json',
  'authorizationProbe',
  'question'
] as const;

const CONFIG_KEY_BY_KIND: Partial<Record<NativeNodeKind, NodeConfigKey>> = {
  Prompt: 'prompt',
  ModelCall: 'modelCall',
  AgentStep: 'agentStep',
  Transform: 'transform',
  Condition: 'condition',
  Router: 'router',
  Loop: 'loop',
  Parallel: 'parallel',
  Join: 'join',
  PluginCall: 'pluginCall',
  WebhookCall: 'enterpriseAction',
  SendEmail: 'enterpriseAction',
  SendMessage: 'enterpriseAction',
  DocumentOperation: 'enterpriseAction',
  SpreadsheetOperation: 'enterpriseAction',
  KnowledgeRetrieve: 'knowledgeRetrieve',
  MemoryRead: 'memoryRead',
  MemoryWrite: 'memoryWrite',
  AgentCall: 'agentCall',
  SubWorkflow: 'subWorkflow',
  HumanApproval: 'humanApproval',
  Wait: 'wait',
  Schedule: 'schedule',
  EventReceive: 'eventReceive',
  Checkpoint: 'checkpoint',
  Compensate: 'compensate',
  ArtifactExecution: 'artifactExecution',
  ToolLoop: 'toolLoop',
  VariableAggregator: 'variableAggregator',
  IntentDetector: 'intentDetector',
  Text: 'text',
  Json: 'json',
  AuthorizationProbe: 'authorizationProbe',
  Batch: 'batch',
  Question: 'question'
};

export class SpecificationParseError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`Invalid specification at ${path}: ${message}`);
    this.name = 'SpecificationParseError';
    this.path = path;
  }
}

function fail(path: string, message: string): never {
  throw new SpecificationParseError(path, message);
}

function closedObject(
  value: unknown,
  path: string,
  allowed: readonly string[],
  required: readonly string[] = allowed
): UnknownObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(path, 'expected an object');
  }
  const object = value as UnknownObject;
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      fail(`${path}/${key}`, `unknown property ${key}`);
    }
  }
  if (allowed.includes('i18n') && object.i18n !== undefined) assetI18nSchema.parse(object.i18n);
  for (const key of required.filter((key) => key !== 'i18n')) {
    if (!Object.hasOwn(object, key)) {
      fail(`${path}/${key}`, 'required property is missing');
    }
  }
  return object;
}

function arrayValue(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) {
    fail(path, 'expected an array');
  }
  return value;
}

function stringValue(value: unknown, path: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    fail(path, allowEmpty ? 'expected a string' : 'expected a non-empty string');
  }
  return value;
}

// A duration is added to a timestamp in milliseconds. Past this, the sum
// overflows the ECMAScript date range and the runtime treats the limit as absent.
const MAX_DURATION_SECONDS = 8_640_000_000;

function integerValue(
  value: unknown,
  path: string,
  minimum = 0,
  maximum = Number.MAX_SAFE_INTEGER
): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    fail(path, `expected a safe integer between ${minimum} and ${maximum}`);
  }
  return value as number;
}

function booleanValue(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    fail(path, 'expected a boolean');
  }
  return value;
}

function enumValue<T extends string>(value: unknown, path: string, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T)) {
    fail(path, `unsupported value ${String(value)}`);
  }
  return value as T;
}

function identifier(value: unknown, path: string): string {
  const result = stringValue(value, path);
  if (!identifierPattern.test(result)) {
    fail(path, `invalid normalized identifier ${result}`);
  }
  return result;
}

function dependencyIdentifier(value: unknown, path: string): string {
  const result = stringValue(value, path);
  if (!dependencyIdentifierPattern.test(result)) {
    fail(path, `invalid stable dependency identifier ${result}`);
  }
  return result;
}

function schemaPropertyName(value: unknown, path: string): string {
  const result = stringValue(value, path);
  if (!schemaPropertyNamePattern.test(result)) {
    fail(path, `invalid schema property name ${result}`);
  }
  return result;
}

function schemaReference(value: unknown, path: string): string {
  const result = stringValue(value, path);
  if (!schemaRefPattern.test(result)) {
    fail(path, `invalid schema reference ${result}`);
  }
  return result;
}

function stringArray(
  value: unknown,
  path: string,
  validate: (item: unknown, itemPath: string) => string = stringValue
): string[] {
  return arrayValue(value, path).map((item, index) => validate(item, `${path}/${index}`));
}

function validateMetadata(value: unknown): void {
  const object = closedObject(
    value,
    '/metadata',
    [
      'key',
      'i18n',
      'name',
      'description',
      'tags',
      'summary',
      'originalText',
      'nameZh',
      'nameEn',
      'descriptionZh',
      'descriptionEn'
    ],
    ['key', 'name', 'tags']
  );
  for (const field of ['nameZh', 'nameEn', 'descriptionZh', 'descriptionEn']) {
    if (object[field] !== undefined) {
      const text = stringValue(object[field], '/metadata/' + field, true);
      if (text.length > (field.startsWith('name') ? 200 : 8000))
        fail('/metadata/' + field, 'text is too long');
    }
  }
  if (object.summary !== undefined) compatibleTextSchema(1000).parse(object.summary);
  if (object.originalText !== undefined) {
    const original = closedObject(
      object.originalText,
      '/metadata/originalText',
      ['name', 'description', 'summary'],
      []
    );
    for (const [key, value] of Object.entries(original))
      stringValue(value, '/metadata/originalText/' + key, true);
  }
  identifier(object.key, '/metadata/key');
  compatibleTextSchema(200).parse(object.name);
  if (object.description !== undefined) {
    compatibleTextSchema().parse(object.description);
  }
  stringArray(object.tags, '/metadata/tags', identifier);
}

function validateInterface(value: unknown): void {
  const object = closedObject(value, '/interface', ['inputSchemaRef', 'outputSchemaRef']);
  schemaReference(object.inputSchemaRef, '/interface/inputSchemaRef');
  schemaReference(object.outputSchemaRef, '/interface/outputSchemaRef');
}

function validateInstructions(value: unknown): void {
  const object = closedObject(value, '/instructions', ['system', 'guardrails']);
  const system = stringValue(object.system, '/instructions/system');
  rejectPlaintextSecret(system, '/instructions/system');
  stringArray(object.guardrails, '/instructions/guardrails').forEach((guardrail, index) =>
    rejectPlaintextSecret(guardrail, `/instructions/guardrails/${index}`)
  );
}

function validatePluginBindings(value: unknown): void {
  for (const [index, item] of arrayValue(value, '/pluginBindings').entries()) {
    const path = `/pluginBindings/${index}`;
    const object = closedObject(
      item,
      path,
      ['id', 'pluginDependencyId', 'operations', 'packageSource'],
      ['id', 'pluginDependencyId', 'operations']
    );
    identifier(object.id, `${path}/id`);
    identifier(object.pluginDependencyId, `${path}/pluginDependencyId`);
    stringArray(object.operations, `${path}/operations`, identifier);
    if (object.packageSource !== undefined) {
      const source = closedObject(object.packageSource, `${path}/packageSource`, [
        'installationHandle',
        'componentKey'
      ]);
      stringValue(source.installationHandle, `${path}/packageSource/installationHandle`);
      stringValue(source.componentKey, `${path}/packageSource/componentKey`);
    }
  }
}

function validateStateContract(value: unknown): void {
  const contract = closedObject(value, '/stateContract', ['slots']);
  for (const [index, item] of arrayValue(contract.slots, '/stateContract/slots').entries()) {
    const path = `/stateContract/slots/${index}`;
    const slot = closedObject(item, path, ['id', 'schemaRef', 'persistence']);
    identifier(slot.id, `${path}/id`);
    schemaReference(slot.schemaRef, `${path}/schemaRef`);
    enumValue(slot.persistence, `${path}/persistence`, ['execution', 'session', 'durable']);
  }
}

function validateTriggerContract(value: unknown): void {
  const contract = closedObject(value, '/triggerContract', ['triggers']);
  for (const [index, item] of arrayValue(
    contract.triggers,
    '/triggerContract/triggers'
  ).entries()) {
    const path = `/triggerContract/triggers/${index}`;
    const trigger = closedObject(
      item,
      path,
      ['id', 'kind', 'inputSchemaRef', 'http', 'schedule', 'event', 'queue', 'webhook'],
      ['id', 'kind', 'inputSchemaRef']
    );
    identifier(trigger.id, `${path}/id`);
    const kind = enumValue(trigger.kind, `${path}/kind`, TRIGGER_KINDS);
    schemaReference(trigger.inputSchemaRef, `${path}/inputSchemaRef`);
    const expected =
      kind === 'http' ||
      kind === 'schedule' ||
      kind === 'event' ||
      kind === 'queue' ||
      kind === 'webhook'
        ? kind
        : undefined;
    const configured = ['http', 'schedule', 'event', 'queue', 'webhook'].filter(
      (key) => trigger[key] !== undefined
    );
    if (
      (expected === undefined && configured.length !== 0) ||
      (expected !== undefined && (configured.length !== 1 || configured[0] !== expected))
    ) {
      fail(path, `trigger payload does not match kind ${kind}`);
    }
    if (kind === 'http') {
      const http = closedObject(trigger.http, `${path}/http`, ['method', 'path']);
      enumValue(http.method, `${path}/http/method`, ['GET', 'POST']);
      normalizedPath(http.path, `${path}/http/path`);
    } else if (kind === 'schedule') {
      const schedule = closedObject(trigger.schedule, `${path}/schedule`, ['cron', 'timezone']);
      stringValue(schedule.cron, `${path}/schedule/cron`);
      stringValue(schedule.timezone, `${path}/schedule/timezone`);
    } else if (kind === 'event') {
      const event = closedObject(trigger.event, `${path}/event`, ['eventType']);
      identifier(event.eventType, `${path}/event/eventType`);
    } else if (kind === 'queue') {
      const queue = closedObject(trigger.queue, `${path}/queue`, ['messageType']);
      identifier(queue.messageType, `${path}/queue/messageType`);
    } else if (kind === 'webhook') {
      const webhook = closedObject(trigger.webhook, `${path}/webhook`, ['path', 'signaturePolicy']);
      normalizedPath(webhook.path, `${path}/webhook/path`);
      stringValue(webhook.signaturePolicy, `${path}/webhook/signaturePolicy`);
    }
  }
}

function normalizedPath(value: unknown, path: string): string {
  const result = stringValue(value, path);
  if (!result.startsWith('/') || result.includes('//') || result.includes('..')) {
    fail(path, `invalid normalized path ${result}`);
  }
  return result;
}

function validateExecutionRequirements(value: unknown): void {
  const object = closedObject(
    value,
    '/executionRequirements',
    [
      'maxWallTimeSeconds',
      'maxNodeRuns',
      'networkPolicy',
      'sandbox',
      'deploymentTarget',
      'sandboxProvider'
    ],
    ['maxWallTimeSeconds', 'maxNodeRuns', 'networkPolicy']
  );
  integerValue(
    object.maxWallTimeSeconds,
    '/executionRequirements/maxWallTimeSeconds',
    1,
    MAX_DURATION_SECONDS
  );
  integerValue(object.maxNodeRuns, '/executionRequirements/maxNodeRuns', 0);
  enumValue(object.networkPolicy, '/executionRequirements/networkPolicy', ['denied', 'declared']);
  if (object.sandbox !== undefined) {
    booleanValue(object.sandbox, '/executionRequirements/sandbox');
  }
  if (object.deploymentTarget !== undefined) {
    enumValue(object.deploymentTarget, '/executionRequirements/deploymentTarget', [
      'docker',
      'kubernetes'
    ]);
  }
  if (object.sandboxProvider !== undefined) {
    enumValue(object.sandboxProvider, '/executionRequirements/sandboxProvider', [
      'docker',
      'opensandbox'
    ]);
  }
}

function validateConversation(value: unknown): void {
  const object = closedObject(
    value,
    '/conversation',
    ['greeting', 'suggestedQuestions', 'followUp', 'i18n'],
    []
  );
  if (object.greeting !== undefined) {
    const greeting = localizedText(compatibleTextSchema(4000).parse(object.greeting));
    if ([...greeting].length > 4000) {
      fail('/conversation/greeting', 'greeting exceeds maximum length');
    }
  }
  if (object.suggestedQuestions !== undefined) {
    const questions = arrayValue(object.suggestedQuestions, '/conversation/suggestedQuestions');
    if (questions.length > 8) {
      fail('/conversation/suggestedQuestions', 'too many suggested questions');
    }
    for (const [index, item] of questions.entries()) {
      const path = `/conversation/suggestedQuestions/${index}`;
      const question = localizedText(compatibleTextSchema(200).parse(item));
      if (question.trim() === '') {
        fail(path, 'suggested question cannot be blank');
      }
      if ([...question].length > 200) {
        fail(path, 'suggested question exceeds maximum length');
      }
    }
  }
  if (object.followUp !== undefined) {
    const followUp = closedObject(
      object.followUp,
      '/conversation/followUp',
      ['enabled', 'instruction'],
      []
    );
    const enabled =
      followUp.enabled === undefined
        ? false
        : booleanValue(followUp.enabled, '/conversation/followUp/enabled');
    if (followUp.instruction !== undefined) {
      const instruction = stringValue(
        followUp.instruction,
        '/conversation/followUp/instruction',
        true
      );
      if ([...instruction].length > 4000) {
        fail('/conversation/followUp/instruction', 'follow-up instruction exceeds maximum length');
      }
    }
    if (
      enabled &&
      (followUp.instruction === undefined || String(followUp.instruction).trim() === '')
    ) {
      fail('/conversation/followUp/instruction', 'follow-up instruction is required when enabled');
    }
  }
}

function validateExperience(value: unknown): void {
  const object = closedObject(value, '/experience', ['surfaces']);
  for (const [index, item] of arrayValue(object.surfaces, '/experience/surfaces').entries()) {
    const path = `/experience/surfaces/${index}`;
    const surface = closedObject(
      item,
      path,
      ['id', 'kind', 'title', 'serviceName', 'path', 'i18n'],
      ['id', 'kind', 'title']
    );
    identifier(surface.id, `${path}/id`);
    const kind = enumValue(surface.kind, `${path}/kind`, EXPERIENCE_SURFACE_KINDS);
    compatibleTextSchema(200).parse(surface.title);
    if (kind !== 'chat') {
      identifier(surface.serviceName, `${path}/serviceName`);
      normalizedPath(surface.path, `${path}/path`);
    } else {
      if (surface.serviceName !== undefined) {
        identifier(surface.serviceName, `${path}/serviceName`);
      }
      if (surface.path !== undefined) {
        normalizedPath(surface.path, `${path}/path`);
      }
    }
  }
}

function validatePolicies(evaluationValue: unknown, observabilityValue: unknown): void {
  const evaluation = closedObject(evaluationValue, '/evaluationPolicy', ['requiredSuites']);
  stringArray(evaluation.requiredSuites, '/evaluationPolicy/requiredSuites', identifier);
  const observability = closedObject(observabilityValue, '/observabilityPolicy', [
    'traceLevel',
    'logRetentionDays',
    'metrics'
  ]);
  enumValue(observability.traceLevel, '/observabilityPolicy/traceLevel', [
    'none',
    'execution',
    'node'
  ]);
  integerValue(observability.logRetentionDays, '/observabilityPolicy/logRetentionDays', 1);
  stringArray(observability.metrics, '/observabilityPolicy/metrics', identifier);
}

function validateDependencies(value: unknown): void {
  for (const [index, item] of arrayValue(value, '/dependencyRequirements').entries()) {
    const path = `/dependencyRequirements/${index}`;
    const dependency = closedObject(item, path, ['id', 'kind', 'revisionDigest']);
    dependencyIdentifier(dependency.id, `${path}/id`);
    enumValue(dependency.kind, `${path}/kind`, DEPENDENCY_KINDS);
    const digest = stringValue(dependency.revisionDigest, `${path}/revisionDigest`);
    if (!immutableDigestPattern.test(digest) || digest === `sha256:${'0'.repeat(64)}`) {
      fail(`${path}/revisionDigest`, `mutable or invalid revision ${digest}`);
    }
  }
}

function validateGraph(
  value: unknown,
  schemaVersion: typeof AGENT_GRAPH_SCHEMA_VERSION | typeof WORKFLOW_SCHEMA_VERSION,
  allowedNodeKinds: readonly NativeNodeKind[],
  agentGraph: boolean
): void {
  const graph = closedObject(value, '/graph', [
    'schemaVersion',
    'entryNodeId',
    'nodes',
    'controlEdges',
    'schemas',
    'limits'
  ]);
  if (graph.schemaVersion !== schemaVersion) {
    fail('/graph/schemaVersion', `unsupported value ${String(graph.schemaVersion)}`);
  }
  identifier(graph.entryNodeId, '/graph/entryNodeId');
  for (const [index, node] of arrayValue(graph.nodes, '/graph/nodes').entries()) {
    const kind = (node as UnknownObject | null)?.kind;
    if (typeof kind !== 'string' || !allowedNodeKinds.includes(kind as NativeNodeKind)) {
      fail(
        `/graph/nodes/${index}/kind`,
        `node kind ${String(kind)} does not belong to this specification`
      );
    }
    validateNode(node, `/graph/nodes/${index}`, agentGraph);
  }
  for (const [index, edgeValue] of arrayValue(
    graph.controlEdges,
    '/graph/controlEdges'
  ).entries()) {
    const path = `/graph/controlEdges/${index}`;
    const edge = closedObject(edgeValue, path, ['from', 'to']);
    validateEndpoint(edge.from, `${path}/from`);
    validateEndpoint(edge.to, `${path}/to`);
  }
  for (const [index, schemaValue] of arrayValue(graph.schemas, '/graph/schemas').entries()) {
    const path = `/graph/schemas/${index}`;
    const namedSchema = closedObject(schemaValue, path, ['name', 'schema']);
    const name = stringValue(namedSchema.name, `${path}/name`);
    if (!schemaNamePattern.test(name)) {
      fail(`${path}/name`, `invalid schema name ${name}`);
    }
    validateValueSchema(namedSchema.schema, `${path}/schema`);
  }
  const limits = closedObject(graph.limits, '/graph/limits', ['maxNodeRuns', 'maxWallTimeSeconds']);
  integerValue(limits.maxNodeRuns, '/graph/limits/maxNodeRuns', 0);
  integerValue(
    limits.maxWallTimeSeconds,
    '/graph/limits/maxWallTimeSeconds',
    1,
    MAX_DURATION_SECONDS
  );
}

function validateEndpoint(value: unknown, path: string): void {
  const endpoint = closedObject(value, path, ['nodeId', 'port']);
  identifier(endpoint.nodeId, `${path}/nodeId`);
  identifier(endpoint.port, `${path}/port`);
}

function validateNode(value: unknown, path: string, agentGraph: boolean): void {
  const node = closedObject(
    value,
    path,
    [
      'id',
      'displayName',
      'kind',
      'kindVersion',
      'inputs',
      'outputs',
      'config',
      'failurePolicy',
      'i18n'
    ],
    ['id', 'kind', 'kindVersion', 'inputs', 'outputs', 'config', 'failurePolicy']
  );
  identifier(node.id, `${path}/id`);
  if (node.displayName !== undefined) {
    const displayName = Object.values(
      typeof node.displayName === 'object'
        ? (compatibleTextSchema(80).parse(node.displayName) as Record<string, string>)
        : { original: stringValue(node.displayName, `${path}/displayName`, true) }
    ).join('');
    if (typeof node.displayName === 'string' && [...displayName].length > 80) {
      fail(`${path}/displayName`, 'displayName must be at most 80 characters');
    }
    if (
      [...displayName].some((character) => {
        const codePoint = character.codePointAt(0) ?? 0;
        return (
          codePoint <= 0x1f ||
          (codePoint >= 0x7f && codePoint <= 0x9f) ||
          codePoint === 0x2028 ||
          codePoint === 0x2029
        );
      })
    ) {
      fail(`${path}/displayName`, 'displayName must be a single line');
    }
  }
  const kind = enumValue(node.kind, `${path}/kind`, NATIVE_NODE_KINDS);
  if (node.kindVersion !== NODE_KIND_VERSION) {
    fail(`${path}/kindVersion`, `unsupported value ${String(node.kindVersion)}`);
  }
  for (const [index, inputValue] of arrayValue(node.inputs, `${path}/inputs`).entries()) {
    const inputPath = `${path}/inputs/${index}`;
    const input = closedObject(inputValue, inputPath, ['name', 'schemaRef', 'expression']);
    identifier(input.name, `${inputPath}/name`);
    schemaReference(input.schemaRef, `${inputPath}/schemaRef`);
    validateExpression(input.expression, `${inputPath}/expression`);
  }
  for (const [index, outputValue] of arrayValue(node.outputs, `${path}/outputs`).entries()) {
    const outputPath = `${path}/outputs/${index}`;
    const output = closedObject(outputValue, outputPath, ['name', 'schemaRef']);
    identifier(output.name, `${outputPath}/name`);
    schemaReference(output.schemaRef, `${outputPath}/schemaRef`);
  }
  validateNodeConfig(node.config, kind, `${path}/config`);
  const failure = closedObject(
    node.failurePolicy,
    `${path}/failurePolicy`,
    ['mode', 'maxAttempts', 'timeoutSeconds', 'defaults'],
    []
  );
  if (failure.mode !== undefined) {
    enumValue(failure.mode, `${path}/failurePolicy/mode`, FAILURE_MODES);
  }
  if (agentGraph && (failure.mode === 'errorPort' || failure.mode === 'defaultValue')) {
    fail(
      `${path}/failurePolicy/mode`,
      'Agent operations fail the current turn and do not expose Workflow failure routes'
    );
  }
  if (failure.maxAttempts !== undefined) {
    const attempts = integerValue(failure.maxAttempts, `${path}/failurePolicy/maxAttempts`);
    if (attempts > 100) {
      fail(`${path}/failurePolicy/maxAttempts`, 'maximum is 100');
    }
  }
  if (failure.timeoutSeconds !== undefined) {
    integerValue(
      failure.timeoutSeconds,
      `${path}/failurePolicy/timeoutSeconds`,
      0,
      MAX_DURATION_SECONDS
    );
  }
  const defaults =
    failure.defaults === undefined
      ? []
      : arrayValue(failure.defaults, `${path}/failurePolicy/defaults`);
  if (failure.mode !== 'defaultValue') {
    if (defaults.length > 0) {
      fail(
        `${path}/failurePolicy/defaults`,
        'default output values require the defaultValue failure mode'
      );
    }
    return;
  }
  // defaultValue continues the run with a published output envelope, so every
  // declared output must carry a default: a missing port would leave
  // downstream references unresolvable at runtime.
  const declaredOutputs = new Set(
    arrayValue(node.outputs, `${path}/outputs`).map(
      (entry) => (entry as UnknownObject).name as string
    )
  );
  if (declaredOutputs.size === 0 || defaults.length === 0) {
    fail(
      `${path}/failurePolicy/defaults`,
      'defaultValue mode must declare one default per declared output'
    );
    return;
  }
  const defaultsByOutput = new Set<string>();
  for (const [index, entryValue] of defaults.entries()) {
    const entry = closedObject(entryValue, `${path}/failurePolicy/defaults/${index}`, [
      'output',
      'value'
    ]);
    const output = identifier(entry.output, `${path}/failurePolicy/defaults/${index}/output`);
    if (defaultsByOutput.has(output)) {
      fail(`${path}/failurePolicy/defaults/${index}/output`, 'default output names must be unique');
    }
    defaultsByOutput.add(output);
    validateScalarValue(entry.value, `${path}/failurePolicy/defaults/${index}/value`);
  }
  for (const output of declaredOutputs) {
    if (!defaultsByOutput.has(output)) {
      fail(`${path}/failurePolicy/defaults`, 'defaultValue mode must cover every declared output');
      break;
    }
  }
  for (const output of defaultsByOutput) {
    if (!declaredOutputs.has(output)) {
      fail(`${path}/failurePolicy/defaults`, 'defaults may only reference declared outputs');
      break;
    }
  }
}

/**
 * Shared per-aggregation contract of every iterative node (Loop and Batch):
 * closed mode family, normalized unique output names, separator ownership, and
 * a two-part body source reference. Mirrors Go's validateLoopAggregationList.
 */
function validateIterativeAggregations(aggregationsValue: unknown, basePath: string): void {
  for (const [index, aggregationValue] of arrayValue(aggregationsValue, basePath).entries()) {
    const aggregationPath = `${basePath}/${index}`;
    const aggregation = closedObject(
      aggregationValue,
      aggregationPath,
      ['outputName', 'mode', 'sourceReference', 'separator'],
      ['outputName', 'mode', 'sourceReference']
    );
    identifier(aggregation.outputName, `${aggregationPath}/outputName`);
    enumValue(aggregation.mode, `${aggregationPath}/mode`, LOOP_AGGREGATION_MODES);
    if (aggregation.separator !== undefined) {
      const separator = stringValue(aggregation.separator, `${aggregationPath}/separator`);
      if (aggregation.mode !== 'join') {
        fail(`${aggregationPath}/separator`, 'only applies to join aggregation');
      } else if ([...separator].length > 64) {
        fail(`${aggregationPath}/separator`, 'expected at most 64 characters');
      }
    }
    const sourceReference = stringValue(
      aggregation.sourceReference,
      `${aggregationPath}/sourceReference`
    );
    const sourceParts = sourceReference.split('.');
    if (sourceParts.length !== 2 || sourceParts.some((part) => !identifierPattern.test(part))) {
      fail(
        `${aggregationPath}/sourceReference`,
        'expected one normalized body node output reference'
      );
    }
  }
}

function validateNodeConfig(value: unknown, kind: NativeNodeKind, path: string): void {
  const config = closedObject(value, path, NODE_CONFIG_KEYS, []);
  const configured = Object.keys(config);
  const expected = CONFIG_KEY_BY_KIND[kind];
  if (
    (expected === undefined && configured.length !== 0) ||
    (expected !== undefined && (configured.length !== 1 || configured[0] !== expected))
  ) {
    fail(path, `configuration does not match node kind ${kind}`);
  }
  if (expected === undefined) {
    return;
  }
  const payload = config[expected];
  switch (kind) {
    case 'Prompt': {
      const object = closedObject(payload, `${path}/prompt`, ['template']);
      stringValue(object.template, `${path}/prompt/template`);
      return;
    }
    case 'ModelCall': {
      const object = closedObject(
        payload,
        `${path}/modelCall`,
        ['modelDependencyId', 'instructions', 'parameters'],
        ['modelDependencyId']
      );
      dependencyIdentifier(object.modelDependencyId, `${path}/modelCall/modelDependencyId`);
      if (object.instructions !== undefined) {
        stringValue(object.instructions, `${path}/modelCall/instructions`);
      }
      if (object.parameters !== undefined) {
        const parameters = closedObject(
          object.parameters,
          `${path}/modelCall/parameters`,
          [
            'temperatureMilli',
            'topPMilli',
            'maxOutputTokens',
            'frequencyPenaltyMilli',
            'presencePenaltyMilli',
            'topK',
            'responseFormat'
          ],
          []
        );
        if (parameters.temperatureMilli !== undefined) {
          const temperature = integerValue(
            parameters.temperatureMilli,
            `${path}/modelCall/parameters/temperatureMilli`,
            0
          );
          if (temperature > 2000) {
            fail(
              `${path}/modelCall/parameters/temperatureMilli`,
              'temperatureMilli must be in [0, 2000]'
            );
          }
        }
        if (parameters.topPMilli !== undefined) {
          const topP = integerValue(
            parameters.topPMilli,
            `${path}/modelCall/parameters/topPMilli`,
            0
          );
          if (topP > 1000) {
            fail(`${path}/modelCall/parameters/topPMilli`, 'topPMilli must be in [0, 1000]');
          }
        }
        if (parameters.maxOutputTokens !== undefined) {
          const maxTokens = integerValue(
            parameters.maxOutputTokens,
            `${path}/modelCall/parameters/maxOutputTokens`,
            0
          );
          if (maxTokens > 1_000_000) {
            fail(
              `${path}/modelCall/parameters/maxOutputTokens`,
              'maxOutputTokens must be in [0, 1000000]'
            );
          }
        }
        if (parameters.frequencyPenaltyMilli !== undefined) {
          const penalty = integerValue(
            parameters.frequencyPenaltyMilli,
            `${path}/modelCall/parameters/frequencyPenaltyMilli`,
            -2000
          );
          if (penalty > 2000) {
            fail(
              `${path}/modelCall/parameters/frequencyPenaltyMilli`,
              'frequencyPenaltyMilli must be in [-2000, 2000]'
            );
          }
        }
        if (parameters.presencePenaltyMilli !== undefined) {
          const penalty = integerValue(
            parameters.presencePenaltyMilli,
            `${path}/modelCall/parameters/presencePenaltyMilli`,
            -2000
          );
          if (penalty > 2000) {
            fail(
              `${path}/modelCall/parameters/presencePenaltyMilli`,
              'presencePenaltyMilli must be in [-2000, 2000]'
            );
          }
        }
        if (parameters.topK !== undefined) {
          const topK = integerValue(parameters.topK, `${path}/modelCall/parameters/topK`, 0);
          if (topK > 1000) {
            fail(`${path}/modelCall/parameters/topK`, 'topK must be in [0, 1000]');
          }
        }
        if (parameters.responseFormat !== undefined) {
          const format = stringValue(
            parameters.responseFormat,
            `${path}/modelCall/parameters/responseFormat`
          );
          if (format !== 'text' && format !== 'json_object') {
            fail(
              `${path}/modelCall/parameters/responseFormat`,
              'responseFormat must be text or json_object'
            );
          }
        }
      }
      return;
    }
    case 'AgentStep': {
      const object = closedObject(
        payload,
        `${path}/agentStep`,
        ['modelDependencyId', 'instructions', 'tools', 'maxTurns', 'parameters'],
        ['modelDependencyId', 'instructions', 'tools']
      );
      dependencyIdentifier(object.modelDependencyId, `${path}/agentStep/modelDependencyId`);
      const instructions = stringValue(object.instructions, `${path}/agentStep/instructions`);
      if (!instructions.trim()) {
        fail(`${path}/agentStep/instructions`, 'instructions must not be empty');
      }
      const tools = arrayValue(object.tools, `${path}/agentStep/tools`);
      const seen = new Set<string>();
      tools.forEach((tool, index) => {
        const toolPath = `${path}/agentStep/tools/${index}`;
        const item = closedObject(tool, toolPath, ['pluginBindingId', 'operation', 'description']);
        const bindingId = identifier(item.pluginBindingId, `${toolPath}/pluginBindingId`);
        const operation = identifier(item.operation, `${toolPath}/operation`);
        const description = stringValue(item.description, `${toolPath}/description`);
        if (!description.trim() || [...description].length > 1024) {
          fail(`${toolPath}/description`, 'description must be between 1 and 1024 characters');
        }
        const identity = `${bindingId}\0${operation}`;
        if (seen.has(identity)) {
          fail(toolPath, 'agent tools must be unique');
        }
        seen.add(identity);
      });
      if (object.maxTurns !== undefined) {
        integerValue(object.maxTurns, `${path}/agentStep/maxTurns`, 0);
      }
      if (object.parameters !== undefined) {
        const parameters = closedObject(
          object.parameters,
          `${path}/agentStep/parameters`,
          [
            'temperatureMilli',
            'topPMilli',
            'maxOutputTokens',
            'frequencyPenaltyMilli',
            'presencePenaltyMilli',
            'topK',
            'responseFormat'
          ],
          []
        );
        if (
          parameters.temperatureMilli !== undefined &&
          integerValue(
            parameters.temperatureMilli,
            `${path}/agentStep/parameters/temperatureMilli`,
            0
          ) > 2000
        ) {
          fail(
            `${path}/agentStep/parameters/temperatureMilli`,
            'temperatureMilli must be in [0, 2000]'
          );
        }
        if (
          parameters.topPMilli !== undefined &&
          integerValue(parameters.topPMilli, `${path}/agentStep/parameters/topPMilli`, 0) > 1000
        ) {
          fail(`${path}/agentStep/parameters/topPMilli`, 'topPMilli must be in [0, 1000]');
        }
        if (
          parameters.maxOutputTokens !== undefined &&
          integerValue(
            parameters.maxOutputTokens,
            `${path}/agentStep/parameters/maxOutputTokens`,
            0
          ) > 1_000_000
        ) {
          fail(
            `${path}/agentStep/parameters/maxOutputTokens`,
            'maxOutputTokens must be in [0, 1000000]'
          );
        }
        if (
          parameters.frequencyPenaltyMilli !== undefined &&
          integerValue(
            parameters.frequencyPenaltyMilli,
            `${path}/agentStep/parameters/frequencyPenaltyMilli`,
            -2000
          ) > 2000
        ) {
          fail(
            `${path}/agentStep/parameters/frequencyPenaltyMilli`,
            'frequencyPenaltyMilli must be in [-2000, 2000]'
          );
        }
        if (
          parameters.presencePenaltyMilli !== undefined &&
          integerValue(
            parameters.presencePenaltyMilli,
            `${path}/agentStep/parameters/presencePenaltyMilli`,
            -2000
          ) > 2000
        ) {
          fail(
            `${path}/agentStep/parameters/presencePenaltyMilli`,
            'presencePenaltyMilli must be in [-2000, 2000]'
          );
        }
        if (
          parameters.topK !== undefined &&
          integerValue(parameters.topK, `${path}/agentStep/parameters/topK`, 0) > 1000
        ) {
          fail(`${path}/agentStep/parameters/topK`, 'topK must be in [0, 1000]');
        }
        if (parameters.responseFormat !== undefined) {
          const format = stringValue(
            parameters.responseFormat,
            `${path}/agentStep/parameters/responseFormat`
          );
          if (format !== 'text' && format !== 'json_object') {
            fail(
              `${path}/agentStep/parameters/responseFormat`,
              'responseFormat must be text or json_object'
            );
          }
        }
      }
      return;
    }
    case 'Transform': {
      const object = closedObject(payload, `${path}/transform`, ['expression']);
      validateExpression(object.expression, `${path}/transform/expression`);
      return;
    }
    case 'Text': {
      const object = closedObject(
        payload,
        `${path}/text`,
        ['input', 'op', 'separator', 'oldValue', 'newValue', 'pattern', 'flags'],
        ['input', 'op']
      );
      validateExpression(object.input, `${path}/text/input`);
      const op = enumValue(object.op, `${path}/text/op`, TEXT_OPERATIONS);
      if (object.separator !== undefined) {
        const separator = stringValue(object.separator, `${path}/text/separator`, true);
        if (op !== 'split' && op !== 'join') {
          fail(`${path}/text/separator`, 'only applies to split or join');
        }
        if ([...separator].length > 64) {
          fail(`${path}/text/separator`, 'expected at most 64 characters');
        }
      }
      if (object.oldValue !== undefined || object.newValue !== undefined) {
        if (op !== 'replace') {
          fail(`${path}/text`, 'oldValue and newValue only apply to replace');
        }
        const oldValue = stringValue(object.oldValue, `${path}/text/oldValue`);
        if ([...oldValue].length > 512) {
          fail(`${path}/text/oldValue`, 'expected at most 512 characters');
        }
        // `newValue` is optional by contract: an omitted value means the same
        // thing as an empty replacement (delete the matched text).  Only
        // validate it when it is actually present; otherwise legacy drafts
        // containing `{ oldValue, op: 'replace' }` are rejected as if they
        // contained a non-string value.
        const newValue =
          object.newValue === undefined
            ? ''
            : stringValue(object.newValue, `${path}/text/newValue`, true);
        if ([...newValue].length > 512) {
          fail(`${path}/text/newValue`, 'expected at most 512 characters');
        }
      }
      if (object.pattern !== undefined || object.flags !== undefined) {
        if (op !== 'regexExtract') {
          fail(`${path}/text`, 'pattern and flags only apply to regexExtract');
        }
        const pattern = stringValue(object.pattern, `${path}/text/pattern`);
        if ([...pattern].length > 256) {
          fail(`${path}/text/pattern`, 'expected at most 256 characters');
        }
        validateCommonRegexSubset(pattern, `${path}/text/pattern`);
        const flags = stringValue(object.flags, `${path}/text/flags`, true);
        if (flags !== '' && flags !== 'i') {
          fail(`${path}/text/flags`, `unsupported value ${flags}`);
        }
        try {
          new RegExp(pattern, flags);
        } catch {
          fail(`${path}/text/pattern`, 'pattern is not a valid regular expression');
        }
      }
      return;
    }
    case 'Json': {
      const object = closedObject(
        payload,
        `${path}/json`,
        ['input', 'op', 'schema'],
        ['input', 'op']
      );
      validateExpression(object.input, `${path}/json/input`);
      const op = enumValue(object.op, `${path}/json/op`, JSON_OPERATIONS);
      if (object.schema !== undefined) {
        if (op !== 'parse') {
          fail(`${path}/json/schema`, 'only applies to parse');
        }
        validateValueSchema(object.schema, `${path}/json/schema`);
      } else if (op === 'parse') {
        fail(`${path}/json/schema`, 'required property is missing');
      }
      return;
    }
    case 'Condition':
      validateBranches(payload, `${path}/condition`, 'branches');
      return;
    case 'Router':
      validateBranches(payload, `${path}/router`, 'routes');
      return;
    case 'Loop': {
      const object = closedObject(payload, `${path}/loop`, [
        'collection',
        'itemName',
        'itemKey',
        'maxIterations',
        'maxConcurrency',
        'aggregations'
      ]);
      validateExpression(object.collection, `${path}/loop/collection`);
      const itemName = identifier(object.itemName, `${path}/loop/itemName`);
      if (itemName === 'index') {
        fail(`${path}/loop/itemName`, 'index is a reserved loop local');
      }
      validateExpression(object.itemKey, `${path}/loop/itemKey`);
      integerValue(object.maxIterations, `${path}/loop/maxIterations`, 0);
      integerValue(object.maxConcurrency, `${path}/loop/maxConcurrency`, 1);
      validateIterativeAggregations(object.aggregations, `${path}/loop/aggregations`);
      return;
    }
    case 'Batch': {
      const object = closedObject(payload, `${path}/batch`, [
        'collection',
        'itemName',
        'batchSize',
        'maxBatches',
        'aggregations'
      ]);
      validateExpression(object.collection, `${path}/batch/collection`);
      const itemName = identifier(object.itemName, `${path}/batch/itemName`);
      if (itemName === 'index') {
        fail(`${path}/batch/itemName`, 'index is a reserved loop local');
      }
      integerValue(object.batchSize, `${path}/batch/batchSize`, 1, 64);
      integerValue(object.maxBatches, `${path}/batch/maxBatches`, 0);
      validateIterativeAggregations(object.aggregations, `${path}/batch/aggregations`);
      return;
    }
    case 'Question': {
      const object = closedObject(payload, `${path}/question`, [
        'question',
        'options',
        'timeoutSeconds'
      ]);
      validateExpression(object.question, `${path}/question/question`);
      const options = stringArray(object.options, `${path}/question/options`);
      if (options.length > 10) {
        fail(`${path}/question/options`, 'at most 10 options are allowed');
      }
      const seenOptions = new Set<string>();
      for (const option of options) {
        const trimmed = option.trim();
        if (trimmed.length < 1) {
          fail(`${path}/question/options`, 'options must not be blank');
        }
        if (option.length > 200) {
          fail(`${path}/question/options`, 'each option is limited to 200 characters');
        }
        if (seenOptions.has(trimmed)) {
          fail(`${path}/question/options`, 'options must be unique');
        }
        seenOptions.add(trimmed);
      }
      integerValue(object.timeoutSeconds, `${path}/question/timeoutSeconds`, 1, 86400);
      return;
    }
    case 'ToolLoop': {
      const object = closedObject(payload, `${path}/toolLoop`, ['maxTurns', 'toolCalls']);
      integerValue(object.maxTurns, `${path}/toolLoop/maxTurns`, 0);
      validateExpression(object.toolCalls, `${path}/toolLoop/toolCalls`);
      return;
    }
    case 'VariableAggregator': {
      const object = closedObject(payload, `${path}/variableAggregator`, ['groups']);
      const groups = arrayValue(object.groups, `${path}/variableAggregator/groups`);
      if (groups.length === 0) {
        fail(`${path}/variableAggregator/groups`, 'expected at least one aggregation group');
      }
      for (const [groupIndex, groupValue] of groups.entries()) {
        const groupPath = `${path}/variableAggregator/groups/${groupIndex}`;
        const group = closedObject(groupValue, groupPath, ['outputName', 'sources']);
        identifier(group.outputName, `${groupPath}/outputName`);
        const sources = arrayValue(group.sources, `${groupPath}/sources`);
        if (sources.length === 0) {
          fail(`${groupPath}/sources`, 'expected at least one source reference');
        }
        for (const [sourceIndex, sourceValue] of sources.entries()) {
          const sourcePath = `${groupPath}/sources/${sourceIndex}`;
          const sourceReference = stringValue(sourceValue, sourcePath);
          const sourceParts = sourceReference.split('.');
          if (
            sourceParts.length !== 2 ||
            sourceParts.some((part) => !identifierPattern.test(part))
          ) {
            fail(sourcePath, 'expected one normalized node output reference');
          }
        }
      }
      return;
    }
    case 'IntentDetector': {
      const object = closedObject(payload, `${path}/intentDetector`, [
        'modelDependencyId',
        'intents',
        'defaultPort'
      ]);
      dependencyIdentifier(object.modelDependencyId, `${path}/intentDetector/modelDependencyId`);
      const defaultPort = identifier(object.defaultPort, `${path}/intentDetector/defaultPort`);
      if (defaultPort === 'error') {
        fail(`${path}/intentDetector/defaultPort`, 'error is a reserved control port');
      }
      const intents = arrayValue(object.intents, `${path}/intentDetector/intents`);
      if (intents.length === 0) {
        fail(`${path}/intentDetector/intents`, 'expected at least one intent');
      }
      const seen = new Set<string>();
      for (const [index, intentValue] of intents.entries()) {
        const intentPath = `${path}/intentDetector/intents/${index}`;
        const intent = closedObject(
          intentValue,
          intentPath,
          ['name', 'description', 'examples'],
          ['name']
        );
        const name = identifier(intent.name, `${intentPath}/name`);
        if (name === 'error') {
          fail(`${intentPath}/name`, 'error is a reserved control port');
        }
        if (name === defaultPort) {
          fail(`${intentPath}/name`, 'intent name must not equal defaultPort');
        }
        if (seen.has(name)) {
          fail(`${intentPath}/name`, 'intent names must be unique');
        }
        seen.add(name);
        if (intent.description !== undefined) {
          const description = stringValue(intent.description, `${intentPath}/description`, true);
          if ([...description].length > 2000) {
            fail(`${intentPath}/description`, 'description must be at most 2000 characters');
          }
        }
        if (intent.examples !== undefined) {
          const examples = stringArray(
            intent.examples,
            `${intentPath}/examples`,
            (item, itemPath) => stringValue(item, itemPath, true)
          );
          if (examples.length > 10) {
            fail(`${intentPath}/examples`, 'expected at most 10 examples');
          }
          for (const [exampleIndex, example] of examples.entries()) {
            if ([...example].length > 500) {
              fail(
                `${intentPath}/examples/${exampleIndex}`,
                'example must be at most 500 characters'
              );
            }
          }
        }
      }
      return;
    }
    case 'Parallel': {
      const object = closedObject(payload, `${path}/parallel`, ['branches', 'joinNodeId']);
      stringArray(object.branches, `${path}/parallel/branches`, identifier).forEach(
        (branch, index) => {
          if (branch === 'error') {
            fail(`${path}/parallel/branches/${index}`, 'error is a reserved control port');
          }
        }
      );
      identifier(object.joinNodeId, `${path}/parallel/joinNodeId`);
      return;
    }
    case 'Join': {
      const object = closedObject(payload, `${path}/join`, [
        'sourceNodeId',
        'mode',
        'branches',
        'merges'
      ]);
      identifier(object.sourceNodeId, `${path}/join/sourceNodeId`);
      enumValue(object.mode, `${path}/join/mode`, ['all', 'any']);
      stringArray(object.branches, `${path}/join/branches`, identifier);
      for (const [mergeIndex, mergeValue] of arrayValue(
        object.merges,
        `${path}/join/merges`
      ).entries()) {
        const mergePath = `${path}/join/merges/${mergeIndex}`;
        const merge = closedObject(mergeValue, mergePath, ['outputName', 'strategy', 'sources']);
        identifier(merge.outputName, `${mergePath}/outputName`);
        enumValue(merge.strategy, `${mergePath}/strategy`, JOIN_MERGE_STRATEGIES);
        for (const [sourceIndex, sourceValue] of arrayValue(
          merge.sources,
          `${mergePath}/sources`
        ).entries()) {
          const sourcePath = `${mergePath}/sources/${sourceIndex}`;
          const source = closedObject(sourceValue, sourcePath, ['branch', 'sourceReference']);
          identifier(source.branch, `${sourcePath}/branch`);
          const sourceReference = stringValue(
            source.sourceReference,
            `${sourcePath}/sourceReference`
          );
          const sourceParts = sourceReference.split('.');
          if (
            sourceParts.length !== 2 ||
            sourceParts.some((part) => !identifierPattern.test(part))
          ) {
            fail(
              `${sourcePath}/sourceReference`,
              'expected one normalized branch node output reference'
            );
          }
        }
      }
      return;
    }
    case 'PluginCall': {
      const object = closedObject(payload, `${path}/pluginCall`, ['pluginBindingId', 'operation']);
      identifier(object.pluginBindingId, `${path}/pluginCall/pluginBindingId`);
      identifier(object.operation, `${path}/pluginCall/operation`);
      return;
    }
    case 'WebhookCall':
    case 'SendEmail':
    case 'SendMessage':
    case 'DocumentOperation':
    case 'SpreadsheetOperation': {
      const object = closedObject(
        payload,
        `${path}/enterpriseAction`,
        ['setupMode', 'connectionId', 'endpoint', 'method', 'pluginBindingId', 'operation'],
        ['setupMode', 'operation']
      );
      const mode = enumValue(object.setupMode, `${path}/enterpriseAction/setupMode`, [
        'connection',
        'direct',
        'extension'
      ]);
      identifier(object.operation, `${path}/enterpriseAction/operation`);
      if (mode === 'connection') {
        identifier(object.connectionId, `${path}/enterpriseAction/connectionId`);
      } else if (mode === 'extension') {
        identifier(object.pluginBindingId, `${path}/enterpriseAction/pluginBindingId`);
      } else {
        if (kind !== 'WebhookCall') {
          fail(
            `${path}/enterpriseAction/setupMode`,
            'direct mode is supported only by WebhookCall'
          );
        }
        const endpoint = stringValue(object.endpoint, `${path}/enterpriseAction/endpoint`, true);
        if (endpoint !== '' && !endpoint.startsWith('https://')) {
          fail(`${path}/enterpriseAction/endpoint`, 'direct webhook endpoint must use https');
        }
        enumValue(object.method, `${path}/enterpriseAction/method`, ['POST', 'PUT', 'PATCH']);
      }
      return;
    }
    case 'KnowledgeRetrieve': {
      const object = closedObject(payload, `${path}/knowledgeRetrieve`, [
        'pluginBindingId',
        'operation'
      ]);
      identifier(object.pluginBindingId, `${path}/knowledgeRetrieve/pluginBindingId`);
      identifier(object.operation, `${path}/knowledgeRetrieve/operation`);
      return;
    }
    case 'AuthorizationProbe': {
      const object = closedObject(payload, `${path}/authorizationProbe`, ['scenario']);
      enumValue(object.scenario, `${path}/authorizationProbe/scenario`, ['allow', 'ask', 'deny']);
      return;
    }
    case 'MemoryRead':
      validateIdentifierConfig(payload, `${path}/memoryRead`, 'stateSlotId');
      return;
    case 'MemoryWrite':
      validateIdentifierConfig(payload, `${path}/memoryWrite`, 'stateSlotId');
      return;
    case 'AgentCall': {
      const object = closedObject(payload, `${path}/agentCall`, ['agentDependencyId', 'mode']);
      identifier(object.agentDependencyId, `${path}/agentCall/agentDependencyId`);
      enumValue(object.mode, `${path}/agentCall/mode`, ['synchronous', 'asynchronous']);
      return;
    }
    case 'SubWorkflow': {
      const object = closedObject(
        payload,
        `${path}/subWorkflow`,
        ['workflowDependencyId', 'mode', 'compensation'],
        ['workflowDependencyId']
      );
      identifier(object.workflowDependencyId, `${path}/subWorkflow/workflowDependencyId`);
      if (object.mode !== undefined) {
        enumValue(object.mode, `${path}/subWorkflow/mode`, ['synchronous', 'asynchronous']);
      }
      if (object.compensation !== undefined) {
        const compensation = closedObject(object.compensation, `${path}/subWorkflow/compensation`, [
          'workflowDependencyId'
        ]);
        identifier(
          compensation.workflowDependencyId,
          `${path}/subWorkflow/compensation/workflowDependencyId`
        );
      }
      return;
    }
    case 'HumanApproval': {
      const object = closedObject(
        payload,
        `${path}/humanApproval`,
        ['policyRef', 'approverUserIds', 'approvalMode', 'timeoutSeconds'],
        ['policyRef', 'timeoutSeconds']
      );
      stringValue(object.policyRef, `${path}/humanApproval/policyRef`);
      const approvers =
        object.approverUserIds === undefined
          ? []
          : arrayValue(object.approverUserIds, `${path}/humanApproval/approverUserIds`);
      const seenApprovers = new Set<string>();
      for (const [index, value] of approvers.entries()) {
        const approver = dependencyIdentifier(
          value,
          `${path}/humanApproval/approverUserIds/${index}`
        );
        if (seenApprovers.has(approver)) {
          fail(
            `${path}/humanApproval/approverUserIds/${index}`,
            'approver user ids must be unique'
          );
        }
        seenApprovers.add(approver);
      }
      if (object.approvalMode !== undefined) {
        enumValue(object.approvalMode, `${path}/humanApproval/approvalMode`, ['any', 'all']);
      }
      integerValue(
        object.timeoutSeconds,
        `${path}/humanApproval/timeoutSeconds`,
        1,
        MAX_DURATION_SECONDS
      );
      return;
    }
    case 'Wait': {
      const object = closedObject(
        payload,
        `${path}/wait`,
        ['durationSeconds', 'timeoutSeconds'],
        ['timeoutSeconds']
      );
      const duration =
        object.durationSeconds === undefined
          ? 0
          : integerValue(
              object.durationSeconds,
              `${path}/wait/durationSeconds`,
              0,
              MAX_DURATION_SECONDS
            );
      const timeout = integerValue(
        object.timeoutSeconds,
        `${path}/wait/timeoutSeconds`,
        1,
        MAX_DURATION_SECONDS
      );
      if (duration > timeout) {
        fail(`${path}/wait/durationSeconds`, 'cannot exceed timeoutSeconds');
      }
      return;
    }
    case 'Schedule': {
      const object = closedObject(payload, `${path}/schedule`, ['cron', 'timezone']);
      stringValue(object.cron, `${path}/schedule/cron`);
      stringValue(object.timezone, `${path}/schedule/timezone`);
      return;
    }
    case 'EventReceive': {
      const object = closedObject(payload, `${path}/eventReceive`, ['eventType', 'timeoutSeconds']);
      identifier(object.eventType, `${path}/eventReceive/eventType`);
      integerValue(
        object.timeoutSeconds,
        `${path}/eventReceive/timeoutSeconds`,
        1,
        MAX_DURATION_SECONDS
      );
      return;
    }
    case 'Checkpoint':
      validateIdentifierConfig(payload, `${path}/checkpoint`, 'name');
      return;
    case 'Compensate':
      validateIdentifierConfig(payload, `${path}/compensate`, 'targetNodeId');
      return;
    case 'ArtifactExecution':
      validateArtifactExecution(payload, `${path}/artifactExecution`);
      return;
  }
}

function validateIdentifierConfig(value: unknown, path: string, property: string): void {
  const object = closedObject(value, path, [property]);
  identifier(object[property], `${path}/${property}`);
}

function validateBranches(
  value: unknown,
  path: string,
  collectionKey: 'branches' | 'routes'
): void {
  const object = closedObject(value, path, ['selectionMode', collectionKey, 'defaultPort']);
  enumValue(object.selectionMode, `${path}/selectionMode`, PREDICATE_SELECTION_MODES);
  const defaultPort = identifier(object.defaultPort, `${path}/defaultPort`);
  if (defaultPort === 'error') {
    fail(`${path}/defaultPort`, 'error is a reserved control port');
  }
  for (const [index, branchValue] of arrayValue(
    object[collectionKey],
    `${path}/${collectionKey}`
  ).entries()) {
    const branchPath = `${path}/${collectionKey}/${index}`;
    const branch = closedObject(branchValue, branchPath, ['name', 'predicate']);
    const name = identifier(branch.name, `${branchPath}/name`);
    if (name === 'error') {
      fail(`${branchPath}/name`, 'error is a reserved control port');
    }
    validateExpression(branch.predicate, `${branchPath}/predicate`);
  }
}

function validateArtifactExecution(value: unknown, path: string): void {
  const object = closedObject(value, path, [
    'artifactDependencyId',
    'serviceName',
    'configuration'
  ]);
  identifier(object.artifactDependencyId, `${path}/artifactDependencyId`);
  identifier(object.serviceName, `${path}/serviceName`);
  for (const [index, bindingValue] of arrayValue(
    object.configuration,
    `${path}/configuration`
  ).entries()) {
    const bindingPath = `${path}/configuration/${index}`;
    const binding = closedObject(
      bindingValue,
      bindingPath,
      ['name', 'value', 'secretRef'],
      ['name']
    );
    const name = stringValue(binding.name, `${bindingPath}/name`);
    if (!environmentNamePattern.test(name)) {
      fail(`${bindingPath}/name`, `invalid environment binding ${name}`);
    }
    const hasValue = binding.value !== undefined;
    const hasSecret = binding.secretRef !== undefined;
    if (hasValue === hasSecret) {
      fail(bindingPath, 'exactly one of value or secretRef is required');
    }
    if (hasValue) {
      validateExpression(binding.value, `${bindingPath}/value`);
      if (
        /SECRET|PASSWORD|TOKEN|PRIVATE_KEY|CREDENTIAL|API_KEY|ACCESS_KEY|AUTH/.test(name) ||
        expressionContainsPlaintextSecret(binding.value as Expression)
      ) {
        fail(bindingPath, `plaintext secret configuration ${name} is forbidden`);
      }
    } else {
      const secretRef = stringValue(binding.secretRef, `${bindingPath}/secretRef`);
      if (!governedSecretReferencePattern.test(secretRef)) {
        fail(`${bindingPath}/secretRef`, 'expected a governed secret:// reference');
      }
    }
  }
}

function validateExpression(value: unknown, path: string): asserts value is Expression {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(path, 'expected an object');
  }
  const candidate = value as UnknownObject;
  const kind = enumValue(candidate.kind, `${path}/kind`, EXPRESSION_KINDS);
  const expression = closedObject(value, path, ['kind', ...EXPRESSION_KINDS], ['kind']);
  const payloads = EXPRESSION_KINDS.filter((candidate) => expression[candidate] !== undefined);
  if (payloads.length !== 1 || payloads[0] !== kind) {
    fail(path, `expression payload does not match kind ${kind}`);
  }
  const payload = expression[kind];
  switch (kind) {
    case 'literal': {
      const literal = closedObject(payload, `${path}/literal`, ['value']);
      validateScalarValue(literal.value, `${path}/literal/value`);
      return;
    }
    case 'ref': {
      const ref = closedObject(payload, `${path}/ref`, ['reference']);
      stringValue(ref.reference, `${path}/ref/reference`);
      return;
    }
    case 'object': {
      const object = closedObject(payload, `${path}/object`, ['fields']);
      for (const [index, fieldValue] of arrayValue(
        object.fields,
        `${path}/object/fields`
      ).entries()) {
        const fieldPath = `${path}/object/fields/${index}`;
        const field = closedObject(fieldValue, fieldPath, ['name', 'value']);
        schemaPropertyName(field.name, `${fieldPath}/name`);
        validateExpression(field.value, `${fieldPath}/value`);
      }
      return;
    }
    case 'array': {
      const array = closedObject(payload, `${path}/array`, ['items']);
      arrayValue(array.items, `${path}/array/items`).forEach((item, index) =>
        validateExpression(item, `${path}/array/items/${index}`)
      );
      return;
    }
    case 'select': {
      const select = closedObject(payload, `${path}/select`, ['source', 'path']);
      validateExpression(select.source, `${path}/select/source`);
      stringArray(select.path, `${path}/select/path`, schemaPropertyName);
      return;
    }
    case 'coalesce': {
      const coalesce = closedObject(payload, `${path}/coalesce`, ['values']);
      const values = arrayValue(coalesce.values, `${path}/coalesce/values`);
      if (values.length < 2) {
        fail(`${path}/coalesce/values`, 'at least two values are required');
      }
      values.forEach((item, index) => validateExpression(item, `${path}/coalesce/values/${index}`));
      return;
    }
    case 'compare': {
      const compare = closedObject(payload, `${path}/compare`, ['operator', 'left', 'right']);
      enumValue(compare.operator, `${path}/compare/operator`, [
        'eq',
        'ne',
        'lt',
        'lte',
        'gt',
        'gte'
      ]);
      validateExpression(compare.left, `${path}/compare/left`);
      validateExpression(compare.right, `${path}/compare/right`);
      return;
    }
    case 'boolean': {
      const boolean = closedObject(payload, `${path}/boolean`, ['operator', 'operands']);
      const operator = enumValue(boolean.operator, `${path}/boolean/operator`, [
        'and',
        'or',
        'not'
      ]);
      const operands = arrayValue(boolean.operands, `${path}/boolean/operands`);
      if (
        (operator === 'not' && operands.length !== 1) ||
        (operator !== 'not' && operands.length < 2)
      ) {
        fail(`${path}/boolean/operands`, `invalid ${operator} arity`);
      }
      operands.forEach((item, index) =>
        validateExpression(item, `${path}/boolean/operands/${index}`)
      );
      return;
    }
    case 'map': {
      const map = closedObject(payload, `${path}/map`, ['source', 'itemName', 'value']);
      validateExpression(map.source, `${path}/map/source`);
      const itemName = identifier(map.itemName, `${path}/map/itemName`);
      if (itemName === 'index') {
        fail(`${path}/map/itemName`, 'index is a reserved map local');
      }
      validateExpression(map.value, `${path}/map/value`);
    }
  }
}

function validateScalarValue(value: unknown, path: string): asserts value is ScalarValue {
  const scalar = closedObject(
    value,
    path,
    ['kind', 'boolean', 'integer', 'number', 'string'],
    ['kind']
  );
  const kind = enumValue(scalar.kind, `${path}/kind`, [
    'null',
    'boolean',
    'integer',
    'number',
    'string'
  ]);
  const valueKeys = ['boolean', 'integer', 'number', 'string'].filter(
    (key) => scalar[key] !== undefined
  );
  const expected = kind === 'null' ? undefined : kind;
  if (valueKeys.some((key) => key !== expected)) {
    fail(path, `scalar payload does not match kind ${kind}`);
  }
  if (kind === 'boolean' && scalar.boolean !== undefined) {
    booleanValue(scalar.boolean, `${path}/boolean`);
  } else if (kind === 'integer' && scalar.integer !== undefined) {
    if (!Number.isSafeInteger(scalar.integer)) {
      fail(`${path}/integer`, 'expected a safe integer');
    }
  } else if (kind === 'number') {
    const number = stringValue(scalar.number, `${path}/number`);
    if (!canonicalNumberPattern.test(number)) {
      fail(`${path}/number`, `non-canonical decimal ${number}`);
    }
  } else if (kind === 'string' && scalar.string !== undefined) {
    stringValue(scalar.string, `${path}/string`, true);
  }
}

function validateValueSchema(value: unknown, path: string): asserts value is ValueSchema {
  const schema = closedObject(
    value,
    path,
    [
      'type',
      'description',
      'presentation',
      'nullable',
      'format',
      'enum',
      'properties',
      'required',
      'items'
    ],
    ['type', 'enum', 'properties', 'required']
  );
  const type = enumValue(schema.type, `${path}/type`, [
    'null',
    'boolean',
    'integer',
    'number',
    'string',
    'object',
    'array'
  ]);
  if (schema.presentation !== undefined) {
    const presentation = closedObject(
      schema.presentation,
      path + '/presentation',
      ['label', 'help', 'placeholder', 'options', 'i18n'],
      []
    );
    for (const field of ['label', 'help', 'placeholder'])
      if (presentation[field] !== undefined)
        compatibleTextSchema(field === 'help' ? 8000 : 300).parse(presentation[field]);
    if (presentation.options !== undefined)
      for (const [index, item] of arrayValue(
        presentation.options,
        path + '/presentation/options'
      ).entries()) {
        const option = closedObject(item, path + '/presentation/options/' + index, [
          'value',
          'label',
          'i18n'
        ]);
        if (option.value !== null && !['string', 'number', 'boolean'].includes(typeof option.value))
          fail(path + '/presentation/options/' + index, 'option value must be scalar');
        compatibleTextSchema(300).parse(option.label);
      }
  }
  if (schema.description !== undefined) {
    const description = stringValue(schema.description, `${path}/description`, true);
    if ([...description].length > 500) {
      fail(`${path}/description`, 'description must be at most 500 characters');
    }
  }
  if (schema.nullable !== undefined) {
    const nullable = booleanValue(schema.nullable, `${path}/nullable`);
    if (type === 'null' && nullable) {
      fail(`${path}/nullable`, 'null schema cannot redundantly declare nullable');
    }
  }
  if (schema.format !== undefined) {
    const format = enumValue(schema.format, `${path}/format`, SCHEMA_FORMATS);
    if (type !== 'string' && format !== '') {
      fail(`${path}/format`, 'schema formats are only valid for string schemas');
    }
  }
  const enumKeys = new Set<string>();
  for (const [index, item] of arrayValue(schema.enum, `${path}/enum`).entries()) {
    const enumPath = `${path}/enum/${index}`;
    validateScalarValue(item, enumPath);
    const scalar = item as ScalarValue;
    const matches =
      (type === 'null' && scalar.kind === 'null') ||
      (type === 'boolean' && scalar.kind === 'boolean') ||
      (type === 'integer' && scalar.kind === 'integer') ||
      (type === 'number' && (scalar.kind === 'number' || scalar.kind === 'integer')) ||
      (type === 'string' && scalar.kind === 'string');
    if (!matches) {
      fail(enumPath, `enum scalar ${scalar.kind} does not match schema ${type}`);
    }
    const key = scalarSortKey(scalar);
    if (enumKeys.has(key)) {
      fail(enumPath, 'enum values must be unique');
    }
    enumKeys.add(key);
  }
  const propertyNames = new Set<string>();
  for (const [index, propertyValue] of arrayValue(
    schema.properties,
    `${path}/properties`
  ).entries()) {
    const propertyPath = `${path}/properties/${index}`;
    const property = closedObject(propertyValue, propertyPath, ['name', 'schema']);
    const propertyName = schemaPropertyName(property.name, `${propertyPath}/name`);
    if (propertyNames.has(propertyName)) {
      fail(`${propertyPath}/name`, 'property names must be unique');
    }
    propertyNames.add(propertyName);
    validateValueSchema(property.schema, `${propertyPath}/schema`);
  }
  const requiredNames = new Set<string>();
  for (const [index, requiredValue] of arrayValue(schema.required, `${path}/required`).entries()) {
    const requiredPath = `${path}/required/${index}`;
    const requiredName = schemaPropertyName(requiredValue, requiredPath);
    if (!propertyNames.has(requiredName)) {
      fail(requiredPath, 'required property is not declared');
    }
    if (requiredNames.has(requiredName)) {
      fail(requiredPath, 'required properties must be unique');
    }
    requiredNames.add(requiredName);
  }
  if (type === 'array') {
    if (schema.items === undefined) {
      fail(`${path}/items`, 'array schema requires closed items');
    }
    validateValueSchema(schema.items, `${path}/items`);
    if (propertyNames.size !== 0 || requiredNames.size !== 0) {
      fail(path, 'array schema cannot declare object members');
    }
  } else if (schema.items !== undefined) {
    fail(`${path}/items`, `items are not allowed for ${type}`);
  } else if (type !== 'object' && (propertyNames.size !== 0 || requiredNames.size !== 0)) {
    fail(path, 'scalar schema cannot declare object members');
  }
}

/** Validate and return an inline value schema edited by the authoring UI. */
export function parseValueSchema(value: unknown): ValueSchema {
  validateValueSchema(value, '/schema');
  return value;
}

// The authorable regex subset is the intersection of Go RE2 and JS RegExp:
// lookarounds, backreferences, and named groups are JS-only or divergently
// syntaxed, so both authoring sides reject them up front.
const regexSubsetViolations: Array<[RegExp, string]> = [
  [/\\[1-9]/, 'backreferences are outside the supported regex subset'],
  [/\(\?<[=!]/, 'lookbehind is outside the supported regex subset'],
  [/\(\?[=!]/, 'lookahead is outside the supported regex subset'],
  [/\(\?P?</, 'named groups are outside the supported regex subset']
];

function validateCommonRegexSubset(pattern: string, path: string): void {
  for (const [violation, message] of regexSubsetViolations) {
    if (violation.test(pattern)) {
      fail(path, message);
    }
  }
}

function rejectPlaintextSecret(value: string, path: string): void {
  if (value.includes('-----BEGIN PRIVATE KEY-----') || plaintextSecretPattern.test(value)) {
    fail(path, 'plaintext secret is forbidden');
  }
}

function validateNoPlaintextSecrets(value: unknown, path = '', propertyName = ''): void {
  if (propertyName === 'secretRef') {
    return;
  }
  if (typeof value === 'string') {
    rejectPlaintextSecret(value, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => validateNoPlaintextSecrets(item, `${path}/${index}`));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      validateNoPlaintextSecrets(child, `${path}/${key}`, key);
    }
  }
}

function expressionContainsPlaintextSecret(expression: Expression): boolean {
  if (
    expression.kind === 'literal' &&
    expression.literal.value.kind === 'string' &&
    expression.literal.value.string !== undefined
  ) {
    try {
      rejectPlaintextSecret(expression.literal.value.string, '/expression');
    } catch {
      return true;
    }
  }
  return expressionChildren(expression).some(expressionContainsPlaintextSecret);
}

function expressionChildren(expression: Expression): Expression[] {
  switch (expression.kind) {
    case 'object':
      return expression.object.fields.map(({ value }) => value);
    case 'array':
      return expression.array.items;
    case 'select':
      return [expression.select.source];
    case 'coalesce':
      return expression.coalesce.values;
    case 'compare':
      return [expression.compare.left, expression.compare.right];
    case 'boolean':
      return expression.boolean.operands;
    case 'map':
      return [expression.map.source, expression.map.value];
    default:
      return [];
  }
}

export function parseAgentSpec(value: unknown): AgentSpec {
  const spec = closedObject(value, '', AGENT_TOP_LEVEL_KEYS, AGENT_TOP_LEVEL_REQUIRED);
  if (
    spec.authoringExecution !== undefined &&
    !authoringExecutionSchema.safeParse(spec.authoringExecution).success
  )
    fail('/authoringExecution', 'invalid required tool policy');
  if (spec.research !== undefined && !agentResearchSchema.safeParse(spec.research).success)
    fail('/research', 'invalid research source or delivery policy');
  if (spec.apiVersion !== AGENT_API_VERSION) {
    fail('/apiVersion', `unsupported value ${String(spec.apiVersion)}`);
  }
  if (spec.kind !== AGENT_KIND) {
    fail('/kind', `expected ${AGENT_KIND}, received ${String(spec.kind)}`);
  }
  validateMetadata(spec.metadata);
  validateInterface(spec.interface);
  validateGraph(spec.graph, AGENT_GRAPH_SCHEMA_VERSION, AGENT_NATIVE_NODE_KINDS, true);
  validateInstructions(spec.instructions);
  if (spec.conversation !== undefined) {
    validateConversation(spec.conversation);
  }
  if (
    spec.workflowId !== undefined &&
    (typeof spec.workflowId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        spec.workflowId
      ))
  )
    fail('/workflowId', 'expected a UUID v7 workflow reference');
  if (spec.connectorBindings !== undefined) {
    const bindings = arrayValue(spec.connectorBindings, '/connectorBindings');
    const connectors = new Set<string>();
    for (const [index, binding] of bindings.entries()) {
      const parsed = sessionConnectorSelectionSchema.safeParse(binding);
      if (!parsed.success)
        fail(`/connectorBindings/${index}`, 'invalid connector authorization reference');
      else {
        if (connectors.has(parsed.data.connectorId))
          fail(`/connectorBindings/${index}`, 'select one account per connector');
        connectors.add(parsed.data.connectorId);
      }
    }
  }
  if (spec.protocolPolicy !== undefined) {
    const policy = closedObject(
      spec.protocolPolicy,
      '/protocolPolicy',
      ['a2a', 'publicCard'],
      ['a2a']
    );
    booleanValue(policy.a2a, '/protocolPolicy/a2a');
    if (policy.publicCard !== undefined)
      booleanValue(policy.publicCard, '/protocolPolicy/publicCard');
  }
  validatePluginBindings(spec.pluginBindings);
  validateStateContract(spec.stateContract);
  validateTriggerContract(spec.triggerContract);
  validateExecutionRequirements(spec.executionRequirements);
  validateExperience(spec.experience);
  validatePolicies(spec.evaluationPolicy, spec.observabilityPolicy);
  validateDependencies(spec.dependencyRequirements);
  validateNoPlaintextSecrets(value);
  return value as AgentSpec;
}

export function parseWorkflowSpec(value: unknown): WorkflowSpec {
  const spec = closedObject(value, '', WORKFLOW_TOP_LEVEL_KEYS, WORKFLOW_TOP_LEVEL_KEYS);
  if (spec.apiVersion !== WORKFLOW_API_VERSION) {
    fail('/apiVersion', `unsupported value ${String(spec.apiVersion)}`);
  }
  if (spec.kind !== WORKFLOW_KIND) {
    fail('/kind', `expected ${WORKFLOW_KIND}, received ${String(spec.kind)}`);
  }
  validateMetadata(spec.metadata);
  validateInterface(spec.interface);
  validateGraph(spec.graph, WORKFLOW_SCHEMA_VERSION, WORKFLOW_NATIVE_NODE_KINDS, false);
  validatePluginBindings(spec.pluginBindings);
  validateStateContract(spec.stateContract);
  validateTriggerContract(spec.triggerContract);
  validateExecutionRequirements(spec.executionRequirements);
  validatePolicies(spec.evaluationPolicy, spec.observabilityPolicy);
  validateDependencies(spec.dependencyRequirements);
  validateNoPlaintextSecrets(value);
  return value as WorkflowSpec;
}

function scalarSortKey(value: ScalarValue): string {
  return [
    value.kind,
    String(value.kind === 'boolean' ? (value.boolean ?? false) : false),
    String(value.kind === 'integer' ? (value.integer ?? 0) : 0),
    value.kind === 'number' ? value.number : '',
    value.kind === 'string' ? (value.string ?? '') : ''
  ].join('\0');
}
