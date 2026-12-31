/**
 * Capability metadata projection.
 *
 * The native registries inside a generation are the ONLY runtime authority on
 * what exists and what executes. This module projects them into serializable
 * descriptors carrying KeeCo's authorization and version facts — it holds no
 * second executor map, and a projection never becomes an activation.
 */

import type { ToolRuntime } from './runtime/tools.js';
import type { LlmRuntime } from './runtime/models.js';
import type { ScopeKey } from './runtime/scope.js';
import { scopeOf } from './runtime/scope.js';
import { HarnessErrorCode, HarnessOperationError } from './errors.js';
import type { HarnessGeneration } from './host.js';

/**
 * Conservative side-effect classification: a tool that declared
 * nothing about KeeCo side-effect semantics is `unknown` — never presumed
 * read-only or safely retryable. Adapters may declare more precision.
 */
export type CapabilitySideEffect = 'unknown' | 'read-only' | 'idempotent' | 'non-idempotent';

/** Serializable identity of one bindable capability. */
export interface CapabilityDescriptor {
  /** KeeCo capability key, stable across generations. */
  readonly key: string;
  /** The native tool name inside its generation. */
  readonly toolName: string;
  readonly pluginKey: string;
  readonly operation?: string;
  /** Bumped when the accepted inputs, outputs, or side-effect semantics change. */
  readonly semanticVersion: string;
  readonly installationId?: string;
  readonly publicationId: string;
  readonly generationId: string;
  readonly sideEffect: CapabilitySideEffect;
  /** Digest over the model-facing schema; changes rebind bindings. */
  readonly schemaDigest: string;
  readonly description: string;
}

/** A tool definition pinned at acquire time, with its descriptor. */
export interface PinnedTool {
  readonly descriptor: CapabilityDescriptor;
  /** The exact definition resolved when the lease was granted. */
  readonly execute: ToolRuntime['execute'];
  readonly definition: object;
}

/** Optional adapter-declared side-effect refinements, keyed by tool name. */
export type SideEffectDeclarations = Readonly<Record<string, CapabilitySideEffect>>;

export interface CapabilityViewOptions {
  readonly sideEffects?: SideEffectDeclarations;
  /** Maps a native tool name to KeeCo plugin/operation facts. */
  readonly identityOf?: (toolName: string) => { pluginKey: string; operation?: string } | undefined;
}

/**
 * Read-only view over one generation's native tool registry. Every method
 * re-reads the registry — there is no cached copy that could diverge from
 * what actually executes (B03: canExecute/describe/execute consistency).
 */
export class CapabilityView {
  constructor(
    private readonly generation: HarnessGeneration,
    private readonly options: CapabilityViewOptions = {}
  ) {}

  private tools(): ToolRuntime {
    const tools = this.generation.internalContext().get('tools') as ToolRuntime | undefined;
    if (!tools)
      throw new HarnessOperationError({
        code: HarnessErrorCode.instanceNotActive,
        phase: 'dispatch',
        generationId: this.generation.id,
        publicationId: this.generation.publicationId,
        reason: '当前代没有活跃的工具运行时',
        retryable: false
      });
    return tools;
  }

  /** Descriptors for everything visible to a scope. */
  list(scope?: ScopeKey): readonly CapabilityDescriptor[] {
    const tools = this.tools();
    return tools.schemas(scope).map((schema) => this.describe(schema.name, scope));
  }

  describe(toolName: string, scope?: ScopeKey): CapabilityDescriptor {
    const tools = this.tools();
    const definition = tools.get(toolName, scope);
    if (!definition)
      throw new HarnessOperationError({
        code: HarnessErrorCode.toolNotFound,
        phase: 'dispatch',
        generationId: this.generation.id,
        publicationId: this.generation.publicationId,
        reason: `工具 ${toolName} 在当前代不可见`,
        retryable: false
      });
    const identity = this.options.identityOf?.(toolName);
    const sideEffect = this.options.sideEffects?.[toolName] ?? 'unknown';
    return {
      key: identity
        ? `${identity.pluginKey}:${identity.operation ?? toolName}`
        : `native:${toolName}`,
      toolName,
      pluginKey: identity?.pluginKey ?? `(native:${toolName})`,
      ...(identity?.operation !== undefined ? { operation: identity.operation } : {}),
      semanticVersion: `${this.generation.publicationId}`,
      publicationId: this.generation.publicationId,
      generationId: this.generation.id,
      sideEffect,
      schemaDigest: digestSchema(definition),
      description: definition.description ?? ''
    };
  }

  /**
   * Pin one tool definition for a lease's lifetime: the
   * returned execute path runs the registry pipeline against the definition
   * resolved NOW — never a same-name re-resolution — so a re-registration
   * during the lease (a generation switch, a hot update, or a policy wait
   * inside the call) cannot hijack an in-flight call. Definition, parameter
   * schema, output handling, and execution body stay one consistent snapshot
   * while the pre/guard/around/post governance still applies.
   */
  pin(toolName: string, scope?: ScopeKey): PinnedTool {
    const tools = this.tools();
    const definition = tools.get(toolName, scope);
    if (!definition)
      throw new HarnessOperationError({
        code: HarnessErrorCode.toolNotFound,
        phase: 'dispatch',
        generationId: this.generation.id,
        reason: `工具 ${toolName} 在当前代不可见`,
        retryable: false
      });
    return {
      descriptor: this.describe(toolName, scope),
      execute: (exec) => {
        const callerScope = exec.agent ? scopeOf(exec.agent.ctx) : undefined;
        if (callerScope !== scope)
          throw new HarnessOperationError({
            code: HarnessErrorCode.toolNotFound,
            phase: 'dispatch',
            generationId: this.generation.id,
            reason: '固定工具的调用方作用域与其获取作用域不匹配',
            retryable: false
          });
        return tools.executePinned(definition, exec);
      },
      definition
    };
  }

  /** Provider routes registered in this generation (C08 projection). */
  providers(): readonly { readonly id: string }[] {
    const llm = this.generation.internalContext().get('llm') as LlmRuntime | undefined;
    if (!llm) return [];
    return llm.listProviders().map((info) => ({ id: info.id }));
  }
}

import { createHash } from 'node:crypto';

function digestSchema(definition: object): string {
  return createHash('sha256')
    .update(JSON.stringify(normalize(definition)))
    .digest('hex')
    .slice(0, 32);
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = normalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  if (typeof value === 'function') return '[function]';
  return value;
}
