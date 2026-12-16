import { RecordOverlayTitle } from './RecordOverlayTitle';
import { TriangleAlert } from 'lucide-react';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import { useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { Globe, Share2, Plus } from 'lucide-react';
import {
  Button,
  ConfirmActionButton,
  CopyableText,
  Drawer,
  Form,
  ListItemButton,
  Modal,
  Skeleton,
  Tag
} from '@keeco/components/basic';
import { DetailSection, DetailSummary, FieldGrid } from '@keeco/components/advanced';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { formatFullDateTime } from '@keeco/shared/domain';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { rebaseAdminHref, tenantRoute } from '@keeco/shared/menu/consoleRoutes';
import { ManagementRouteButton } from '@keeco/plugins/console-ui/client/pages/ManagementRouteButton';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import DeviceConsolePage from './DeviceConsolePage';

export interface RegistryRow {
  id: string;
  name: string | null;
  displayId: string;
  tenantName: string;
  tenantId: string;
  tenantKind: string;
  createdAt: string;
}

interface Discovery {
  rows: RegistryRow[];
  manageableTenantId: string | null;
}
interface Notice {
  type: 'success' | 'warning';
  text: string;
}
interface RegistryProps<Fields extends object> {
  kind: 'endpoints' | 'devices';
  list: () => Promise<Discovery>;
  register: (values: Fields, tenantId: string) => Promise<string>;
  revoke: (row: RegistryRow) => Promise<Notice>;
  children: ReactNode;
}

const DETAIL = 'registration';
/** Devices only: the pairing page links here with a node to register. */
export const REGISTER_NODE = 'registerNode';
const tenantKindLabel = (kind: string) =>
  kind === 'team' ? '团队' : kind === 'organization' ? '组织' : kind;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const shortId = (id: string) => (id.length > 16 ? id.slice(0, 8) + '…' + id.slice(-4) : id);
export const trimRegistryField = (value: unknown) =>
  typeof value === 'string' ? value.trim() : value;

export function EnterpriseRegistryPage<Fields extends object>(props: RegistryProps<Fields>) {
  const tenantId = useContext(ManagementScopeContext)?.tenantId;
  const user = useContext(AuthContext)?.user;
  return (
    <RegistryContent
      key={JSON.stringify([tenantId, user?.accountId, user?.id])}
      {...props}
      tenantId={tenantId}
    />
  );
}

function RegistryContent<Fields extends object>({
  kind,
  list,
  register,
  revoke,
  children,
  tenantId
}: RegistryProps<Fields> & { tenantId: string | undefined }) {
  const { pathname } = useLocation();
  const devices = kind === 'devices';
  const [search, setSearch] = useSearchParams();
  const detailId = search.get(DETAIL) ?? '';
  const registerNode = devices ? (search.get(REGISTER_NODE)?.trim() ?? '') : '';
  const title = devices ? '企业共享设备' : '企业浏览器端点';
  const noun = devices ? '设备' : '端点';
  const registration = '注册' + noun;
  const [data, setData] = useState<Discovery | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [writeError, setWriteError] = useState('');
  const pageDraft = useManagementFormDraft(open, submitting);
  const formId = useId();
  const sequence = useRef(0);
  const saving = useRef(false);

  const refresh = useCallback(async () => {
    const stamp = ++sequence.current;
    setLoading(true);
    try {
      const result = await list();
      if (stamp === sequence.current) {
        setData(result);
        setLoadError('');
      }
    } catch (error) {
      if (stamp === sequence.current) {
        setLoadError(messageOf(error));
        if (error instanceof ApiError && [401, 403].includes(error.status)) {
          setData(null);
          setNotice(null);
          setOpen(false);
        }
      }
    } finally {
      if (stamp === sequence.current) setLoading(false);
    }
  }, [list]);

  useEffect(() => {
    void refresh();
    return () => {
      sequence.current++;
    };
  }, [refresh]);
  const canManage = Boolean(
    tenantId && data?.manageableTenantId === tenantId && !loadError && !loading
  );
  const setParams = useCallback(
    (changes: Record<string, string | null>, replace = false) => {
      setSearch(
        (current) => {
          const next = new URLSearchParams(current);
          for (const [key, value] of Object.entries(changes)) {
            if (value) next.set(key, value);
            else next.delete(key);
          }
          return next;
        },
        { replace }
      );
    },
    [setSearch]
  );
  const [prefillNode, setPrefillNode] = useState('');
  useEffect(() => {
    if (!registerNode || loading || !data) return;
    setParams({ [REGISTER_NODE]: null }, true);
    if (canManage) {
      setPrefillNode(registerNode);
      setNotice(null);
      setWriteError('');
      setOpen(true);
    } else {
      setNotice({ type: 'warning', text: '当前账号不能为本企业注册共享设备。' });
    }
  }, [registerNode, loading, data, canManage, setParams]);

  async function submit(values: Fields) {
    if (!canManage || !tenantId || saving.current) return;
    saving.current = true;
    setSubmitting(true);
    setWriteError('');
    try {
      const text = await register(values, tenantId);
      setNotice({ type: 'success', text });
      setOpen(false);
      setPrefillNode('');
      await refresh();
    } catch (error) {
      setWriteError(
        !devices && error instanceof ApiError && apiProblemCode(error) === 'duplicate_ref'
          ? '端点名称重复。请更换引用名称，或检查已注册的同名端点。'
          : messageOf(error)
      );
    } finally {
      saving.current = false;
      setSubmitting(false);
    }
  }

  const headings = devices
    ? ['设备标注', '节点 ID', '所属企业', '注册时间', '状态', '操作']
    : ['引用名称', '所属企业', '端点 ID', '注册时间', '状态', '操作'];
  const rows = data?.rows ?? [];
  const duplicateNode = devices && new Set(rows.map((row) => row.displayId)).size < rows.length;
  const openRegister = () => {
    setNotice(null);
    setWriteError('');
    setOpen(true);
  };
  const Icon = devices ? Share2 : Globe;
  const detail = rows.find((row) => row.id === detailId);
  const openDetail = (id: string) => setParams({ [DETAIL]: id });
  const closeDetail = () => setParams({ [DETAIL]: null });
  const manageable = (row: RegistryRow) => canManage && row.tenantId === tenantId;
  const revokeButton = (row: RegistryRow, inDrawer: boolean) => (
    <ConfirmActionButton
      type={inDrawer ? 'default' : 'text'}
      size={inDrawer ? undefined : 'small'}
      describeError={messageOf}
      confirmTitle={
        <RecordOverlayTitle icon={TriangleAlert} tone="danger">
          {'撤销' + noun + ' ' + (row.name || shortId(row.displayId)) + '？'}
        </RecordOverlayTitle>
      }
      confirmLabel="确认撤销"
      confirmContent={
        <>
          <p>
            {devices
              ? '撤销后，成员不能再通过这项企业授权使用节点。节点配对、个人资源和其他企业授权保留。'
              : '撤销后，成员不能再通过这项企业授权打开端点，已打开的资源将清理。节点配对及个人资源保留。'}
          </p>
          <FieldGrid
            columns={1}
            items={[
              {
                label: devices ? '共享设备' : '引用名称',
                value: row.name || shortId(row.displayId)
              },
              devices
                ? { label: '节点 ID', value: shortId(row.displayId) }
                : { label: '所属企业', value: row.tenantName || row.tenantId }
            ]}
          />
        </>
      }
      onConfirm={async () => {
        const result = await revoke(row);
        setNotice(result);
        if (inDrawer) closeDetail();
        await refresh();
      }}
    >
      {inDrawer ? '撤销' + noun : '撤销'}
    </ConfirmActionButton>
  );

  return (
    <DeviceConsolePage
      title={title}
      description={
        devices
          ? '注册已配对的节点，供企业有效成员共同使用。'
          : '注册企业浏览器端点，供企业有效成员打开网页。'
      }
      active={kind}
      loading={loading}
      onRefresh={() => void refresh()}
      primaryAction={
        canManage &&
        rows.length > 0 && (
          <Button type="primary" icon={<Plus size={16} aria-hidden />} onClick={openRegister}>
            {registration}
          </Button>
        )
      }
    >
      {notice && (
        <StatusNotice as="div" tone={notice.type} role="status" className="device-console-notice">
          {notice.text}
        </StatusNotice>
      )}
      <PagePanel
        title={devices ? '已注册设备' : '已注册端点'}
        description={
          devices ? '节点是否在线以运行状态为准。' : '包含你已加入企业中仍然生效的端点。'
        }
        flush
        aria-busy={loading}
      >
        {loadError && data && (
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
            {'无法加载' + title + '，当前显示上次读取的记录。' + loadError}
          </StatusNotice>
        )}
        {data && rows.length > 0 ? (
          <table className="device-console-table" aria-label={title}>
            <thead>
              <tr>
                {headings.map((label) => (
                  <th scope="col" key={label}>
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const id = (
                  <CopyableText value={row.displayId}>{shortId(row.displayId)}</CopyableText>
                );
                const company = (
                  <span
                    title={
                      row.tenantKind === 'team'
                        ? '团队'
                        : row.tenantKind === 'organization'
                          ? '组织'
                          : row.tenantKind
                    }
                  >
                    {row.tenantName || row.tenantId}
                  </span>
                );
                const time = formatFullDateTime(row.createdAt);
                const action = manageable(row) ? (
                  <span onClick={(event) => event.stopPropagation()}>
                    {revokeButton(row, false)}
                  </span>
                ) : (
                  <span className="device-console-secondary">
                    {loading || loadError ? '待验证' : '无管理权限'}
                  </span>
                );
                const cells = [
                  <ListItemButton
                    variant="cell"
                    className="device-console-name"
                    aria-label={(devices ? '查看设备 ' : '查看端点 ') + (row.name || row.displayId)}
                    onClick={(event) => {
                      event.stopPropagation();
                      openDetail(row.id);
                    }}
                  >
                    <span className="device-registry-label">
                      <Icon size={17} aria-hidden />
                      {row.name || (devices ? '未标注设备' : '—')}
                    </span>
                  </ListItemButton>,
                  devices ? id : company,
                  devices ? company : id,
                  <time dateTime={row.createdAt} title={time}>
                    {time.replace(/^\d{4}[-/]/, '')}
                  </time>,
                  loading || loadError ? (
                    <Tag className="device-console-tag" bordered={false}>
                      待验证
                    </Tag>
                  ) : (
                    <Tag
                      className="device-console-tag"
                      data-success
                      color="success"
                      bordered={false}
                    >
                      生效中
                    </Tag>
                  ),
                  <span
                    className="device-registry-actions"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <Button type="link" size="small" onClick={() => openDetail(row.id)}>
                      查看详情
                    </Button>
                    {action}
                  </span>
                ];
                return (
                  <tr
                    key={row.id}
                    data-row-link
                    data-selected={row.id === detailId || undefined}
                    onClick={() => openDetail(row.id)}
                  >
                    {cells.map((cell, i) => (
                      <td key={headings[i]}>
                        <span className="device-console-cell-label" aria-hidden>
                          {headings[i]}
                        </span>
                        {cell}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : data ? (
          <ContentState
            icon={<Icon size={32} aria-hidden />}
            title={'你的企业尚无生效的' + (devices ? '共享设备' : '浏览器端点')}
            description={
              canManage
                ? devices
                  ? '节点所有者完成配对后，即可在这里注册为企业共享设备。'
                  : '注册端点后，企业有效成员即可使用。'
                : '企业管理员注册后会显示在这里。'
            }
            actions={
              canManage && (
                <Button type="primary" onClick={openRegister}>
                  {registration}
                </Button>
              )
            }
          />
        ) : loading ? (
          <div role="status" aria-label="正在加载" className="device-console-loading">
            <Skeleton active title={false} paragraph={{ rows: 3 }} />
          </div>
        ) : (
          <ContentState
            tone="error"
            title={'无法加载' + title}
            description={loadError || undefined}
            actions={<Button onClick={() => void refresh()}>重试</Button>}
          />
        )}
        {rows.length > 0 && (
          <p className="device-console-footnote">
            当前显示 {rows.length} 条记录
            {devices &&
              duplicateNode &&
              (rows.length === 2 ? ' · 同一节点有两项企业授权。' : ' · 同一节点有多项企业授权。')}
          </p>
        )}
      </PagePanel>
      <Modal
        open={open}
        overlaySize="standard"
        title={
          <RecordOverlayTitle icon={Icon}>
            {devices ? '注册共享设备' : '注册浏览器端点'}
          </RecordOverlayTitle>
        }
        okText="注册"
        cancelText="取消"
        confirmLoading={submitting}
        destroyOnHidden
        okButtonProps={{ htmlType: 'submit', form: formId, disabled: !canManage }}
        cancelButtonProps={{ disabled: submitting }}
        closable={!submitting}
        keyboard={!submitting}
        mask={{ closable: !submitting }}
        onCancel={() => {
          if (saving.current) return;
          setOpen(false);
          setPrefillNode('');
        }}
      >
        <Form<Fields>
          onValuesChange={pageDraft.changed}
          id={formId}
          initialValues={prefillNode ? ({ nodeId: prefillNode } as unknown as Fields) : undefined}
          className="device-console-register"
          layout="horizontal"
          labelAlign="left"
          colon={false}
          labelCol={{ xs: { span: 24 }, sm: { span: 7 } }}
          wrapperCol={{ xs: { span: 24 }, sm: { span: 17 } }}
          clearOnDestroy
          disabled={submitting}
          requiredMark={false}
          onFinish={submit}
        >
          {children}
          {devices && tenantId && !prefillNode && (
            <div className="device-console-unpaired">
              尚未配对
              <ManagementRouteButton
                type="link"
                disabled={submitting}
                to={rebaseAdminHref(tenantRoute(tenantId, 'node-pairing'), pathname)}
              >
                前往节点配对
              </ManagementRouteButton>
            </div>
          )}
          {!writeError && (
            <StatusNotice tone="info">
              {devices
                ? '先由节点所有者完成配对。注册后，本企业有效成员可使用该节点。'
                : '引用名称在你加入的企业中须唯一。注册后，企业有效成员可使用此端点。'}
            </StatusNotice>
          )}
          {writeError && (
            <StatusNotice as="div" tone="error" role="alert">
              {writeError}
            </StatusNotice>
          )}
        </Form>
      </Modal>
      <Drawer
        overlaySize="standard"
        title={
          <RecordOverlayTitle icon={Icon}>{devices ? '设备详情' : '端点详情'}</RecordOverlayTitle>
        }
        open={Boolean(detailId && data)}
        destroyOnHidden
        rootClassName="device-console-detail"
        footer={
          detail && (
            <div className="device-console-footer">
              <Button onClick={closeDetail}>关闭</Button>
              {manageable(detail) && revokeButton(detail, true)}
            </div>
          )
        }
        onClose={closeDetail}
      >
        {detail ? (
          <>
            <DetailSummary
              icon={<Icon size={20} />}
              title={detail.name || (devices ? '未标注设备' : detail.displayId)}
              meta={
                <Tag className="device-console-tag" data-success color="success" bordered={false}>
                  生效中
                </Tag>
              }
              subtitle={
                (detail.tenantName || detail.tenantId) +
                ' · 注册于 ' +
                formatFullDateTime(detail.createdAt)
              }
            />
            <DetailSection title="注册信息">
              <FieldGrid
                columns={1}
                items={[
                  { label: devices ? '设备标注' : '引用名称', value: detail.name },
                  {
                    label: '所属企业',
                    value:
                      (detail.tenantName || detail.tenantId) +
                      ' · ' +
                      tenantKindLabel(detail.tenantKind)
                  },
                  { label: '注册时间', value: formatFullDateTime(detail.createdAt) },
                  {
                    label: '管理权限',
                    value: manageable(detail) ? '可撤销' : '只读：由所属企业管理员管理'
                  },
                  {
                    label: devices ? '节点 ID' : '端点 ID',
                    value: detail.displayId,
                    copy: true,
                    wide: true
                  },
                  devices && {
                    label: '注册记录 ID',
                    value: detail.id,
                    copy: true,
                    wide: true
                  }
                ]}
              />
            </DetailSection>
            <DetailSection title="使用范围">
              <p className="device-console-detail-text">
                {devices
                  ? '本企业有效成员可使用该节点；节点是否在线以运行状态为准。撤销只结束这项企业授权，节点配对和个人资源保留。'
                  : '本企业有效成员可通过引用名称打开此端点。撤销后后续访问立即被拒绝，已打开的资源将清理。'}
              </p>
            </DetailSection>
          </>
        ) : (
          <ContentState
            title={'没有这条' + noun + '记录'}
            description={'它可能已被撤销，或不在你加入的企业中。'}
            actions={<Button onClick={closeDetail}>返回列表</Button>}
          />
        )}
      </Drawer>
    </DeviceConsolePage>
  );
}
