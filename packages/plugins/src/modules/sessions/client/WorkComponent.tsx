import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ChoiceInput } from '@keeco/components/basic/SpecialFields';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { createContext, useContext, useRef, useState } from 'react';
import {
  componentSelection,
  workComponentDigest,
  type WorkComponent as Component,
  type WorkComponentBridge,
  type WorkComponentAction,
  type WorkComponentReceipt
} from './workComponentProtocol';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import './WorkComponent.css';

export const WorkComponentBridgeContext = createContext<WorkComponentBridge | undefined>(undefined);
const labels: Record<WorkComponentAction, string> = {
  analyze: '分析所选数据',
  capture_matter: '作为事项跟进',
  open_matter: '打开事项'
};

export function WorkComponentView({ component }: { component: Component }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const bridge = useContext(WorkComponentBridgeContext);
  return (
    <ScopedWorkComponentView
      key={`${bridge?.scopeKey ?? ''}:${JSON.stringify(component)}`}
      component={component}
      bridge={bridge}
    />
  );
}

function ScopedWorkComponentView({
  component,
  bridge
}: {
  component: Component;
  bridge?: WorkComponentBridge;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<WorkComponentReceipt>();
  const busy = useRef(false);
  const choose = (id: string) => {
    if (busy.current) return;
    setSelected((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]
    );
    setReceipt(undefined);
    setError('');
  };
  const actions = component.actions.filter((action) => bridge?.actions.includes(action));
  async function dispatch(action: WorkComponentAction) {
    if (!bridge || busy.current) return;
    busy.current = true;
    setPending(true);
    setError('');
    try {
      componentSelection(component, selected);
      setReceipt(
        await bridge.dispatch({
          requestId: createClientCorrelationToken(),
          component,
          componentDigest: await workComponentDigest(component),
          action,
          selectedIds: [...selected].sort()
        })
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作未完成，请重试。');
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  const maximum =
    component.kind === 'chart'
      ? Math.max(...component.points.map((point) => Math.abs(point.value)), 1)
      : 1;
  return (
    <section className="work-component" aria-label={component.title} aria-busy={pending}>
      <header>
        <h3>{component.title}</h3>
        <span>
          {component.kind === 'chart'
            ? interfaceCopy('图表')
            : component.kind === 'table'
              ? interfaceCopy('数据表')
              : interfaceCopy('事项')}
        </span>
      </header>
      <p className="work-component-source">
        {interfaceCopy('来源：')}
        {component.source.label}
      </p>
      {component.kind === 'chart' ? (
        <div
          className="work-component-chart"
          role="group"
          aria-label={interfaceCopy('选择图表数据')}
        >
          {component.points.map((point) => (
            <ControlButton
              type="text"
              presentation="selectable-row"
              htmlType="button"
              key={point.id}
              aria-pressed={selected.includes(point.id)}
              disabled={pending}
              onClick={() => choose(point.id)}
            >
              <span>{point.label}</span>
              <span className="work-component-bar-track">
                <i
                  style={{ width: `${(Math.abs(point.value) / maximum) * 100}%` }}
                  data-negative={point.value < 0}
                />
              </span>
              <strong>
                {Math.abs(point.value) >= 1e12
                  ? point.value.toExponential(2)
                  : point.value.toLocaleString(undefined, { maximumFractionDigits: 6 })}
                {component.unit ?? ''}
              </strong>
            </ControlButton>
          ))}
        </div>
      ) : component.kind === 'table' ? (
        <div
          className="work-component-table"
          role="region"
          aria-label={interfaceCopy('数据表')}
          tabIndex={0}
        >
          <table className="keeco-message-table">
            <thead>
              <tr>
                <th scope="col">{interfaceCopy('选择')}</th>
                {component.columns.map((column) => (
                  <th scope="col" key={column.id}>
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {component.rows.map((row) => (
                <tr key={row.id} data-selected={selected.includes(row.id)}>
                  <td>
                    <ChoiceInput
                      type="checkbox"
                      aria-label={interfaceCopy('选择 {{v0}}', {
                        v0: String(row.cells[0] ?? row.id)
                      })}
                      checked={selected.includes(row.id)}
                      disabled={pending}
                      onChange={() => choose(row.id)}
                    />
                  </td>
                  {row.cells.map((cell, index) => (
                    <td key={component.columns[index].id}>
                      {cell === null
                        ? '—'
                        : typeof cell === 'boolean'
                          ? cell
                            ? interfaceCopy('是')
                            : interfaceCopy('否')
                          : String(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="work-component-summary">{component.summary}</p>
      )}
      {actions.length > 0 ? (
        <footer>
          <span>
            {component.kind !== 'matter'
              ? interfaceCopy('已选 {{v0}} 项', { v0: selected.length })
              : interfaceCopy('操作前将核对事项版本')}
          </span>
          <div>
            {actions.map((action) => (
              <ControlButton
                htmlType="button"
                key={action}
                disabled={
                  pending ||
                  (action !== 'open_matter' && component.kind !== 'matter' && !selected.length)
                }
                onClick={() => void dispatch(action)}
              >
                {pending ? interfaceCopy('正在处理…') : labels[action]}
              </ControlButton>
            ))}
          </div>
        </footer>
      ) : null}
      {receipt ? (
        <StatusNotice as="p" tone="info" className="work-component-receipt" role="status">
          {receipt.message}
        </StatusNotice>
      ) : null}
      {error ? (
        <StatusNotice as="p" tone="error" className="work-component-error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </section>
  );
}
