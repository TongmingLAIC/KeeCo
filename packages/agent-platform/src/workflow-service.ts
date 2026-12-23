import {
  assetLocalization,
  mergeAssetLocalization,
  localizedText,
  migrateAssetDocument
} from '@keeco/contracts';
import {} from '@keeco/contracts';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import {
  assertEditorDocument,
  assertVersion,
  editorViewDigest,
  emptyEditorDocument,
  parseAuthoringSpec,
  requireValues,
  validateCreateIdempotency
} from './authoring.js';
import {
  canonicalizeWorkflowSpec,
  defaultWorkflowSpec,
  fingerprintWorkflowSpec,
  isWorkflowSpecIdentity,
  parseWorkflowSpec,
  validateWorkflowSpec,
  type WorkflowSpec
} from './workflow-spec.js';
import { fingerprintSpec, type ValidationIssue } from './spec.js';
import { isGraphAgentSpec } from './graph-definition/index.js';
import { applyWorkflowPatch } from './workflow-editing.js';
import type { AgentPlatformStore, WorkflowListOptions } from './store.js';
import {
  parseWorkflowImportSource,
  validateExternalWorkflowDerivedSpec,
  type WorkflowImportResolutionItem
} from './workflow-import.js';
import { convertCozeCanvas } from './workflow-import-coze.js';
import { convertBishengFlow } from './workflow-import-bisheng.js';
import {
  AgentPlatformError,
  type AgentRecord,
  type EditorDocument,
  type WorkflowDraftRecord,
  type WorkflowEditorDocumentRecord,
  type WorkflowRecord,
  type WorkflowRevisionRecord
} from './types.js';

const newWorkflowId = () => newEntityId();
const newWorkflowDraftId = () => newEntityId();
const newWorkflowEditorId = () => newEntityId();
const newWorkflowRevisionId = () => newEntityId();

// Legacy Rename hygiene: ≤256 runes, no control characters.
// eslint-disable-next-line no-control-regex -- intentional: workflow name hygiene rejects control chars
const CONTROL_CHARS = /[\0-\x1f\x7f]/;
const runeCount = (value: string): number => [...value].length;

/**
 * Workflow authoring service. Same invariants as the agent
 * side: idempotent create with fingerprint pairs, one draft per workflow,
 * CAS on every mutation, append-only revisions. Plus the legacy Rename path
 * (metadata CAS distinct from the draft CAS).
 */
