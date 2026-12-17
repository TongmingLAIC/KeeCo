/**
 * System prompt registry (C09 prompt assembly): ordered sections, dynamic
 * runtime contexts, tool-schema providers, strict prompt variables, and the
 * per-step assembly waterfall.
 *
 * Adopted from deepseek-harness `dsh-system-prompt` (commit
 * 477b4f420553e8a52c2fbccc464d7561b239c443, MIT; see docs/runtime/upstream-lock.json
 * and docs/runtime/ADOPTION-MAP.md). KeeCo owns this implementation; the registry
 * semantics — scoped shadowing, one deterministic order, strict `{{variable}}`
 * interpolation, complete-section enforcement, the authoritative assemble
 * waterfall — are preserved exactly.
 *
 * Recorded deviations (see ADOPTION-MAP):
 * - The centrally allocated placement tables are KeeCo's: the DSH builtin-tool
 *   and PTC slots (TOOL_BASH…TOOL_COMPUTER_USE, PTC_ONLY, TOOLS_SDK) are not
 *   carried over — no KeeCo composition registers those sections. Structural
 *   slots keep their upstream numeric positions so existing caller-supplied
 *   orders keep their relative placement.
 * - The identity section states the KeeCo runtime, not the upstream product.
 * - The upstream optional `invariant` companion (which required the
 *   `dsh-invariants` service, not composed anywhere in KeeCo) is replaced by
 *   the same validation inlined after the assembly waterfall.
 */

import { Context, Service } from '@keeco/cordis';
import { startHarnessTiming } from '../timings.js';
import z from '@keeco/schemastery';
import {
  AnonymousEntries,
  NamedEntries,
  ScopedLayers,
  type Scoped,
  type ScopeKey,
  scopeTarget
} from './scope.js';
import type { SessionEvent } from './session.js';
import type { ContextSnapshotSection, Message, ToolSchema } from './types.js';
import { snapshotJsonValue } from './values.js';

declare module '@keeco/cordis' {
  interface Context {
    systemPrompt: SystemPrompt;
  }
  interface Events {
    /**
     * Expert waterfall over the assembled sections, contexts, tools, and variables.
     * Scope-filtered dispatch: scoped listeners receive only that scope's
     * assemblies. The returned value is authoritative. A supplied signal controls
     * only this explicit assembly request and must not be retained to control
     * later turns. A registered complete section is restored after this
     * waterfall, so listeners cannot add to or replace that scope's system
     * prompt.
     * @param assembly - the mutable assembly built from registered providers.
     * @param context - the caller's per-assembly context.
     * @mode waterfall
     */
    'system-prompt/assemble'(
      this: Scoped<SystemPrompt>,
      assembly: PromptAssembly,
      context: AssembleContext,
      next: () => Promise<PromptAssembly>
    ): Promise<PromptAssembly>;
    /**
     * Emitted when any prompt provider changes. This registry notification is
     * unfiltered because a global change affects every scope.
     * @mode emit
     */
    'system-prompt/change'(): void;
  }
}

/** Centrally allocated system-section placements (KeeCo's table; see module header). */
const SECTION_ORDERS = {
  KEECO_IDENTITY: -1e3,
  DEPLOYMENT_PERSONA_PREFIX: 0,
  PLAN_POLICY: 500,
  TEAM_POLICY: 600,
  FILE_REFERENCE: 900,
  MCP_SERVERS: 3100,
  DELIVERABLE_FILE_REFERENCES: 9e3,
  STRUCTURED_OUTPUT: 9900,
  HARNESS_SOURCE: 1e4,
  WEB_SURFACE: 10100,
  DEPLOYMENT_PERSONA_SUFFIX: 10200
} as const;

/** Name of a centrally allocated system-section position. */
export type PromptSectionOrderName = keyof typeof SECTION_ORDERS;

/** Centrally allocated runtime-context placements. */
const CONTEXT_ORDERS = {
  SANDBOX_POLICY: 110,
  APPROVAL_POLICY: 115,
  SUBAGENT_DELEGATION: 120,
  OPTIONAL_TOOL_AVAILABILITY: 130
} as const;

/** Name of a centrally allocated runtime-context position. */
export type PromptContextOrderName = keyof typeof CONTEXT_ORDERS;

