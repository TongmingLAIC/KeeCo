import { agentAuthoring } from '@keeco/shared/pluginUI/agentAuthoring';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { ContentState } from '@keeco/components/basic/ContentState';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { SaveButton } from '@keeco/components/basic/Controls';
import {
  Alert,
  App,
  Button,
  Col,
  Empty,
  Form,
  Input,
  InputNumber,
  Row,
  Select,
  Space,
  Tag,
  Typography
} from '@keeco/components/basic';
import { Save } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type {
  InstallationConfigurationBinding,
  InstallationOperatorConfigDeclaration
} from '@keeco/shared/api/types/agentLifecycle';

const { Text } = Typography;

interface SandboxInstallationConfigurationPanelProps {
  installationId: string;
  disabled?: boolean;
}

type Values = Record<string, string | undefined>;

function bindingValue(
  declaration: InstallationOperatorConfigDeclaration,
  binding?: InstallationConfigurationBinding
) {
  return declaration.sensitive ? binding?.secretRef : binding?.value;
}

export function SandboxInstallationConfigurationPanel({
  installationId,
  disabled
}: SandboxInstallationConfigurationPanelProps) {
  if (!agentAuthoring) return <UnavailableSurface />;
  const { useInstallationConfiguration, useUpdateInstallationConfiguration } = agentAuthoring;

  const { message } = App.useApp();
  const query = useInstallationConfiguration(installationId);
  const update = useUpdateInstallationConfiguration();
  const [values, setValues] = useState<Values>({});
  const [baseline, setBaseline] = useState<Values>({});

  const remoteIdentity = query.data ? `${query.data.generation}:${query.data.specDigest}` : '';

  useEffect(() => {
    if (!query.data) return;
    const next: Values = {};
    for (const declaration of query.data.schema) {
      const binding = query.data.configuration.find((item) => item.name === declaration.name);
      next[declaration.name] = bindingValue(declaration, binding);
    }
    setValues(next);
    setBaseline(next);
  }, [remoteIdentity]);

  const dirty = useMemo(
    () => JSON.stringify(values) !== JSON.stringify(baseline),
    [baseline, values]
  );

  useManagementDraft(dirty, update.isPending);
  if (query.isLoading) {
    return <ContentState busy title="正在读取插件配置" />;
  }

  if (query.error) {
    return (
      <Alert
        type="error"
        showIcon
        title="无法读取运行参数"
        description={query.error.message}
        action={<Button onClick={() => void query.refetch()}>重试</Button>}
      />
    );
  }

  const configuration = query.data;
  if (!configuration) return null;
  const activeConfiguration = configuration;

  async function save() {
    const missing = activeConfiguration.schema.find(
      (item) => item.required && !item.default && !values[item.name]?.trim()
    );
    if (missing) {
      void message.warning(`请填写必填参数 ${missing.name}`);
      return;
    }

    const bindings = activeConfiguration.schema.flatMap<InstallationConfigurationBinding>(
      (item) => {
        const value = values[item.name]?.trim();
        if (!value) return [];
        return [
          item.sensitive ? { name: item.name, secretRef: value } : { name: item.name, value }
        ];
      }
    );
    try {
      await update.mutateAsync({
        installationId,
        body: {
          environmentId: activeConfiguration.environmentId,
          expectedGeneration: activeConfiguration.generation,
          configuration: bindings
        }
      });
      void message.success('配置已保存');
    } catch (error) {
      void message.error(error instanceof Error ? error.message : '运行参数保存失败');
    }
  }

  return (
    <Space orientation="vertical" size={16} className="agent-sandbox-full-width">
      {configuration.schema.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="无可配置参数" />
      ) : (
        <Form layout="vertical" disabled={disabled || update.isPending}>
          <Row gutter={[16, 0]}>
            {configuration.schema.map((item) => {
              const missing = item.required && !item.default && !values[item.name]?.trim();
              const label = (
                <Space size={6}>
                  <span>{item.name}</span>
                  <Tag color={item.changeImpact === 'restart' ? 'orange' : 'default'}>
                    {item.changeImpact === 'restart' ? '重启' : '重载'}
                  </Tag>
                </Space>
              );
              if (item.sensitive) {
                return (
                  <Col xs={24} md={12} key={item.name}>
                    <Form.Item
                      label={label}
                      required={item.required}
                      validateStatus={missing ? 'error' : undefined}
                      help={missing ? '请填写 secret://scope/name 引用' : undefined}
                    >
                      <Input
                        aria-label={`运行参数 ${item.name}`}
                        placeholder="secret://scope/name"
                        value={values[item.name]}
                        onChange={(event) =>
                          setValues((current) => ({ ...current, [item.name]: event.target.value }))
                        }
                      />
                    </Form.Item>
                  </Col>
                );
              }
              if (item.type === 'bool') {
                return (
                  <Col xs={24} md={12} key={item.name}>
                    <Form.Item label={label} required={item.required}>
                      <Select
                        aria-label={`运行参数 ${item.name}`}
                        allowClear={!item.required || Boolean(item.default)}
                        placeholder={item.default ? `默认：${item.default}` : '使用发布默认值'}
                        value={values[item.name]}
                        options={[
                          { value: 'true', label: 'true' },
                          { value: 'false', label: 'false' }
                        ]}
                        onChange={(value) =>
                          setValues((current) => ({ ...current, [item.name]: value }))
                        }
                      />
                    </Form.Item>
                  </Col>
                );
              }
              if (item.type === 'number') {
                return (
                  <Col xs={24} md={12} key={item.name}>
                    <Form.Item label={label} required={item.required}>
                      <InputNumber
                        aria-label={`运行参数 ${item.name}`}
                        className="agent-sandbox-full-width"
                        placeholder={item.default ? `默认：${item.default}` : undefined}
                        value={values[item.name] ? Number(values[item.name]) : undefined}
                        onChange={(value) =>
                          setValues((current) => ({
                            ...current,
                            [item.name]: value === null ? undefined : String(value)
                          }))
                        }
                      />
                    </Form.Item>
                  </Col>
                );
              }
              return (
                <Col xs={24} md={12} key={item.name}>
                  <Form.Item label={label} required={item.required}>
                    <Input
                      aria-label={`运行参数 ${item.name}`}
                      placeholder={item.default ? `默认：${item.default}` : undefined}
                      value={values[item.name]}
                      onChange={(event) =>
                        setValues((current) => ({ ...current, [item.name]: event.target.value }))
                      }
                    />
                  </Form.Item>
                </Col>
              );
            })}
          </Row>
        </Form>
      )}

      <Space>
        <SaveButton
          variant="solid"
          icon={<Save size={14} />}
          disabled={disabled || !dirty || configuration.schema.length === 0}
          loading={update.isPending}
          onClick={() => void save()}
        >
          保存配置
        </SaveButton>
        {dirty ? <Text type="warning">未保存</Text> : <Text type="secondary">已保存</Text>}
      </Space>
    </Space>
  );
}
