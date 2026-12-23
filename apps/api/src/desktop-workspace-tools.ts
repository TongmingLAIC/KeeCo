import { executionValueDigest, nativeToolDispatchQuery } from '@keeco/agent-runtime';
import { desktopFiles, desktopPathSearch } from './desktop-file-support.js';
import { localWorkspaceTargetGuard } from './local-project-context.js';
import type { mountLocalBuiltinTools } from './local-builtin-tools.js';

export function desktopWorkspaceTools(
  input: Pick<
    Parameters<typeof mountLocalBuiltinTools>[0],
    | 'db'
    | 'runs'
    | 'permissions'
    | 'context'
    | 'desktopFilePlugins'
    | 'workspaceOf'
    | 'canSearchLocalPaths'
  >
) {
  const { db, runs, permissions, context, desktopFilePlugins: plugins } = input;
  const folders = context.localProjectFolders;
  if (!desktopFiles || !plugins || !folders) return [];
  const { tools: desktopFileTools, workspaceSession: localWorkspaceSession } = desktopFiles;
  const paths =
    desktopPathSearch && plugins.pathSearch && input.canSearchLocalPaths
      ? [desktopPathSearch.tool(folders, plugins.pathSearch, input.canSearchLocalPaths)]
      : [];
  if (!context.get('workspaceFiles')) return paths;
  const workspace = desktopFileTools(async (operation, args, run, signal, dispatch) => {
    const principal = run.input.principal;
    const sessionId = run.input.sessionContext?.sessionId;
    const proof = principal?.localOwnerAuthentication;
    const native = dispatch?.native;
    if (
      !sessionId ||
      principal?.subject.kind !== 'user' ||
      !proof ||
      !native ||
      native.runId !== run.id ||
      native.callId !== 'tool:' + dispatch.callId ||
      typeof args.path !== 'string'
    )
      throw new Error('desktop_file_dispatch_invalid');
    const actor = { tenantId: principal.tenantId, userId: principal.subject.id };
    const scope = await input.workspaceOf(actor, sessionId);
    if (!scope || !(await folders.has(actor, scope.rootId)))
      throw new Error('desktop_workspace_required');
    const path = args.path;
    const expectedVersion =
      typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined;
    const digest = executionValueDigest(dispatch.declaredArguments ?? args);
    const validate = async () => {
      signal?.throwIfAborted();
      const live = await runs.getRun(run.id);
      const declared = await runs.readNativeToolDispatch(native);
      const current = live?.input.principal;
      if (
        !live ||
        !localWorkspaceSession(live) ||
        live.status !== 'running' ||
        live.barrier.active ||
        live.input.sessionContext?.sessionId !== sessionId ||
        current?.subject.kind !== 'user' ||
        current.subject.id !== actor.userId ||
        current.tenantId !== actor.tenantId ||
        current.localOwnerAuthentication?.ownerId !== proof.ownerId ||
        current.localOwnerAuthentication.deviceId !== proof.deviceId ||
        declared?.capabilityId !== operation ||
        declared.capabilityVersion !== '1.0.0' ||
        executionValueDigest(declared.arguments) !== digest ||
        !(await runs.revalidateSessionRun?.(live.id, sessionId))?.ok
      )
        throw new Error('desktop_file_dispatch_invalid');
      const selected = await input.workspaceOf(actor, sessionId);
      if (
        selected?.rootId !== scope.rootId ||
        selected.kind !== scope.kind ||
        selected.revision !== scope.revision ||
        !(await folders.has(actor, scope.rootId))
      )
        throw new Error('workspace_folder_changed');
      await permissions.assertCall(
        live,
        operation,
        declared.arguments,
        dispatch.callId,
        undefined,
        scope
      );
      signal?.throwIfAborted();
    };
    await validate();
    return plugins.workspace(
      { ...actor, ownerId: proof.ownerId, deviceId: proof.deviceId },
      operation,
      {
        runId: run.id,
        sessionId,
        callId: dispatch.callId,
        scope: scope.kind,
        target: executionValueDigest([scope.rootId, scope.revision, path])
      },
      async (consume) =>
        db.withCommitGuard(
          [
            localWorkspaceTargetGuard(sessionId, scope, true),
            { ...nativeToolDispatchQuery(native, true), expectRows: 1 }
          ],
          async () => {
            await validate();
            const files = context.get('workspaceFiles');
            if (!files) throw new Error('desktop_workspace_required');
            const source = await files.desktopFile(actor, scope.rootId, path, expectedVersion);
            await validate();
            return consume(source);
          }
        )
    );
  }).flatMap((tool) => {
    const display = plugins.toolDisplay(tool.id);
    return display ? [{ ...tool, display }] : [];
  });
  return [...paths, ...workspace];
}