/**
 * The deployment persona prefix's section name. Exported because a
 * composition can replace this slot — an agent preset shadows the
 * deployment's persona with its own — and both sides naming the same section
 * is what makes the replacement work rather than duplicate.
 */
export const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix';

/** Deployment persona suffix section name shared by global and scoped contributions. */
export const PERSONA_SUFFIX_SECTION = 'deployment:persona-suffix';

/** Reserved {@link Config.toolOrder} marker for unlisted tools. */
export const TOOL_ORDER_REST = '<unlisted-tools>';

/** Valid variable names: how they are written between the braces. */
const VARIABLE_NAME = /^[a-z][a-z0-9_]*$/;

/** A complete `{{...}}` reference group at the scan position (validated after). */
const GROUP_AT = /^\{\{([^{}]*)\}\}/;

/** Plugin config: the deployment-authored fragment of the system prompt. */
export interface Config {
  /** Include the fixed runtime identity before the deployment persona (default true). */
  includeHarnessIdentity?: boolean;
  /** Include dynamic runtime-context snapshots in model history (default true). */
  includeRuntimeContext?: boolean;
  /**
   * Deployment-wide persona prefix template before first-party guidance. A scoped section named
   * `deployment:persona-prefix` shadows it; `{{variable}}` references are strict.
   */
  personaPrefix?: string;
  /**
   * Persona suffix template after first-party guidance. A scoped `deployment:persona-suffix`
   * section shadows it; `{{variable}}` references are strict. Defaults to empty.
   */
  personaSuffix?: string;
  /**
   * Model-facing tool names in order, with {@link TOOL_ORDER_REST} exactly once.
   * Invalid fields fail at load and unknown names fail at assembly; known names
   * hidden in one scope may be absent there. Omitted means lexicographic order.
   */
  toolOrder?: string[];
}

/** Merge-extensible context for one prompt assembly. */
export interface AssembleContext {
  /**
   * Scope whose providers and waterfall listeners participate. When absent,
   * only global providers and subject-less listeners participate.
   */
  scope?: ScopeKey;
  /** Explicit control signal for the turn that requested this assembly, when any. */
  signal?: AbortSignal;
}

/** One contributed section of the system prompt (registry input). */
export interface PromptSection {
  /** Unique name — a duplicate registration throws (see {@link SystemPrompt.section}). */
  readonly name: string;
  /**
   * Sections are concatenated in ascending order. Equal orders use code-unit
   * name order.
   */
  readonly order: number;
  /**
   * Static text or a provider evaluated at each assembly with that assembly's
   * {@link AssembleContext}. The text may reference `{{variable}}`s — they are
   * interpolated later, by {@link renderPrompt}, unless `interpolate` is false.
   */
  readonly text: string | ((context: AssembleContext) => string);
  /** Whether to interpolate prompt variables. Defaults to true; false preserves literal text. */
  readonly interpolate?: boolean;
  /**
   * Treat this contribution as the complete system prompt. Assembly still
   * runs the cooperative waterfall so tools, contexts, and variables can be
   * resolved, then restores this exact section as the sole prompt section.
   * More than one effective complete section makes assembly fail.
   */
  readonly complete?: boolean;
}

/** Dynamic model context materialized as a durable user-role snapshot. */
export interface PromptContext {
  /** Unique name — a duplicate registration throws (see {@link SystemPrompt.context}). */
  readonly name: string;
  /** Contexts are joined in ascending order. */
  readonly order: number;
  /** Static text or a provider evaluated for each assembly. Empty text contributes nothing. */
  readonly text:
    | string
    | ((
        context: AssembleContext
      ) => string | PromptContextResolution | Promise<string | PromptContextResolution>);
  /** Retrieved text must remain literal, including template syntax. */
  readonly interpolate?: boolean;
}

/** Host-owned per-assembly adoption receipt, never a persistent authorization cache. */
export interface PromptContextResolution {
  readonly text: string;
  readonly validate?: (signal?: AbortSignal) => Promise<void>;
  readonly evidence?: { readonly kind: string; readonly value: unknown };
}

/** One section of an assembly: {@link PromptSection} with its text resolved. */
export interface AssembledSection {
  /** The contributing section's unique name. */
  name: string;
  /** The resolved (but not yet interpolated) section text. */
  text: string;
  /** Whether to interpolate prompt variables. Defaults to true; false preserves literal text. */
  interpolate?: boolean;
}

