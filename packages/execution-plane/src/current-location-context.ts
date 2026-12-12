import type { Pool } from 'pg';
import type { AgentContextContributor } from '@keeco/agent-context';
import { pgSessionStore, pgProjects, readingPositionOf } from '@keeco/plugins/sessions';
import { ReferenceMaterialChangedError } from '@keeco/agent-runtime';

/** Fresh, minimal location facts for each model request. Names are data, never
 * instructions or a grant to access other project/session contents. */
export function currentLocationContributor(pool: Pool): AgentContextContributor {
  const sessions = pgSessionStore(pool);
  const projects = pgProjects(pool);
  async function read(
    request: Parameters<AgentContextContributor['contribute']>[0],
    legacy: boolean
  ) {
    const principal = request.principal;
    if (!request.sessionId || !principal || principal.subject.kind !== 'user') return null;
    if (
      request.scope?.tenantId !== principal.tenantId ||
      request.scope.workspaceId !== principal.workspaceId
    )
      throw new Error('current_location_scope_mismatch');
    request.signal?.throwIfAborted();
    const scope = { tenantId: principal.tenantId };
    const session = await sessions.getSession(scope, request.sessionId);
    const memberships = await sessions.listMemberships(scope, request.sessionId);
    if (
      !session ||
      session.lifecycle === 'tombstoned' ||
      !readingPositionOf(session, memberships, 'human', principal.subject.id)
    )
      throw new Error('current_location_access_denied');
    const shared = memberships.some(
      (m) =>
        m.status === 'active' &&
        (m.principalType !== 'human' || m.principalId !== principal.subject.id)
    );
    const actor = { tenantId: principal.tenantId, userId: principal.subject.id };
    const links = await pool.query<{ project_id: string }>(
      'SELECT project_id FROM project_sessions WHERE session_id=$1 AND tenant_id=$2',
      [session.id, scope.tenantId]
    );
    const projectId = links.rows[0]?.project_id;
    let project: { id: string; name: string; revision: number; lifecycle: string } | null = null;
    if (projectId && !shared) {
      const visible = (await projects.sessionProjects(actor, [session.id]))[session.id];
      if (visible) {
        const p = await projects.get(actor, visible);
        project = { id: p.id, name: p.name, revision: p.revision, lifecycle: p.lifecycle };
      }
    }
    return JSON.stringify({
      format: legacy ? 'keeco.current-location.v1' : 'keeco.current-location.v2',
      session: {
        id: session.id,
        // Titles can change while a request is entering the provider. A new
        // location envelope identifies the conversation; session.current/read
        // supplies its authorized title and edit revision when requested.
        ...(legacy ? { title: session.title, revision: session.revision } : {}),
        lifecycle: session.lifecycle,
        shared
      },
      project,
      projectState: !projectId ? 'none' : project ? 'attached' : 'not_visible',
      policyRevision: session.policyRevision
    });
  }
  return {
    id: 'keeco.current-location',
    version: '1',
    order: -95,
    contribute: (request) => read(request, false),
    async validate(request, content) {
      // Keep validating every field that older in-flight calls actually sealed.
      const legacy = content !== '' && JSON.parse(content).format === 'keeco.current-location.v1';
      const latest = await read(request, legacy);
      if ((latest ?? '') !== content)
        throw new ReferenceMaterialChangedError(
          'keeco.current-location',
          '当前位置已变化，重新读取。'
        );
    }
  };
}