export class WorkflowAuthoringService {
  constructor(
    private readonly store: AgentPlatformStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  async createWorkflow(input: {
    tenantId: string;
    name: import('@keeco/contracts').AssetText;
    i18n?: import('@keeco/contracts').AssetI18n;
    actor: string;
    spec?: unknown;
    idempotencyKey?: string;
  }): Promise<{ workflow: WorkflowRecord; replayed: boolean }> {
    requireValues(input.tenantId, input.actor);
    let name: string;
    try {
      name = assetLocalization({ name: input.name, i18n: input.i18n }).name;
    } catch {
      throw new AgentPlatformError('agent_invalid', 'name or i18n is invalid');
    }
    const displayName = localizedText(name).trim();
    if (displayName === '') throw new AgentPlatformError('agent_invalid', 'name is required');
    let spec =
      input.spec !== undefined
        ? parseAuthoringSpec(migrateAssetDocument(input.spec), parseWorkflowSpec)
        : migrateAssetDocument(defaultWorkflowSpec(displayName));
    spec = parseAuthoringSpec(
      {
        ...spec,
        metadata: {
          ...spec.metadata,
          ...mergeAssetLocalization(spec.metadata, { i18n: input.i18n })
        }
      },
      parseWorkflowSpec
    );
    if (!isWorkflowSpecIdentity(spec))
      throw new AgentPlatformError(
        'agent_invalid',
        'spec identity must be workflow.tlaic.io/v1alpha1 / Workflow'
      );
    const fingerprint = fingerprintWorkflowSpec(spec).digest;
    const key = input.idempotencyKey?.trim() || null;
    validateCreateIdempotency(key, key === null ? null : fingerprint);
    if (key !== null) {
      const existing = await this.store.findWorkflowByIdempotencyKey(input.tenantId, key);
      if (existing) {
        if (existing.createdBy !== input.actor || existing.createFingerprint !== fingerprint)
          throw new AgentPlatformError(
            'agent_idempotency_conflict',
            'idempotency key is already in use for another request'
          );
        return { workflow: existing, replayed: true };
      }
    }
    const now = this.now();
    const workflow: WorkflowRecord = {
      id: newWorkflowId(),
      tenantId: input.tenantId,
      ...assetLocalization(spec.metadata),
      name,
      description: assetLocalization(spec.metadata).description ?? '',
      tags: spec.metadata.tags,
      version: 1,
      idempotencyKey: key,
      createFingerprint: key === null ? null : fingerprint,
      createdBy: input.actor,
      updatedBy: input.actor,
      createdAt: now,
      updatedAt: now
    };
    const draft: WorkflowDraftRecord = {
      id: newWorkflowDraftId(),
      tenantId: input.tenantId,
      workflowId: workflow.id,
      spec,
      digest: fingerprint,
      version: 1,
      createdBy: input.actor,
      updatedBy: input.actor,
      createdAt: now,
      updatedAt: now
    };
    const document = emptyEditorDocument();
    const editor: WorkflowEditorDocumentRecord = {
      id: newWorkflowEditorId(),
      tenantId: input.tenantId,
      workflowId: workflow.id,
      draftId: draft.id,
      document,
      viewDigest: editorViewDigest(document),
      viewVersion: 1,
      createdBy: input.actor,
      updatedBy: input.actor,
      createdAt: now,
      updatedAt: now
    };
    await this.store.createWorkflow(workflow, draft, editor);
    return { workflow, replayed: false };
  }

  async getWorkflow(tenantId: string, id: string): Promise<WorkflowRecord> {
    const workflow = await this.store.getWorkflow(tenantId, id);
    if (!workflow) throw new AgentPlatformError('workflow_not_found', 'workflow not found');
    return workflow;
  }

  /**
   * External workflow import (P12c batch 5b, legacy `POST /api/v1/workflows/imports`).
   * The adapter converts the pinned export against the platform-owned scaffold;
   * a conversion with resolution items returns `needs_resolution` and persists
   * NOTHING. When the graph converts directly, the derived spec is revalidated
   * independently (the persistence side never trusts the adapter's in-memory
   * proof) and then persisted through the normal create path.
   */
  async importWorkflow(input: {
    tenantId: string;
    name: import('@keeco/contracts').AssetText;
    i18n?: import('@keeco/contracts').AssetI18n;
    actor: string;
    source: unknown;
  }): Promise<{
    status: 'imported' | 'needs_resolution';
    workflow?: WorkflowRecord;
    diagnosticCodes: string[];
    resolutionItems: WorkflowImportResolutionItem[];
  }> {
    requireValues(input.tenantId, input.actor);
    const source = parseWorkflowImportSource(input.source);
    const conversion =
      source.kind === 'coze' ? convertCozeCanvas(source) : convertBishengFlow(source);
    if (conversion.resolutionItems.length > 0 || conversion.spec === null) {
      return {
        status: 'needs_resolution',
        diagnosticCodes: conversion.diagnosticCodes,
        resolutionItems: conversion.resolutionItems
      };
    }
    const scaffold = source.kind === 'coze' ? source.coze.scaffold : source.bisheng.scaffold;
    validateExternalWorkflowDerivedSpec(scaffold, conversion.spec);
    const { workflow } = await this.createWorkflow({
      tenantId: input.tenantId,
      name: input.name,
      actor: input.actor,
      spec: conversion.spec
    });
    return {
      status: 'imported',
      workflow,
      diagnosticCodes: conversion.diagnosticCodes,
      resolutionItems: []
    };
  }

  listWorkflows(tenantId: string, options: WorkflowListOptions = {}): Promise<WorkflowRecord[]> {
    return this.store.listWorkflows(tenantId, options);
  }

  /** Legacy Rename: metadata CAS, independent of the draft CAS. */
  async renameWorkflow(input: {
    tenantId: string;
    workflowId: string;
    expectedVersion: number;
    name: import('@keeco/contracts').AssetText;
    i18n?: import('@keeco/contracts').AssetI18n;
    actor: string;
  }): Promise<WorkflowRecord> {
    requireValues(input.actor);
    const current = await this.getWorkflow(input.tenantId, input.workflowId);
    assertVersion(input.expectedVersion, current.version);
    let name: string;
    try {
      name = assetLocalization({ name: input.name, i18n: input.i18n }).name;
    } catch {
      throw new AgentPlatformError('agent_invalid', 'name or i18n is invalid');
    }
    const displayName = localizedText(name).trim();
    if (displayName === '' || runeCount(displayName) > 256 || CONTROL_CHARS.test(displayName))
      throw new AgentPlatformError('agent_invalid', 'workflow name malformed');
    const next: WorkflowRecord = {
      ...current,
      name,
      version: current.version + 1,
      updatedBy: input.actor.trim(),
      updatedAt: this.now()
    };
    await this.store.saveWorkflow(next, current.version);
    return next;
  }

  async getDraft(tenantId: string, workflowId: string): Promise<WorkflowDraftRecord> {
    await this.getWorkflow(tenantId, workflowId);
    const draft = await this.store.getWorkflowDraft(tenantId, workflowId);
    if (!draft) throw new AgentPlatformError('workflow_draft_not_found', 'draft not found');
    return draft;
  }

  async saveDraft(input: {
    tenantId: string;
    workflowId: string;
    expectedVersion: number;
    spec: unknown;
    actor: string;
  }): Promise<WorkflowDraftRecord> {
    requireValues(input.actor);
    const current = await this.getDraft(input.tenantId, input.workflowId);
    assertVersion(input.expectedVersion, current.version);
    const spec = parseAuthoringSpec(migrateAssetDocument(input.spec), parseWorkflowSpec);
    if (!isWorkflowSpecIdentity(spec))
      throw new AgentPlatformError(
        'agent_invalid',
        'spec identity must be workflow.tlaic.io/v1alpha1 / Workflow'
      );
    const next: WorkflowDraftRecord = {
      ...current,
      spec,
      digest: fingerprintWorkflowSpec(spec).digest,
      version: current.version + 1,
      updatedBy: input.actor.trim(),
      updatedAt: this.now()
    };
    await this.store.saveWorkflowDraft(next, current.version);
    return next;
  }

  async patchDraft(input: {
    tenantId: string;
    workflowId: string;
    actor: string;
    expectedVersion: number;
    operations: unknown;
  }): Promise<WorkflowDraftRecord> {
    requireValues(input.actor);
    const current = await this.getDraft(input.tenantId, input.workflowId);
    assertVersion(input.expectedVersion, current.version);
    const spec = applyWorkflowPatch(current.spec, input.operations);
    // saveDraft re-reads the version and the store performs CAS. A concurrent
    // writer cannot be overwritten, including between our parse and commit.
    return this.saveDraft({ ...input, spec });
  }

  async getEditorDocument(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowEditorDocumentRecord> {
    await this.getWorkflow(tenantId, workflowId);
    const editor = await this.store.getWorkflowEditorDocument(tenantId, workflowId);
    if (!editor)
      throw new AgentPlatformError(
        'workflow_editor_document_not_found',
        'editor document not found'
      );
    return editor;
  }

  async saveEditorDocument(input: {
    tenantId: string;
    workflowId: string;
    expectedViewVersion: number;
    document: EditorDocument;
    actor: string;
  }): Promise<WorkflowEditorDocumentRecord> {
    requireValues(input.actor);
    const current = await this.getEditorDocument(input.tenantId, input.workflowId);
    assertVersion(input.expectedViewVersion, current.viewVersion);
    assertEditorDocument(input.document);
    const document = structuredClone(input.document);
    const next: WorkflowEditorDocumentRecord = {
      ...current,
      document,
      viewDigest: editorViewDigest(document),
      viewVersion: current.viewVersion + 1,
      updatedBy: input.actor.trim(),
      updatedAt: this.now()
    };
    await this.store.saveWorkflowEditorDocument(next, current.viewVersion);
    return next;
  }

  async validateDraft(tenantId: string, workflowId: string): Promise<ValidationIssue[]> {
    const draft = await this.getDraft(tenantId, workflowId);
    return validateWorkflowSpec(draft.spec);
  }

  /** Pin an immutable revision from the current draft (zero-error specs). */
  async pinRevision(input: {
    tenantId: string;
    workflowId: string;
    actor: string;
  }): Promise<WorkflowRevisionRecord> {
    requireValues(input.actor);
    const draft = await this.getDraft(input.tenantId, input.workflowId);
    let canonical;
    try {
      canonical = canonicalizeWorkflowSpec(draft.spec);
    } catch {
      throw new AgentPlatformError(
        'agent_spec_not_valid',
        'draft spec has validation errors; resolve them before pinning a revision'
      );
    }
    const revisionDigest = `sha256:${createHash('sha256')
      .update(`${draft.workflowId}:${canonical.digest}`, 'utf8')
      .digest('hex')}`;
    const existing = await this.store.listWorkflowRevisions(input.tenantId, input.workflowId, {
      limit: 200
    });
    const duplicate = existing.find((revision) => revision.revisionDigest === revisionDigest);
    if (duplicate) return duplicate;
    const revision: WorkflowRevisionRecord = {
      id: newWorkflowRevisionId(),
      tenantId: input.tenantId,
      workflowId: input.workflowId,
      canonicalSpec: structuredClone(draft.spec),
      behaviorDigest: canonical.digest,
      revisionDigest,
      candidateId: null,
      decisionId: null,
      createdBy: input.actor.trim(),
      createdAt: this.now()
    };
    await this.store.insertWorkflowRevision(revision);
    return revision;
  }

  async getRevision(tenantId: string, id: string): Promise<WorkflowRevisionRecord> {
    const revision = await this.store.getWorkflowRevision(tenantId, id);
    if (!revision)
      throw new AgentPlatformError('workflow_revision_not_found', 'revision not found');
    return revision;
  }

  listRevisions(
    tenantId: string,
    workflowId: string,
    options: { limit?: number } = {}
  ): Promise<WorkflowRevisionRecord[]> {
    return this.store.listWorkflowRevisions(tenantId, workflowId, options);
  }

  /**
   * Legacy agent → workflow binding (`/bound-workflow/upsert`). The agent row and native draft
   * carry the same pointer; dual CAS keeps concurrent binds and draft edits
   * from clobbering each other. Binding to a workflow outside the
   * tenant (or a missing one) is refused.
   *
   * T1: this pair remains for legacy immediate-save consumers only. The
   * conversational studio now saves binding + draft + avatar through
   * AgentAuthoringService.updateDraft's unified transaction, so a failed
   * save never leaves a half-updated association behind.
   */
  async bindWorkflow(input: {
    tenantId: string;
    agentId: string;
    workflowId: string;
    actor: string;
  }): Promise<AgentRecord> {
    requireValues(input.tenantId, input.agentId, input.workflowId, input.actor);
    const agent = await this.store.getAgent(input.tenantId, input.agentId);
    if (!agent) throw new AgentPlatformError('agent_not_found', 'agent not found');
    await this.getWorkflow(input.tenantId, input.workflowId);
    if (agent.boundWorkflowId === input.workflowId) return agent;
    const next: AgentRecord = {
      ...agent,
      boundWorkflowId: input.workflowId,
      version: agent.version + 1,
      updatedBy: input.actor.trim(),
      updatedAt: this.now()
    };
    await this.saveWorkflowBinding(agent, next);
    return next;
  }

  /** Legacy `/bound-workflow/delete`: clear the pointer, CAS on the agent. */
  async unbindWorkflow(input: {
    tenantId: string;
    agentId: string;
    actor: string;
  }): Promise<AgentRecord> {
    requireValues(input.tenantId, input.agentId, input.actor);
    const agent = await this.store.getAgent(input.tenantId, input.agentId);
    if (!agent) throw new AgentPlatformError('agent_not_found', 'agent not found');
    if (agent.boundWorkflowId === null) return agent;
    const next: AgentRecord = {
      ...agent,
      boundWorkflowId: null,
      version: agent.version + 1,
      updatedBy: input.actor.trim(),
      updatedAt: this.now()
    };
    await this.saveWorkflowBinding(agent, next);
    return next;
  }

  private async saveWorkflowBinding(current: AgentRecord, next: AgentRecord): Promise<void> {
    const draft = await this.store.getDraft(current.tenantId, current.id);
    if (!draft || !isGraphAgentSpec(draft.spec)) {
      await this.store.saveAgent(next, current.version);
      return;
    }
    const spec = structuredClone(draft.spec);
    if (next.boundWorkflowId) spec.workflowId = next.boundWorkflowId;
    else delete spec.workflowId;
    await this.store.saveDraftWithAgent(
      {
        ...draft,
        spec,
        digest: fingerprintSpec(spec).digest,
        version: draft.version + 1,
        updatedBy: next.updatedBy,
        updatedAt: next.updatedAt
      },
      draft.version,
      next,
      current.version
    );
  }
}

export type { WorkflowSpec };