/** One resolved dynamic context contribution. */
export interface AssembledContext {
  /** The contributing context's unique name. */
  name: string;
  /** The resolved text before variable interpolation. */
  text: string;
  interpolate?: boolean;
  validate?: PromptContextResolution['validate'];
  evidence?: PromptContextResolution['evidence'];
}

/** Tool schemas visible in one assembly and their pre-restriction name set. */
export interface ToolProviderResult {
  /** The schemas this provider contributes to THIS assembly. */
  readonly schemas: readonly ToolSchema[];
  /** The pre-restriction name universe for config validation (defaults to `schemas`' names). */
  readonly knownNames?: readonly string[];
}

/**
 * Merge-extensible assembled model input. Sections and contexts remain
 * uninterpolated until rendered; tools are already in canonical order.
 */
export interface PromptAssembly {
  validate?: (signal?: AbortSignal) => Promise<void>;
  /** Host reminders only. Revocable references must stay in validated snapshots. */
  notices?: (
    messages: readonly Message[],
    events: readonly SessionEvent[],
    boundarySeq: number | undefined
  ) => readonly ContextSnapshotSection[];
  evidence?: readonly NonNullable<PromptContextResolution['evidence']>[];
  sections: AssembledSection[];
  contexts: AssembledContext[];
  tools: ToolSchema[];
  variables: Record<string, string | undefined>;
}

/**
 * Validate duplicate names and the required {@link TOOL_ORDER_REST} marker.
 * Registered names are checked later because plugins have not loaded yet.
 * An empty list means no explicit ordering (schema instantiation fills
 * `[]` for an unset config; unlisted tools then sort lexicographically).
 */
function validateToolOrder(toolOrder: string[] | undefined): string[] | undefined {
  if (toolOrder === undefined || toolOrder.length === 0) return undefined;
  const seen = new Set<string>();
  for (const name of toolOrder) {
    if (seen.has(name)) throw new Error(`toolOrder lists "${name}" more than once`);
    seen.add(name);
  }
  if (!seen.has(TOOL_ORDER_REST))
    throw new Error(
      `toolOrder must contain the "${TOOL_ORDER_REST}" rest entry (where unlisted tools are inserted)`
    );
  return toolOrder;
}

/** Validate the authoritative assembly a waterfall returns (inlined upstream invariant). */
function validateAssembly(assembly: PromptAssembly): void {
  const fail = (message: string): never => {
    throw new Error(message);
  };
  const sectionNames = new Set<string>();
  for (const section of assembly.sections) {
    if (section.name.length === 0) fail('assembled section names must be non-empty');
    if (sectionNames.has(section.name))
      fail(`assembled section name ${JSON.stringify(section.name)} is duplicated`);
    sectionNames.add(section.name);
    if (typeof section.text !== 'string')
      fail(`assembled section ${JSON.stringify(section.name)} text must be a string`);
  }
  const contextNames = new Set<string>();
  for (const context of assembly.contexts) {
    if (context.name.length === 0) fail('assembled context names must be non-empty');
    if (contextNames.has(context.name))
      fail(`assembled context name ${JSON.stringify(context.name)} is duplicated`);
    contextNames.add(context.name);
    if (typeof context.text !== 'string')
      fail(`assembled context ${JSON.stringify(context.name)} text must be a string`);
  }
  for (const tool of assembly.tools)
    if (tool.name.length === 0) fail('assembled tool names must be non-empty');
  for (const [name, value] of Object.entries(assembly.variables)) {
    if (!VARIABLE_NAME.test(name))
      fail(`assembled variable name ${JSON.stringify(name)} is invalid`);
    if (value !== undefined && typeof value !== 'string')
      fail(`assembled variable ${JSON.stringify(name)} must be a string or undefined`);
  }
}

/**
 * Apply configured tool order, inserting unlisted tools lexicographically at
 * {@link TOOL_ORDER_REST}. Unknown configured names fail; known but restricted
 * names may be absent.
 */
