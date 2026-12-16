import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { ConfirmationDetails } from './ConfirmationDetails';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, Download } from 'lucide-react';
import { mcpFrameworkForClient } from '@keeco/contracts';
import { apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export const installMcpClient = (id: string) =>
  apiCommand<{ installed: true }>(
    '/api/v1/plugin-mcp/clients/' + encodeURIComponent(id) + '/install',
    { consent: true }
  );

export function McpClientInstall({
  id,
  serviceName,
  name,
  installed = false,
  error,
  handshake,
  onIssuing
}: {
  id: string;
  serviceName: string;
  name: string;
  installed?: boolean;
  error?: string | undefined;
  handshake?: string | null | undefined;
  onIssuing?: ((busy: boolean) => void) | undefined;
}) {
  const queries = useQueryClient();
  const install = useMutation({
    mutationFn: () => installMcpClient(id),
    onMutate: () => onIssuing?.(true),
    onSettled: () => onIssuing?.(false),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['plugin-mcp-sharing'] })
  });
  if (!mcpFrameworkForClient(name)) return null;
  const added = installed || install.isSuccess;
  const problem = install.error?.message ?? (!install.isSuccess && error);
  return (
    <div className="mcp-client-install">
      {added && (
        <StatusNotice as="strong" tone="info" role="status">
          <Check size={15} aria-hidden />
          {copy('已添加到 {{name}}', { name })}
        </StatusNotice>
      )}
      <p className="mcp-help">
        {added
          ? handshake
            ? copy('最近握手来自 {{name}}。', { name: handshake })
            : copy('重新打开 {{name}} 后即可加载此连接。', { name })
          : copy('将服务地址和访问凭证写入本机 {{name}} 的用户配置。', { name })}
      </p>
      {problem && (
        <StatusNotice as="p" tone="error" role="alert">
          {problem}
        </StatusNotice>
      )}
      <ConfirmActionButton
        type={added ? 'text' : 'default'}
        icon={<Download size={15} />}
        loading={install.isPending}
        disabled={install.isPending}
        danger={false}
        confirmationTone="warning"
        confirmTitle={copy('添加到 {{name}}？', { name })}
        confirmLabel={copy('确认添加')}
        confirmContent={
          <>
            <p>{copy('将服务地址和访问凭证写入本机 {{name}} 的用户配置。', { name })}</p>
            <ConfirmationDetails
              rows={[
                [copy('MCP 服务'), serviceName],
                [copy('客户端'), name],
                [copy('位置'), copy('用户配置')]
              ]}
            />
          </>
        }
        onConfirm={() => install.mutateAsync()}
        describeError={(error) => (error instanceof Error ? error.message : '')}
      >
        {added ? copy('重新添加') : copy('添加到 {{name}}', { name })}
      </ConfirmActionButton>
    </div>
  );
}
