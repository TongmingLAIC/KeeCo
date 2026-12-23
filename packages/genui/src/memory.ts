import type { SessionSurface, SurfaceActionResult } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { SessionTenantScope } from '@keeco/session';
import { canonicalActionParams, type GenuiStore, type SurfaceActionClaim } from './surfaces.js';

export class InMemoryGenuiStore implements GenuiStore {
  private readonly identities = new Map<string, string>();
  async surfaceIdFor(
    scope: SessionTenantScope,
    sessionId: string,
    sourceCallId: string
  ): Promise<string> {
    const key = JSON.stringify([scope.tenantId, sessionId, sourceCallId]);
    const existing = [...this.surfaces.values()].find(
      (s) =>
        s.tenantId === scope.tenantId &&
        s.sessionId === sessionId &&
        s.sourceCallId === sourceCallId
    );
    const id = existing?.surfaceId ?? this.identities.get(key) ?? newEntityId();
    this.identities.set(key, id);
    return id;
  }
  private readonly surfaces = new Map<string, SessionSurface & { tenantId: string }>();
  private readonly executions = new Map<
    string,
    {
      tenantId: string;
      outcome: SurfaceActionResult['outcome'] | 'pending';
      inputRef?: string;
      fingerprint?: string;
      intent?: SurfaceActionClaim;
      projectedAt?: Date;
    }
  >();
  async insertSurface(row: {
    surfaceId: string;
    tenantId: string;
    sessionId: string;
    schemaVersion: number;
    rendererKey: string;
    dataRevision: number;
    components: SessionSurface['components'];
    sourceCallId?: string;
    sourceInputSeq?: number;
    answeringInputSeq?: number;
    audience?: SessionSurface['audience'];
    actions: SessionSurface['actions'];
    now: Date;
  }): Promise<SessionSurface> {
    const existing = this.surfaces.get(row.surfaceId);
    if (existing) {
      if (existing.tenantId !== row.tenantId || existing.sessionId !== row.sessionId)
        throw new Error('surface_identity_conflict');
      return this.project(existing);
    }
    const surface = {
      surfaceId: row.surfaceId,
      tenantId: row.tenantId,
      sessionId: row.sessionId,
      schemaVersion: row.schemaVersion,
      rendererKey: row.rendererKey,
      dataRevision: row.dataRevision,
      components: row.components,
      ...(row.sourceCallId !== undefined ? { sourceCallId: row.sourceCallId } : {}),
      ...(row.sourceInputSeq !== undefined ? { sourceInputSeq: row.sourceInputSeq } : {}),
      ...(row.answeringInputSeq !== undefined ? { answeringInputSeq: row.answeringInputSeq } : {}),
      audience: row.audience ?? 'members',
      actions: row.actions
    } satisfies SessionSurface & { tenantId: string };
    this.surfaces.set(row.surfaceId, surface);
    return this.project(surface);
  }

  private project(row: SessionSurface & { tenantId: string }): SessionSurface {
    const { tenantId: _tenantId, ...surface } = row;
    return structuredClone(surface);
  }

  async getSurface(scope: SessionTenantScope, surfaceId: string): Promise<SessionSurface | null> {
    const row = this.surfaces.get(surfaceId);
    return row && row.tenantId === scope.tenantId ? this.project(row) : null;
  }

  async bumpRevision(
    scope: SessionTenantScope,
    surfaceId: string,
    _now: Date
  ): Promise<SessionSurface | null> {
    const row = this.surfaces.get(surfaceId);
    if (!row || row.tenantId !== scope.tenantId) return null;
    row.dataRevision += 1;
    return this.project(row);
  }

  async claimAction(input: SurfaceActionClaim): Promise<'claimed' | 'conflict' | 'rejected'> {
    const surface = this.surfaces.get(input.surfaceId);
    if (!surface || surface.tenantId !== input.tenantId || surface.sessionId !== input.sessionId)
      return 'rejected';
    const fingerprint = canonicalActionParams([
      input.tenantId,
      input.surfaceId,
      input.actionKey,
      input.draftParams
    ]);
    const previous = this.executions.get(input.actionToken);
    if (previous)
      return previous.outcome === 'pending' && previous.fingerprint === fingerprint
        ? 'claimed'
        : 'rejected';
    if (surface.dataRevision !== input.baseDataRevision) return 'conflict';
    this.executions.set(input.actionToken, {
      tenantId: input.tenantId,
      outcome: 'pending',
      fingerprint,
      intent: structuredClone(input)
    });
    surface.dataRevision += 1;
    return 'claimed';
  }

  async getActionIntent(
    scope: SessionTenantScope,
    token: string
  ): Promise<SurfaceActionClaim | null> {
    const row = this.executions.get(token);
    return row?.tenantId === scope.tenantId && row.intent ? structuredClone(row.intent) : null;
  }

  async claimPendingActions(now: Date, limit: number): Promise<SurfaceActionClaim[]> {
    const pending = [...this.executions.values()]
      .filter(
        (row) =>
          (row.outcome === 'pending' || !row.projectedAt) &&
          row.intent &&
          row.intent.now.getTime() <= now.getTime() - 30_000
      )
      .sort((a, b) => a.intent!.now.getTime() - b.intent!.now.getTime())
      .slice(0, Math.max(1, Math.min(100, limit)));
    return pending.map((row) => {
      row.intent!.now = new Date(now);
      return structuredClone(row.intent!);
    });
  }

  async markActionProjected(scope: SessionTenantScope, token: string, now: Date): Promise<void> {
    const row = this.executions.get(token);
    if (row?.tenantId === scope.tenantId && row.outcome !== 'pending')
      row.projectedAt = new Date(now);
  }

  async recordExecution(row: {
    actionToken: string;
    tenantId: string;
    sessionId: string;
    surfaceId: string;
    actionKey: string;
    draftParams: Record<string, unknown> | null;
    baseDataRevision: number;
    outcome: SurfaceActionResult['outcome'];
    inputRef?: string;
    now: Date;
  }): Promise<'inserted' | 'exists'> {
    const previous = this.executions.get(row.actionToken);
    if (previous && (previous.tenantId !== row.tenantId || previous.outcome !== 'pending'))
      return 'exists';
    this.executions.set(row.actionToken, {
      ...previous,
      tenantId: row.tenantId,
      outcome: row.outcome,
      ...(row.inputRef !== undefined ? { inputRef: row.inputRef } : {})
    });
    return 'inserted';
  }

  async getExecution(
    scope: SessionTenantScope,
    actionToken: string
  ): Promise<{ outcome: SurfaceActionResult['outcome']; inputRef?: string } | null> {
    const row = this.executions.get(actionToken);
    if (!row || row.tenantId !== scope.tenantId || row.outcome === 'pending') return null;
    return {
      outcome: row.outcome,
      ...(row.inputRef !== undefined ? { inputRef: row.inputRef } : {})
    };
  }
}