function orderTools(
  tools: ToolSchema[],
  toolOrder: string[] | undefined,
  knownNames: Set<string>
): ToolSchema[] {
  if (tools.some((tool) => tool.name === TOOL_ORDER_REST))
    throw new Error(
      `tool provider returned reserved tool name "${TOOL_ORDER_REST}" (reserved for toolOrder's rest entry)`
    );
  if (toolOrder === undefined) return tools.sort(compareToolNames);
  const unknown = toolOrder.filter((name) => name !== TOOL_ORDER_REST && !knownNames.has(name));
  if (unknown.length > 0)
    throw new Error(
      `toolOrder lists unregistered tool${unknown.length > 1 ? 's' : ''} ${unknown
        .map((name) => `"${name}"`)
        .join(', ')}; known tools: ${[...knownNames].sort().join(', ') || '(none)'}`
    );
  const listed = new Set(toolOrder);
  const rest = tools.filter((tool) => !listed.has(tool.name)).sort(compareToolNames);
  return toolOrder.flatMap((name) =>
    name === TOOL_ORDER_REST ? rest : tools.filter((tool) => tool.name === name)
  );
}

/** Code-unit name comparison — locale-independent, so the order is identical on every machine. */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Order prompt sections by their explicit placement, then deterministically by name. */
function comparePromptSections(a: PromptSection, b: PromptSection): number {
  return a.order - b.order || compareNames(a.name, b.name);
}

/** Order tool schemas lexicographically by name. */
function compareToolNames(a: ToolSchema, b: ToolSchema): number {
  return compareNames(a.name, b.name);
}

/** Detach one provider's tool parameters across the lossless-JSON boundary before assembly. */
function detachToolParameters(
  name: string,
  parameters: Record<string, unknown>
): Record<string, unknown> {
  const detached = snapshotJsonValue(parameters);
  if (detached === undefined || typeof detached !== 'object' || Array.isArray(detached))
    throw new Error(`tool "${name}" parameters must be a lossless JSON object before assembly`);
  return detached as Record<string, unknown>;
}

/**
 * Interpolate strict `{{variable}}` references, drop empty sections, and join
 * the rest with blank lines. Sections with `interpolate: false` retain literal
 * text. Malformed, unknown, or undefined references in other sections throw;
 * a lone `{{` without any later `}}` is literal prose, and substituted values
 * are not scanned again.
 * @param assembly - the assembly whose sections and variables to render.
 * @returns the rendered prompt, or `''` when all sections are empty.
 */
export function renderPrompt(assembly: PromptAssembly): string {
  return assembly.sections
    .map((section) =>
      section.interpolate === false
        ? section.text
        : interpolate(section, assembly.variables, 'section')
    )
    .filter((text) => text.length > 0)
    .join('\n\n');
}

/**
 * Render the complete dynamic context snapshot.
 * @param assembly - the assembly whose contexts and variables to render.
 * @returns the current full snapshot, or `''` when no context is active.
 */
export function renderContextSnapshot(assembly: PromptAssembly): string {
  return joinContextSections(renderContextSections(assembly));
}

/**
 * The model-facing snapshot text for an already-rendered section list.
 *
 * A caller that also needs the sections renders them once and joins here, so a
 * request does not interpolate every context twice.
 * @param sections - sections from {@link renderContextSections}.
 * @returns the current full snapshot, or `''` when no context is active.
 */
export function joinContextSections(sections: readonly ContextSnapshotSection[]): string {
  const body = sections.map((section) => section.text).join('\n\n');
  if (body.length === 0) return '';
  return `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n${body}`;
}

/**
 * The same snapshot, kept as the named contributions it was assembled from.
 *
 * {@link renderContextSnapshot} joins these for the model; a consumer that
 * presents the snapshot uses them to attribute each part to the subsystem that
 * contributed it, without re-splitting the joined prose.
 * @param assembly - the assembly whose contexts and variables to render.
 * @returns one entry per contributing context that rendered to non-empty text.
 */
export function renderContextSections(assembly: PromptAssembly): ContextSnapshotSection[] {
  return assembly.contexts
    .map((context) => ({
      name: context.name,
      text:
        context.interpolate === false
          ? context.text
          : interpolate(context, assembly.variables, 'context')
    }))
    .filter((section) => section.text.length > 0);
}

