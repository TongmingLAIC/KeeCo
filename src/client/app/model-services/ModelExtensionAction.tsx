import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Alert,
  Button,
  ContentState,
  CopyableText,
  Disclosure,
  Input,
  LoadFailure,
  Modal,
  Select
} from '@keeco/components/basic';
import { matchesModelOperationSchema } from '@keeco/contracts/model-operation-schema';
import type { RegisteredModelServiceRoute } from '@keeco/contracts/omniroute/model-service-setup';
import { apiCommand } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import './ModelExtensionAction.css';

const endpoint = '/api/self/v1/gateway/operations';
type Operations = Pick<RegisteredModelServiceRoute, 'operations' | 'operationSchemas'>;

export function ModelExtensionAction({ model, disabled }: { model: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="text" disabled={disabled} onClick={() => setOpen(true)}>
        {copy('查看操作')}
      </Button>
      {open && !disabled && (
        <ModelExtensionDialog key={model} model={model} close={() => setOpen(false)} />
      )}
    </>
  );
}

function ModelExtensionDialog({ model, close }: { model: string; close(): void }) {
  const [choice, setChoice] = useState<string>();
  const [input, setInput] = useState('{}');
  const list = useQuery({
    queryKey: [...queryKeys.selfMaas.models, model, 'operations'],
    queryFn: ({ signal }) =>
      apiCommand<Operations>(endpoint, { model, describe: true }, { signal }),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false
  });
  const operations = Object.entries(list.data?.operations ?? {});
  const operation = choice ?? operations[0]?.[0];
  const schema = operation && list.data?.operationSchemas?.[operation];
  const call = useMutation({
    gcTime: 0,
    networkMode: 'always',
    retry: false,
    mutationFn: async () => {
      let value: unknown;
      try {
        value = JSON.parse(input);
      } catch {
        throw Error(copy('请填写有效的 JSON 对象。'));
      }
      if (!operation || !schema || !matchesModelOperationSchema(schema.input, value))
        throw Error(copy('输入与操作要求不符，请对照输入格式检查字段。'));
      try {
        return await apiCommand<Record<string, unknown>>(endpoint, {
          model,
          operation,
          version: list.data?.operations[operation],
          input: value
        });
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw Error(copy('调用失败，请检查模型连接与操作权限。'), { cause: error });
      }
    }
  });
  return (
    <Modal
      open
      title={copy('模型扩展操作')}
      onCancel={close}
      footer={null}
      closable={!call.isPending}
      keyboard={!call.isPending}
      mask={{ closable: !call.isPending }}
    >
      {list.isError ? (
        <LoadFailure title={copy('无法读取模型操作')} onRetry={list.refetch} />
      ) : list.isPending ? (
        <ContentState busy title={copy('读取中')} />
      ) : !schema ? (
        <ContentState title={copy('暂无可用操作')} />
      ) : (
        <div className="model-extension-operation">
          <div>
            {copy('模型 ID')} <CopyableText code value={model} />
          </div>
          <Select
            aria-label={copy('操作')}
            value={operation}
            disabled={call.isPending}
            options={operations.map(([id, version]) => ({
              label: `${id} @ ${version}`,
              value: id
            }))}
            onChange={(id) => {
              setChoice(id);
              setInput('{}');
              call.reset();
            }}
          />
          <strong>{schema.description}</strong>
          <Disclosure open>
            <Disclosure.Summary>{copy('输入格式')}</Disclosure.Summary>
            <pre tabIndex={0}>{JSON.stringify(schema.input, null, 2)}</pre>
          </Disclosure>
          <Disclosure>
            <Disclosure.Summary>{copy('输出格式')}</Disclosure.Summary>
            <pre tabIndex={0}>{JSON.stringify(schema.output, null, 2)}</pre>
          </Disclosure>
          <Input.TextArea
            aria-label={copy('输入参数（JSON）')}
            autoSize={{ minRows: 3, maxRows: 10 }}
            value={input}
            disabled={call.isPending}
            onChange={(event) => {
              setInput(event.target.value);
              call.reset();
            }}
          />
          <span>{copy('执行后会将输入参数发送给模型供应商，可能产生费用。')}</span>
          <Button type="primary" loading={call.isPending} onClick={() => call.mutate()}>
            {copy('执行操作')}
          </Button>
          {call.isError && <Alert type="error" showIcon title={call.error.message} />}
          {call.isSuccess && (
            <pre tabIndex={0} role="status">
              {JSON.stringify(call.data, null, 2)}
            </pre>
          )}
        </div>
      )}
    </Modal>
  );
}
