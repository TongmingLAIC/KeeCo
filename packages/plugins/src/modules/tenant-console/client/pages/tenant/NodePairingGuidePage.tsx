import { RecordOverlayTitle } from './RecordOverlayTitle';
import { TriangleAlert } from 'lucide-react';
import { nodePairingQrValue, type NodePairingQrPayload } from '@keeco/contracts';
import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { Link2, QrCode } from 'lucide-react';
import {
  Button,
  ConfirmActionButton,
  ContentState,
  CopyableText,
  Drawer,
  Form,
  FormActions,
  Input,
  ListItemButton,
  QRCode,
  Select,
  Skeleton,
  StatusNotice
} from '@keeco/components/basic';
import { FieldGrid } from '@keeco/components/advanced';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { ManagementRouteButton } from '@keeco/plugins/libraries/console/client/pages/ManagementRouteButton';
import { EnterpriseResult } from './EnterpriseResult';
import { EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import { DeviceConsolePage, DeviceStatusTag } from './DeviceConsolePage';
import { REGISTER_NODE } from './EnterpriseRegistryPage';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { ApiError } from '@keeco/shared/api/errors';
import { nodePairingApi, type PairedNodeRow } from '@keeco/shared/api/interactions';
import { formatFullDateTime } from '@keeco/shared/domain';
import './NodePairingGuidePage.css';

/**
 * 所有操作都以当前会话的权威账号为属主。配对码只在签发响应里出现一次，
 * 节点凭据恰好包含确认的 kinds/providers；撤销的是凭据，设备和配对记录保留。
 */
const KIND_LABELS: Record<string, string> = {
  browser: '浏览器',
  computer: '桌面'
};

/** 节点进程当前真实支持的 provider（serve 侧钉的是 Playwright 适配器）。 */
const KNOWN_PROVIDERS = ['playwright'];
const PROVIDER_LABELS: Record<string, string> = { playwright: 'Playwright' };
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const TTL_CHOICES = [
  { value: 10 * 60_000, label: '10 分钟' },
  { value: 30 * 60_000, label: '30 分钟' },
  { value: 60 * 60_000, label: '60 分钟' }
];

interface IssueFormValues {
  kinds: NodePairingQrPayload['kinds'][number];
  providers: string;
  deviceId?: string;
  ttlMs: number;
}

const selected = <T extends string>(value: T | T[] | undefined, fallback: T[]): T[] =>
  Array.isArray(value) ? (value.length ? value : fallback) : value ? [value] : fallback;

/** 撤销原因落审计事实：属主从控制台撤销（服务端要求 1–200 字符）。 */
const REVOKE_REASON = 'owner-revoked-from-console';

/** 服务端写入的撤销原因码；未知的自由文本原样显示。 */
const REVOKE_REASON_LABELS: Record<string, string> = {
  [REVOKE_REASON]: '所有者在控制台撤销',
  device_blocked: '设备已被禁止访问'
};

const shortId = (id: string): string => (id.length > 12 ? `${id.slice(0, 12)}…` : id);
const displayId = (id: string): string =>
  id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
const providerLabel = (provider: string): string => PROVIDER_LABELS[provider] ?? '其他驱动';
const kindNames = (kinds: string[]) =>
  kinds.map((kind) => KIND_LABELS[kind] ?? '其他节点').join('、');
const nodeName = (row: PairedNodeRow) => (kindNames(row.kinds) || '交互') + '节点';
const revocationText = (reason: string | null) =>
  reason ? (REVOKE_REASON_LABELS[reason] ?? '其他撤销原因') : '';
const compactTime = (value: string): string =>
  formatFullDateTime(value)
    .replace(/^\d{4}-/, '')
    .replace(/:\d{2}$/, '');

interface IssuedPairing {
  code: string;
  expiresMs: number;
  kinds: string[];
  providers: string[];
  deviceId?: string;
  qr: string | null;
}

export default function TenantNodePairingGuidePage() {
  const owner = useContext(AuthContext)?.user?.name || '当前账号';
  const [issuing, setIssuing] = useState(false);
  const [nodes, setNodes] = useState<PairedNodeRow[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    type: 'success' | 'warning' | 'error';
    text: string;
  } | null>(null);
  const [issued, setIssued] = useState<IssuedPairing | null>(null);
  const [loading, setLoading] = useState(true);
  const issuingRequest = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [form] = Form.useForm<IssueFormValues>();
  const [search, setSearch] = useSearchParams();
  const { pathname } = useLocation();
  const { tid } = useAdminRouteQuery();
  const detailId = search.get('node') ?? '';
  const setDetail = (nodeId: string) =>
    setSearch((current) => {
      const next = new URLSearchParams(current);
      if (nodeId) next.set('node', nodeId);
      else next.delete('node');
      return next;
    });
  const watchedKinds = Form.useWatch('kinds', form);
  const watchedProviders = Form.useWatch('providers', form);
  const watchedTtl = Form.useWatch('ttlMs', form);
  const watchedDevice = Form.useWatch('deviceId', form);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const body = await nodePairingApi.listNodes();
      setNodes(body.nodes);
      setUnavailable(false);
    } catch (cause) {
      const absent = cause instanceof ApiError && cause.isNotFound;
      if (absent || (cause instanceof ApiError && (cause.status === 401 || cause.status === 403))) {
        setNodes([]);
        setIssued(null);
        setNotice(null);
        setIssuing(false);
      }
      setUnavailable(absent);
      setError(
        absent ? '当前服务未提供节点配对。' : cause instanceof Error ? cause.message : String(cause)
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!issued) return;
    const expiry = window.setTimeout(
      () => {
        setIssued(null);
        setNotice({ type: 'warning', text: '配对码已过期，请重新签发。' });
      },
      Math.max(0, issued.expiresMs - Date.now())
    );
    return () => window.clearTimeout(expiry);
  }, [issued]);

  const issue = useCallback(async (values: IssueFormValues) => {
    if (issuingRequest.current) return;
    issuingRequest.current = true;
    setSubmitting(true);
    setNotice(null);
    setIssued(null);
    try {
      const deviceId = values.deviceId?.trim() ?? '';
      const scope = {
        kinds: selected(values.kinds, ['browser']),
        providers: selected(values.providers, KNOWN_PROVIDERS),
        ttlMs: values.ttlMs,
        ...(deviceId === '' ? {} : { deviceId })
      };
      const body = await nodePairingApi.issue(scope);
      let qr: string | null = null;
      try {
        qr = nodePairingQrValue({
          version: 1,
          code: body.code,
          expiresMs: body.expiresMs,
          kinds: scope.kinds,
          providers: scope.providers,
          ...(scope.deviceId ? { deviceId: scope.deviceId } : {})
        });
      } catch {
        qr = null;
      }
      // 码只在此刻展示一次；刷新或离开后不可再取。二维码携带同一码、能力、驱动和有效期。
      setIssued({
        code: body.code,
        expiresMs: body.expiresMs,
        kinds: scope.kinds,
        providers: scope.providers,
        ...(scope.deviceId ? { deviceId: scope.deviceId } : {}),
        qr
      });
      setIssuing(false);
      setNotice(null);
    } catch (cause) {
      setNotice({
        type: 'error',
        text: cause instanceof Error ? cause.message : String(cause)
      });
    } finally {
      issuingRequest.current = false;
      setSubmitting(false);
    }
  }, []);

  const revoke = useCallback(
    async (node: PairedNodeRow) => {
      setRevokingId(node.nodeId);
      setNotice(null);
      try {
        await nodePairingApi.revoke(node.nodeId, REVOKE_REASON);
        setNotice({
          type: 'success',
          text: `节点 ${shortId(node.nodeId)} 的凭据已撤销：该节点的命令通道立即失效。`
        });
        await refresh();
      } finally {
        setRevokingId(null);
      }
    },
    [refresh]
  );

  const pageDraft = useManagementFormDraft(issuing, submitting);
  const openIssuer = () => {
    setIssuing(true);
    setIssued(null);
    setNotice(null);
    form.resetFields();
  };
  const cancelIssuer = () => {
    setIssuing(false);
    setNotice(null);
  };
  const revokeButton = (row: PairedNodeRow) => (
    <ConfirmActionButton
      type="primary"
      loading={revokingId === row.nodeId}
      confirmTitle={
        <RecordOverlayTitle
          icon={TriangleAlert}
          tone="danger"
        >{`撤销${nodeName(row)} ${shortId(row.nodeId)} 的凭据？`}</RecordOverlayTitle>
      }
      confirmLabel="确认撤销"
      describeError={(cause) => (cause instanceof Error ? cause.message : String(cause))}
      confirmContent={
        <>
          <p>撤销后无法再向该节点发送命令。远端已有活动可能仍在运行。</p>
          <FieldGrid
            columns={1}
            items={[
              { label: '设备', value: nodeName(row) },
              { label: '节点 ID', value: displayId(row.nodeId) }
            ]}
          />
          <StatusNotice tone="warning">设备和配对记录保留。</StatusNotice>
        </>
      }
      onConfirm={async () => {
        await revoke(row);
        setDetail('');
      }}
    >
      撤销凭据
    </ConfirmActionButton>
  );
  const credentialTag = (row: PairedNodeRow) =>
    row.revokedAt === null ? (
      <DeviceStatusTag color="success">生效</DeviceStatusTag>
    ) : (
      <DeviceStatusTag>已撤销</DeviceStatusTag>
    );
  const ledgerHeadings = ['节点', '能力', '驱动', '凭据状态', '操作'];
  const ledgerCells = (row: PairedNodeRow) => [
    <div className="device-console-stack">
      <ListItemButton
        variant="cell"
        className="device-console-name"
        aria-label={`查看${nodeName(row)} ${displayId(row.nodeId)}`}
        onClick={(event) => {
          event.stopPropagation();
          setDetail(row.nodeId);
        }}
      >
        <span className="device-registry-label">
          <Link2 size={18} aria-hidden />
          {nodeName(row)}
        </span>
      </ListItemButton>
      <span className="device-console-secondary" title={row.nodeId}>
        {displayId(row.nodeId)}
      </span>
    </div>,
    kindNames(row.kinds),
    row.providers.map(providerLabel).join('、'),
    row.revokedAt === null ? (
      credentialTag(row)
    ) : (
      <div className="device-console-stack">
        <span>{credentialTag(row)}</span>
        <span className="device-console-secondary" title={formatFullDateTime(row.revokedAt)}>
          {compactTime(row.revokedAt)}
          {row.revocationReason ? ' · ' + revocationText(row.revocationReason) : ''}
        </span>
      </div>
    ),
    <Button
      type="link"
      inline
      onClick={(event) => {
        event.stopPropagation();
        setDetail(row.nodeId);
      }}
    >
      查看详情
    </Button>
  ];
  const detail = nodes.find((row) => row.nodeId === detailId);
  const registerHref = (nodeId: string) =>
    rebaseAdminHref(tenantRoute(tid, 'interaction-devices', { [REGISTER_NODE]: nodeId }), pathname);

  const noticeBlock = notice ? (
    <StatusNotice
      as="div"
      tone={notice.type}
      role={notice.type === 'error' ? 'alert' : 'status'}
      className="device-console-notice"
    >
      {notice.text}
    </StatusNotice>
  ) : null;

  if (issuing)
    return (
      <ProPageContainer surface="admin">
        <div className="device-console-page">
          {noticeBlock}
          <div className="enterprise-detail-grid">
            <PagePanel>
              <EnterpriseDetailHeader
                icon={Link2}
                title={watchedDevice?.trim() ? '复用设备配对' : '配对新设备'}
                description={owner === '当前账号' ? owner : owner + ' · 当前账号'}
              />
              <Form
                form={form}
                layout="horizontal"
                labelAlign="left"
                colon={false}
                labelCol={{ xs: { span: 24 }, sm: { span: 7 } }}
                wrapperCol={{ xs: { span: 24 }, sm: { span: 17 } }}
                onValuesChange={pageDraft.changed}
                className="node-pairing-form"
                disabled={submitting}
                onFinish={(values) => void issue(values)}
                initialValues={{ kinds: 'browser', providers: 'playwright', ttlMs: 10 * 60_000 }}
                requiredMark={false}
              >
                <Form.Item className="node-pairing-field" label="所有者">
                  <span>{owner}</span>
                </Form.Item>
                <Form.Item
                  className="node-pairing-field"
                  label="能力范围"
                  name="kinds"
                  rules={[{ required: true, message: '至少选择一种能力范围' }]}
                >
                  <Select
                    options={Object.entries(KIND_LABELS).map(([value, label]) => ({
                      value,
                      label
                    }))}
                  />
                </Form.Item>
                <Form.Item
                  className="node-pairing-field"
                  label="驱动"
                  name="providers"
                  rules={[{ required: true, message: '至少选择一个驱动' }]}
                >
                  <Select
                    options={KNOWN_PROVIDERS.map((value) => ({ value, label: 'Playwright' }))}
                  />
                </Form.Item>
                <Form.Item className="node-pairing-field" label="配对码有效期" name="ttlMs">
                  <Select options={TTL_CHOICES} />
                </Form.Item>
                <Form.Item
                  className="node-pairing-field"
                  label="复用设备 ID（可选）"
                  name="deviceId"
                  rules={[
                    {
                      validator: async (_, value: string | undefined) => {
                        const trimmed = value?.trim() ?? '';
                        if (trimmed !== '' && !DEVICE_ID.test(trimmed))
                          throw new Error('请从节点台账复制完整的设备 ID');
                      }
                    }
                  ]}
                >
                  <Input aria-label="复用设备 ID（可选）" placeholder="留空以配对新设备" />
                </Form.Item>
                <StatusNotice tone="info">
                  仅向可信设备出示配对码。配对码仅展示一次，离开后不可再次查看。
                </StatusNotice>
                <FormActions className="enterprise-detail-actions">
                  <Button
                    color="primary"
                    variant="filled"
                    disabled={submitting}
                    onClick={cancelIssuer}
                  >
                    取消
                  </Button>
                  <Button type="primary" htmlType="submit" loading={submitting}>
                    签发配对码
                  </Button>
                </FormActions>
              </Form>
            </PagePanel>
            <PagePanel title="相关信息">
              <FieldGrid
                columns={1}
                items={[
                  { label: '能力', value: kindNames(selected(watchedKinds, ['browser'])) },
                  {
                    label: '驱动',
                    value: selected(watchedProviders, KNOWN_PROVIDERS).map(providerLabel).join('、')
                  },
                  { label: '设备', value: watchedDevice?.trim() || '新设备' },
                  {
                    label: '有效期',
                    value: TTL_CHOICES.find(
                      (choice) => choice.value === (watchedTtl ?? 10 * 60_000)
                    )?.label
                  },
                  { label: '可使用', value: '1 次' }
                ]}
              />
            </PagePanel>
          </div>
        </div>
      </ProPageContainer>
    );

  if (issued)
    return (
      <ProPageContainer surface="admin">
        <EnterpriseResult
          success
          title="配对码已签发"
          description="请立即在节点机器上完成配对。配对码仅展示一次，过期后需重新签发。"
          actions={
            <>
              <Button
                color="primary"
                variant="filled"
                onClick={() => {
                  setIssued(null);
                  setNotice(null);
                }}
              >
                完成
              </Button>
              <Button
                type="primary"
                onClick={() => {
                  setIssued(null);
                  void refresh();
                }}
              >
                查看节点
              </Button>
            </>
          }
        >
          <section aria-label="配对码" className="node-pairing-receipt">
            <h2>
              <QrCode size={18} aria-hidden />
              配对码
            </h2>
            <p>有效期至 {formatFullDateTime(new Date(issued.expiresMs).toISOString())}</p>
            <div className="node-pairing-issued">
              {issued.qr ? <QRCode value={issued.qr} size={152} /> : null}
              <div className="node-pairing-issued-copy">
                <CopyableText value={issued.code} className="node-pairing-code">
                  {issued.code}
                </CopyableText>
                <FieldGrid
                  items={[
                    { label: '能力范围', value: kindNames(issued.kinds) },
                    { label: '驱动', value: issued.providers.map(providerLabel).join('、') },
                    {
                      label: '设备',
                      value: issued.deviceId ? displayId(issued.deviceId) : '新设备'
                    },
                    { label: '所有者', value: owner },
                    {
                      label: '在节点机器上执行',
                      wide: true,
                      value: (
                        <CopyableText
                          code
                          value={`npm run cli -- interaction-node pair --code ${issued.code}`}
                        />
                      )
                    }
                  ]}
                />
              </div>
            </div>
          </section>
        </EnterpriseResult>
      </ProPageContainer>
    );
  const ledgerReady = !loading || nodes.length > 0;
  return (
    <DeviceConsolePage
      active="pairing"
      title="节点配对"
      description="签发一次性配对码，管理当前账号名下节点的凭据。"
      onRefresh={() => void refresh()}
      loading={loading}
      primaryAction={
        !error &&
        (nodes.length > 0 || issued) && (
          <Button type="primary" disabled={loading} onClick={openIssuer}>
            签发配对码
          </Button>
        )
      }
    >
      {noticeBlock}
      <PagePanel title="配对节点" flush aria-busy={loading}>
        {error && nodes.length > 0 && (
          <StatusNotice
            as="div"
            tone="error"
            role="alert"
            className="device-console-panel-notice"
            actions={
              <Button type="link" loading={loading} onClick={() => void refresh()}>
                重试
              </Button>
            }
          >
            无法加载节点台账，当前显示上次读取的记录。{error}
          </StatusNotice>
        )}
        {!ledgerReady ? (
          <div role="status" aria-label="正在加载节点台账" className="device-console-loading">
            <Skeleton active title={false} paragraph={{ rows: 3 }} />
          </div>
        ) : error && nodes.length === 0 ? (
          <ContentState
            tone="error"
            title={unavailable ? '节点配对不可用' : '无法加载节点台账'}
            description={error}
            actions={unavailable ? undefined : <Button onClick={() => void refresh()}>重试</Button>}
          />
        ) : nodes.length === 0 ? (
          <ContentState
            icon={<QrCode size={32} aria-hidden />}
            title="本账号还没有配对节点"
            description="签发配对码，并在节点机器上完成配对。"
            actions={
              issued ? undefined : (
                <Button type="primary" onClick={openIssuer}>
                  签发配对码
                </Button>
              )
            }
          />
        ) : (
          <table className="device-console-table" aria-label="配对节点">
            <thead>
              <tr>
                {ledgerHeadings.map((label) => (
                  <th scope="col" key={label}>
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {nodes.map((row) => (
                <tr
                  key={row.nodeId}
                  data-row-link
                  data-selected={row.nodeId === detailId || undefined}
                  onClick={() => setDetail(row.nodeId)}
                >
                  {ledgerCells(row).map((cell, i) => (
                    <td key={ledgerHeadings[i]}>
                      <span className="device-console-cell-label" aria-hidden>
                        {ledgerHeadings[i]}
                      </span>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {nodes.length > 0 && (
          <p className="device-console-footnote">当前显示 {nodes.length} 条记录</p>
        )}
      </PagePanel>
      <Drawer
        overlaySize="standard"
        title={
          <RecordOverlayTitle icon={Link2}>
            节点详情
            {detail && <span className="device-console-subtitle">{nodeName(detail)}</span>}
          </RecordOverlayTitle>
        }
        rootClassName="device-console-detail"
        footer={
          detail && (
            <div className="device-console-footer">
              <Button color="primary" variant="filled" onClick={() => setDetail('')}>
                关闭
              </Button>
              {detail.revokedAt === null && !error && !loading && revokeButton(detail)}
            </div>
          )
        }
        open={Boolean(detailId) && !loading}
        destroyOnHidden
        onClose={() => setDetail('')}
      >
        {detail ? (
          <>
            <p className="device-console-caption">节点所有者 · {owner}</p>
            <FieldGrid
              columns={1}
              items={[
                { label: '节点 ID', value: detail.nodeId, copy: true },
                { label: '设备 ID', value: detail.deviceId, copy: true },
                { label: '能力范围', value: kindNames(detail.kinds) },
                { label: '驱动', value: detail.providers.map(providerLabel).join('、') },
                { label: '凭据状态', value: credentialTag(detail) },
                { label: '授权域', value: detail.authorityDomain },
                detail.revokedAt !== null && {
                  label: '撤销时间',
                  value: formatFullDateTime(detail.revokedAt)
                },
                detail.revokedAt !== null && {
                  label: '撤销原因',
                  value: revocationText(detail.revocationReason)
                },
                detail.revokedAt === null &&
                  !error && {
                    label: '供企业使用',
                    value: (
                      <ManagementRouteButton type="link" inline to={registerHref(detail.nodeId)}>
                        注册为企业共享设备
                      </ManagementRouteButton>
                    )
                  }
              ]}
            />
            {detail.revokedAt === null && !error && (
              <StatusNotice tone="info">
                凭据生效不代表节点在线。注册后，本企业有效成员可使用该节点，凭据和配对仍归当前账号。
              </StatusNotice>
            )}
          </>
        ) : (
          <ContentState
            title="没有这个节点"
            description="它不在当前账号的节点台账中。"
            actions={<Button onClick={() => setDetail('')}>返回节点配对</Button>}
          />
        )}
      </Drawer>
    </DeviceConsolePage>
  );
}