/** Interpolate one section or context and attribute diagnostics to its owning input. */
function interpolate(
  input: { readonly name: string; readonly text: string },
  variables: Record<string, string | undefined>,
  kind: string
): string {
  const text = input.text;
  let result = '';
  let last = 0;
  for (let open = text.indexOf('{{'); open >= 0; open = text.indexOf('{{', last)) {
    const group = GROUP_AT.exec(text.slice(open));
    if (group === null) {
      if (text.indexOf('}}', open + 2) >= 0)
        throw new Error(
          `malformed prompt variable reference at "${text.slice(open, open + 16)}…" in ${kind} "${input.name}" (references are complete simple {{name}} groups)`
        );
      result += text.slice(last, open + 2);
      last = open + 2;
      continue;
    }
    const name = group[0].slice(2, -2);
    if (!VARIABLE_NAME.test(name))
      throw new Error(
        `malformed prompt variable reference "{{${name}}}" in ${kind} "${input.name}" (variable names match ${String(VARIABLE_NAME)})`
      );
    if (!Object.hasOwn(variables, name)) {
      const known = Object.keys(variables);
      throw new Error(
        `unknown prompt variable "{{${name}}}" in ${kind} "${input.name}"; registered variables: ${
          known.length > 0 ? known.join(', ') : '(none)'
        }`
      );
    }
    const value = variables[name];
    if (value === undefined)
      throw new Error(
        `prompt variable "{{${name}}}" has no value for this assembly (${kind} "${input.name}")`
      );
    result += text.slice(last, open) + value;
    last = open + group[0].length;
  }
  return result + text.slice(last);
}

/** All prompt registrations owned by one global or scoped layer. */
class PromptLayer {
  readonly sections: NamedEntries<PromptSection>;
  readonly contexts: NamedEntries<PromptContext>;
  readonly contributions = new AnonymousEntries<{ source: SystemPrompt; active: boolean }>();
  readonly runtimeContextSuppressors = new AnonymousEntries<true>();
  readonly toolProviders = new AnonymousEntries<(context: AssembleContext) => ToolProviderResult>();
  readonly variables: NamedEntries<(context: AssembleContext) => string | undefined>;

  /**
   * Create one prompt layer with diagnostics specific to its ownership scope.
   * @param scope - the scoped owner, or `undefined` for global registrations.
   */
  constructor(scope: ScopeKey | undefined) {
    this.sections = new NamedEntries(
      (name) =>
        new Error(
          scope === undefined
            ? `prompt section "${name}" is already registered (for a per-agent override, register through that agent's \`agent.ctx\` instead)`
            : `prompt section "${name}" is already registered in this scope`
        )
    );
    this.contexts = new NamedEntries(
      (name) =>
        new Error(
          scope === undefined
            ? `prompt context "${name}" is already registered (for a per-agent override, register through that agent's \`agent.ctx\` instead)`
            : `prompt context "${name}" is already registered in this scope`
        )
    );
    this.variables = new NamedEntries(
      (name) =>
        new Error(
          scope === undefined
            ? `prompt variable "${name}" is already registered (for a per-agent value, register through that agent's \`agent.ctx\` instead)`
            : `prompt variable "${name}" is already registered in this scope`
        )
    );
  }

  /** @returns whether this layer owns no prompt registrations. */
  isEmpty(): boolean {
    return (
      this.sections.isEmpty() &&
      this.contexts.isEmpty() &&
      this.contributions.isEmpty() &&
      this.runtimeContextSuppressors.isEmpty() &&
      this.toolProviders.isEmpty() &&
      this.variables.isEmpty()
    );
  }
}

/** Registry service for the prompt inputs assembled before each model step. */
export class SystemPrompt extends Service {
  static Config = z.object({
    includeHarnessIdentity: z.boolean().default(true),
    includeRuntimeContext: z.boolean().default(true),
    personaPrefix: z.string().default(''),
    personaSuffix: z.string().default(''),
    toolOrder: z.array(z.string())
  });

  private readonly layers = new ScopedLayers<PromptLayer>(
    (scope) => new PromptLayer(scope),
    () => {
      this.ctx.emit('system-prompt/change');
    }
  );

  private readonly toolOrder: string[] | undefined;

