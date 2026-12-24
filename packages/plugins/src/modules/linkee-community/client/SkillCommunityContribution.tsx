import { skillInventory } from '@keeco/shared/pluginUI/skillInventory';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button, Drawer, Form, Input, Select, Typography } from '@keeco/components/basic';

import { apiCommand } from '@keeco/shared/api/client';
import {
  linkeeCommunitySubmissionUrl,
  linkeePublicationStatementVersion,
  localizedAsset
} from '@keeco/contracts';
import { CommunityPublishConsent } from './CommunityPublishConsent';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

interface PublicationForm {
  skillId: string;
  slug: string;
  version: string;
  changelog: string;
  tags: string[];
  operatingSystems: string[];
  clientTypes: string[];
  forkOfSkillId?: string;
  forkOfVersion?: string;
}
interface PublicationResult {
  mode: 'create' | 'update' | 'fork';
  publisher?: string;
  publisherId?: string;
  version: string;
  slug: string;
  files?: Array<{ path: string; bytes: number }>;
  remoteAssetId?: string;
  reviewStatus?: string;
  isListed?: boolean;
  replayed?: boolean;
}

export function SkillCommunityContribution({
  skillId,
  attribution,
  submissionsUrl,
  reviewStatus,
  open: shown,
  onClose
}: {
  skillId?: string;
  attribution?: string;
  submissionsUrl?: string | undefined;
  reviewStatus?: ReactNode;
  /** A page that opens the drawer itself passes this and gets no button of the drawer's own. */
  open?: boolean;
  onClose?(): void;
}) {
  if (!skillInventory) return <UnavailableSurface />;
  const { useSelfSkills } = skillInventory;

  const language = useInterfaceLanguage();
  const [opened, setOpened] = useState(false);
  const open = shown ?? opened;
  const setOpen = (next: boolean) => {
    setOpened(next);
    if (!next) onClose?.();
  };
  const [form] = Form.useForm<PublicationForm>();
  // A drawer opened for one skill starts on that skill.
  useEffect(() => {
    if (open && skillId) form.setFieldValue('skillId', skillId);
  }, [open, skillId, form]);
  const [review, setReview] = useState<{
    input: Record<string, unknown>;
    result: PublicationResult;
  }>();
  const [consent, setConsent] = useState(false);
  const client = useQueryClient();
  const skills = useSelfSkills({ enabled: open });
  const mutation = useMutation({
    mutationFn: async (input: Record<string, unknown>) =>
      (await apiCommand<{ data: PublicationResult }>('/api/v1/skills/hub/contributions', input))
        .data,
    onSuccess: (result) => {
      if (result.remoteAssetId)
        return client.invalidateQueries({ queryKey: ['linkee-work-review'] });
    }
  });
  const receipt = review && mutation.data?.reviewStatus ? mutation.data : undefined;
  const choices = (skills.data ?? []).filter(
    (skill) => skill.status === 'active' && skill.latestRevisionId
  );
  const submit = async (values: PublicationForm) => {
    const skill = choices.find((item) => item.id === values.skillId);
    if (!skill?.latestRevisionId) return;
    const input = {
      sourceKey: 'community',
      skillId: skill.id,
      revisionId: skill.latestRevisionId,
      slug: values.slug,
      version: values.version,
      changelog: values.changelog ?? '',
      tags: values.tags,
      compatibility: { operatingSystems: values.operatingSystems, clientTypes: values.clientTypes },
      ...(values.forkOfSkillId?.trim()
        ? {
            forkOfSkillId: values.forkOfSkillId.trim(),
            forkOfVersion: values.forkOfVersion?.trim()
          }
        : {}),
      confirm: false
    };
    setConsent(false);
    mutation.mutate(input, { onSuccess: (result) => setReview({ input, result }) });
  };
  const close = () => {
    setOpen(false);
    setReview(undefined);
    setConsent(false);
    mutation.reset();
  };
  return (
    <>
      {shown === undefined ? (
        <Button type="text" onClick={() => setOpen(true)}>
          {interfaceCopy('发布到社区')}
        </Button>
      ) : null}
      <Drawer
        open={open}
        onClose={close}
        overlaySize="standard"
        title={interfaceCopy('发布到社区')}
      >
        {open && reviewStatus}
        {skills.error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {skills.error.message}
          </StatusNotice>
        ) : null}
        <Form
          form={form}
          layout="vertical"
          disabled={mutation.isPending || !!receipt}
          onFinish={submit}
          onValuesChange={() => {
            setReview(undefined);
            setConsent(false);
            mutation.reset();
          }}
          initialValues={{ skillId, version: '1.0.0', changelog: '' }}
        >
          <Form.Item name="skillId" label={interfaceCopy('技能')} rules={[{ required: true }]}>
            <Select
              disabled={!!skillId || mutation.isPending || !!receipt}
              loading={skills.isLoading}
              showSearch
              optionFilterProp="label"
              options={choices.map((skill) => ({
                value: skill.id,
                label: localizedAsset(skill, language).name
              }))}
            />
          </Form.Item>
          <Form.Item
            name="slug"
            label={interfaceCopy('技能标识')}
            rules={[{ required: true }, { pattern: /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/ }]}
          >
            <Input minLength={3} maxLength={64} />
          </Form.Item>
          <Form.Item
            name="version"
            label={interfaceCopy('版本')}
            rules={[{ required: true }, { pattern: /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/ }]}
          >
            <Input />
          </Form.Item>
          <Form.Item name="changelog" label={interfaceCopy('版本更新记录')}>
            <Input.TextArea rows={3} maxLength={8000} />
          </Form.Item>
          <Form.Item
            name="tags"
            label={interfaceCopy('社区标签')}
            rules={[
              { required: true, type: 'array', min: 1, max: 12 },
              { type: 'array', defaultField: { type: 'string', whitespace: true, max: 32 } }
            ]}
          >
            <Select mode="tags" maxCount={12} />
          </Form.Item>
          <Form.Item
            name="operatingSystems"
            label={interfaceCopy('支持平台')}
            rules={[{ required: true }]}
          >
            <Select
              mode="multiple"
              optionFilterProp="label"
              options={[
                ['darwin', 'macOS'],
                ['win32', 'Windows'],
                ['linux', 'Linux'],
                ['android', 'Android'],
                ['ios', 'iOS']
              ].map(([value, label]) => ({ value, label }))}
            />
          </Form.Item>
          <Form.Item
            name="clientTypes"
            label={interfaceCopy('客户端')}
            rules={[{ required: true }]}
          >
            <Select
              mode="multiple"
              optionFilterProp="label"
              options={[
                ['desktop', interfaceCopy('桌面端')],
                ['web', 'Web'],
                ['mobile', interfaceCopy('移动端')]
              ].map(([value, label]) => ({ value, label }))}
            />
          </Form.Item>
          <Form.Item name="forkOfSkillId" label={interfaceCopy('来源技能 ID（可选）')}>
            <Input />
          </Form.Item>
          <Form.Item name="forkOfVersion" label={interfaceCopy('来源版本')}>
            <Input />
          </Form.Item>
          {!review ? (
            <Button type="primary" color="primary" htmlType="submit" loading={mutation.isPending}>
              {interfaceCopy('预览')}
            </Button>
          ) : null}
        </Form>
        {mutation.error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {mutation.error.message}
          </StatusNotice>
        ) : null}
        {review ? (
          <div>
            <Typography.Paragraph>
              {attribution && <>{attribution} · </>}
              {review.result.publisher} · {review.result.slug} · v{review.result.version} ·{' '}
              {review.result.mode === 'fork'
                ? 'Fork'
                : review.result.mode === 'update'
                  ? interfaceCopy('更新')
                  : interfaceCopy('新建')}
            </Typography.Paragraph>
            <ul>
              {review.result.files?.map((file) => (
                <li key={file.path}>
                  {file.path} · {file.bytes} B
                </li>
              ))}
            </ul>
            <Typography.Paragraph>
              {interfaceCopy('提交后将按社区规则审核并公开技能包。')}
            </Typography.Paragraph>
            {receipt ? (
              !reviewStatus && (
                <StatusNotice
                  as="p"
                  tone={
                    receipt.reviewStatus === 'rejected' && !receipt.replayed ? 'warning' : 'success'
                  }
                  role="status"
                >
                  {interfaceCopy(
                    receipt.replayed
                      ? '投稿已提交'
                      : receipt.reviewStatus === 'pending'
                        ? '提交成功，等待社区审核'
                        : receipt.reviewStatus === 'approved' && receipt.isListed
                          ? '已发布到社区'
                          : receipt.reviewStatus === 'rejected'
                            ? '社区审核未通过'
                            : '投稿已提交'
                  )}{' '}
                  · {receipt.remoteAssetId}
                </StatusNotice>
              )
            ) : (
              <>
                <CommunityPublishConsent value={consent} onChange={setConsent} />
                <Button
                  type="primary"
                  disabled={!consent}
                  loading={mutation.isPending}
                  onClick={() =>
                    mutation.mutate({
                      ...review.input,
                      expectedPublisherId: review.result.publisherId,
                      authorization: {
                        agreed: true,
                        statementVersion: linkeePublicationStatementVersion
                      },
                      confirm: true
                    })
                  }
                >
                  {interfaceCopy('公开提交')}
                </Button>
              </>
            )}
          </div>
        ) : null}
        {submissionsUrl && !(receipt && reviewStatus) && (
          <Button
            href={linkeeCommunitySubmissionUrl(submissionsUrl, receipt?.remoteAssetId)}
            target="_blank"
            rel="noreferrer"
          >
            {interfaceCopy('查看社区投稿')}
          </Button>
        )}
      </Drawer>
    </>
  );
}