  constructor(
    ctx: Context,
    config: Config = {},
    private readonly mode: 'host' | 'contributions' = 'host'
  ) {
    super(ctx, 'systemPrompt');
    this.toolOrder = validateToolOrder(config.toolOrder);
    if (mode === 'contributions') return;
    if (config.includeHarnessIdentity ?? true)
      this.section({
        name: 'harness:identity',
        order: this.getSectionOrder('KEECO_IDENTITY'),
        text: 'You are an AI agent powered by KeeCo.'
      });
    this.section({
      name: PERSONA_PREFIX_SECTION,
      order: this.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      text: config.personaPrefix ?? ''
    });
    this.section({
      name: PERSONA_SUFFIX_SECTION,
      order: this.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),
      text: config.personaSuffix ?? ''
    });
    if (!(config.includeRuntimeContext ?? true)) this.suppressRuntimeContext();
  }

  /**
   * Register an ordered prompt section in the calling context's scope. A scoped
   * section shadows a global section with the same name; duplicates within one
   * layer and non-finite orders throw. Registration and disposal emit
   * `system-prompt/change`.
   * @param section - the section to register.
   * @returns the exact Cordis effect disposer.
   */
  section(section: PromptSection): () => void {
    if (!Number.isFinite(section.order))
      throw new TypeError(`prompt section "${section.name}" order must be a finite number`);
    return this.layers.effect(this.ctx, (layer) => layer.sections.insert(section.name, section), {
      label: 'systemPrompt.section()'
    });
  }

  /**
   * Resolve the centrally owned placement of a repository prompt section.
   * @param name - stable section placement name.
   * @returns the section's numeric sort order.
   */
  getSectionOrder(name: PromptSectionOrderName): number {
    return SECTION_ORDERS[name];
  }

  /**
   * Resolve the centrally owned placement of a repository runtime context.
   * @param name - stable context placement name.
   * @returns the context's numeric sort order.
   */
  getContextOrder(name: PromptContextOrderName): number {
    return CONTEXT_ORDERS[name];
  }

  /**
   * Register ordered dynamic context in the calling context's scope. Scoped
   * entries shadow global entries with the same name.
   * @param context - the context contribution to register.
   * @returns the exact Cordis effect disposer.
   */
  context(context: PromptContext): () => void {
    if (!Number.isFinite(context.order))
      throw new TypeError(`prompt context "${context.name}" order must be a finite number`);
    return this.layers.effect(this.ctx, (layer) => layer.contexts.insert(context.name, context), {
      label: 'systemPrompt.context()'
    });
  }

  /**
   * Suppress every dynamic runtime-context contribution in the calling
   * context's scope without changing the services that own or enforce those
   * facts. Multiple suppressors remain independently disposable.
   * @returns the exact Cordis effect disposer.
   */
  suppressRuntimeContext(): () => void {
    return this.layers.effect(this.ctx, (layer) => layer.runtimeContextSuppressors.append(true), {
      label: 'systemPrompt.suppressRuntimeContext()'
    });
  }

  /**
   * Register a tool-schema provider in the calling context's scope. Global and
   * matching scoped providers both contribute; returning the reserved
   * {@link TOOL_ORDER_REST} name makes assembly fail.
   * @param provider - evaluated for each assembly with its context.
   * @returns the exact Cordis effect disposer.
   */
  tools(provider: (context: AssembleContext) => ToolProviderResult): () => void {
    return this.layers.effect(this.ctx, (layer) => layer.toolProviders.append(provider), {
      label: 'systemPrompt.tools()'
    });
  }

  /**
   * Register a prompt variable in the calling context's scope. Scoped values
   * shadow globals; invalid or duplicate names throw. A provider may return
   * `undefined`, but rendering a section that references that value then fails.
   * @param name - the `[a-z][a-z0-9_]*` reference name.
   * @param provider - evaluated for each assembly.
   * @returns the exact Cordis effect disposer.
   */
  variable(name: string, provider: (context: AssembleContext) => string | undefined): () => void {
    if (!VARIABLE_NAME.test(name))
      throw new Error(
        `invalid prompt variable name "${name}" (must match ${String(VARIABLE_NAME)})`
      );
    return this.layers.effect(this.ctx, (layer) => layer.variables.insert(name, provider), {
      label: 'systemPrompt.variable()'
    });
  }

  /** Adopt text contributions from a private plugin namespace into this caller's
   * prompt layer. Its events, tool schemas and assembly context stay local.
   */
  includeContributions(source: SystemPrompt): () => void {
    if (
      this.mode !== 'host' ||
      source.mode !== 'contributions' ||
      source.ctx.root.fiber === this.ctx.root.fiber
    )
      throw new Error('Prompt contributions require a private contribution namespace and a host');
    return this.layers.effect(
      this.ctx,
      (layer) => {
        const registration = { source, active: true };
        const remove = layer.contributions.append(registration);
        return () => {
          registration.active = false;
          remove();
        };
      },
      { label: 'session prompt contributions' }
    );
  }

  /**
   * Assemble global and scoped providers, detach tool parameters, apply
   * canonical ordering, then run the assembly waterfall. Scoped sections and
   * variables shadow globals. The returned waterfall value is authoritative
   * except that an effective complete section is restored afterwards as the
   * sole prompt section. The authoritative result is validated before it is
   * returned (the upstream optional invariant companion, inlined).
   * @param context - the optional scope and plugin-defined assembly fields.
   * @returns the post-waterfall assembly with any complete prompt enforced.
   */
  async assemble(context: AssembleContext = {}): Promise<PromptAssembly> {
    const end = startHarnessTiming('systemPrompt.assemble');
    try {
      return (await this.buildAssembly(context, false, false)).assembly;
    } finally {
      end?.();
    }
  }

  private async buildAssembly(
    context: AssembleContext,
    forParent: boolean,
    suppressContexts: boolean
  ): Promise<{
    assembly: PromptAssembly;
    sections: ReadonlyMap<string, PromptSection>;
    contexts: ReadonlyMap<string, PromptContext>;
  }> {
    const scope = context.scope;
    const scopeLayers = this.layers.chainLayers(scope);
    const runtimeContextSuppressed =
      suppressContexts ||
      !this.layers.global.runtimeContextSuppressors.isEmpty() ||
      scopeLayers.some((layer) => !layer.runtimeContextSuppressors.isEmpty());
    const variables: Record<string, string | undefined> = {};
    const sectionByName = new Map<string, PromptSection>();
    const contextByName = new Map<string, PromptContext>();
    const contributionChecks: Array<(signal?: AbortSignal) => void | Promise<void>> = [];
    for (const layer of [this.layers.global, ...scopeLayers]) {
      for (const [name, provider] of layer.variables.entries()) variables[name] = provider(context);
      for (const [name, section] of layer.sections.entries()) sectionByName.set(name, section);
      for (const [name, entry] of layer.contexts.entries()) contextByName.set(name, entry);
      if (layer.contributions.isEmpty()) continue;
      const names = {
        section: new Set(layer.sections.keys()),
        context: new Set(layer.contexts.keys()),
        variable: new Set(layer.variables.keys())
      };
      const claim = (kind: keyof typeof names, name: string) => {
        if (names[kind].has(name))
          throw new Error(`prompt ${kind} "${name}" is already registered in this scope`);
        names[kind].add(name);
      };
      for (const registration of layer.contributions.values()) {
        const { source } = registration;
        const confirm = () => {
          if (
            !registration.active ||
            source.ctx.root.fiber.uid === null ||
            source.ctx.fiber.uid === null
          )
            throw new Error('Session prompt contribution withdrawn');
        };
        confirm();
        const {
          assembly: fragment,
          sections,
          contexts
        } = await source.buildAssembly(
          context.signal ? { signal: context.signal } : {},
          true,
          runtimeContextSuppressed
        );
        confirm();
        contributionChecks.push(confirm);
        for (const section of fragment.sections) {
          claim('section', section.name);
          const definition = sections.get(section.name);
          sectionByName.set(section.name, {
            name: section.name,
            text: section.text,
            ...(section.interpolate !== undefined ? { interpolate: section.interpolate } : {}),
            order: definition?.order ?? 0,
            ...(definition?.complete ? { complete: true } : {})
          });
        }
        for (const entry of fragment.contexts) {
          claim('context', entry.name);
          contextByName.set(entry.name, {
            name: entry.name,
            order: contexts.get(entry.name)?.order ?? 0,
            ...(entry.interpolate !== undefined ? { interpolate: entry.interpolate } : {}),
            text: () => ({
              text: entry.text,
              ...(entry.validate ? { validate: entry.validate } : {}),
              ...(entry.evidence ? { evidence: entry.evidence } : {})
            })
          });
        }
        for (const [name, value] of Object.entries(fragment.variables)) {
          claim('variable', name);
          variables[name] = value;
        }
        if (fragment.validate) contributionChecks.push(fragment.validate);
      }
    }
    const providers = [
      ...this.layers.global.toolProviders.values(),
      ...scopeLayers.flatMap((layer) => [...layer.toolProviders.values()])
    ];
    const collected: ToolSchema[] = [];
    const knownNames = new Set<string>();
    for (const provider of providers) {
      const result = provider(context);
      const schemas = result.schemas.map(({ name, description, parameters, deferLoading }) => ({
        name,
        description,
        parameters: detachToolParameters(name, parameters),
        ...(deferLoading === true ? { deferLoading } : {})
      }));
      const acceptedKnownNames = result.knownNames ?? schemas.map((tool) => tool.name);
      collected.push(...schemas);
      for (const name of acceptedKnownNames) knownNames.add(name);
    }
    const sectionDefinitions = [...sectionByName.values()].sort(comparePromptSections);
    const completeSections = sectionDefinitions.filter((section) => section.complete === true);
    if (completeSections.length > 1)
      throw new Error(
        `multiple complete prompt sections are active: ${completeSections.map((section) => JSON.stringify(section.name)).join(', ')}`
      );
    let completeSection: AssembledSection | undefined;
    const assembly: PromptAssembly = {
      sections: sectionDefinitions.map((section) => {
        const assembled: AssembledSection = {
          name: section.name,
          text: typeof section.text === 'function' ? section.text(context) : section.text,
          ...(section.interpolate !== undefined ? { interpolate: section.interpolate } : {})
        };
        if (section.complete === true) completeSection = assembled;
        return assembled;
      }),
      contexts: runtimeContextSuppressed
        ? []
        : await Promise.all(
            [...contextByName.values()]
              .sort((a, b) => a.order - b.order)
              .map(async (entry) => {
                const value =
                  typeof entry.text === 'function' ? await entry.text(context) : entry.text;
                const resolved = typeof value === 'string' ? { text: value } : value;
                return {
                  name: entry.name,
                  ...resolved,
                  ...(entry.interpolate !== undefined ? { interpolate: entry.interpolate } : {})
                };
              })
          ),
      tools: orderTools(collected, this.toolOrder, knownNames),
      variables
    };
    const adoptions = assembly.contexts.map((entry) => ({ ...entry }));
    let transformed = await this.ctx.waterfall(
      scopeTarget(this, scope),
      'system-prompt/assemble',
      assembly,
      context,
      () => Promise.resolve(assembly)
    );
    validateAssembly(transformed);
    const retained = adoptions.filter((entry) =>
      transformed.contexts.some((candidate) => candidate.name === entry.name)
    );
    for (const entry of retained)
      if (
        entry.validate &&
        transformed.contexts.find((candidate) => candidate.name === entry.name)?.text !== entry.text
      )
        throw new Error('context_adoption_text_changed');
    const evidence = retained.flatMap((entry) => (entry.evidence ? [entry.evidence] : []));
    if (evidence.length) transformed.evidence = evidence;
    if (forParent) {
      // Carry source receipts through local waterfall replacements. The outer
      // assembly validates the retained contributions after its own waterfall.
      transformed = {
        ...transformed,
        contexts: transformed.contexts.map((entry) => {
          const receipt = retained.find((candidate) => candidate.name === entry.name);
          return {
            ...entry,
            ...(receipt?.validate ? { validate: receipt.validate } : {}),
            ...(receipt?.evidence ? { evidence: receipt.evidence } : {})
          };
        })
      };
    } else {
      for (const entry of retained) if (entry.validate) contributionChecks.push(entry.validate);
    }
    if (contributionChecks.length) {
      const prior = transformed.validate;
      transformed.validate = async (signal) => {
        signal?.throwIfAborted();
        await prior?.(signal);
        await Promise.all(contributionChecks.map((check) => check(signal)));
        signal?.throwIfAborted();
      };
    }
    if (completeSection !== undefined || runtimeContextSuppressed)
      transformed = {
        ...transformed,
        sections: completeSection === undefined ? transformed.sections : [completeSection],
        contexts: runtimeContextSuppressed ? [] : transformed.contexts
      };
    if (runtimeContextSuppressed) delete transformed.notices;
    return { assembly: transformed, sections: sectionByName, contexts: contextByName };
  }
}

export default SystemPrompt;
