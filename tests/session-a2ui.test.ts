import { describe, expect, it } from 'vitest';
import { sessionA2uiToolGuidance, validateA2uiJsonl } from '../packages/genui/src/a2ui.js';
import { basicCatalog, MessageProcessor, Catalog } from '@a2ui/web_core/v0_9';
import { sessionChartApi } from '@keeco/contracts/session-a2ui';
import { sessionA2uiCatalogId } from '@keeco/contracts/session-a2ui';

const stream = (data: unknown, catalogId = sessionA2uiCatalogId) =>
  [
    { version: 'v0.9', createSurface: { surfaceId: 'chart', catalogId } },
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'chart',
        components: [{ id: 'root', component: 'Chart', type: 'bar', chartData: { path: '/rows' } }]
      }
    },
    { version: 'v0.9', updateDataModel: { surfaceId: 'chart', path: '/rows', value: data } }
  ]
    .map((message) => JSON.stringify(message))
    .join('\n');

describe('A2UI chart catalog admission', () => {
  it('documents the installed catalog and accepts a slider bound to the same actual chart row', () => {
    expect(sessionA2uiToolGuidance).toContain(JSON.stringify([...basicCatalog.components.keys()]));
    const messages = [
      { version: 'v0.9', createSurface: { surfaceId: 'trial', catalogId: sessionA2uiCatalogId } },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'trial',
          components: [
            { id: 'root', component: 'Column', children: ['chart', 'slider'] },
            { id: 'chart', component: 'Chart', type: 'bar', chartData: { path: '/rows' } },
            {
              id: 'slider',
              component: 'Slider',
              label: '本地试算',
              min: 0,
              max: 10,
              value: { path: '/rows/0/value' }
            }
          ]
        }
      },
      {
        version: 'v0.9',
        updateDataModel: {
          surfaceId: 'trial',
          path: '/rows',
          value: [
            { label: '产品团队', value: 3 },
            { label: '文档团队', value: 7 }
          ]
        }
      }
    ] satisfies Parameters<MessageProcessor['processMessages']>[0];
    const jsonl = messages.map((value) => JSON.stringify(value)).join('\n');
    expect(validateA2uiJsonl(jsonl)).toEqual({ eventNames: [] });
    const catalog = new Catalog(
      sessionA2uiCatalogId,
      'v0.9',
      [...basicCatalog.components.values(), sessionChartApi],
      [...basicCatalog.functions.values()],
      basicCatalog.themeSchema
    );
    const processor = new MessageProcessor([catalog]);
    try {
      processor.processMessages(messages);
      const model = processor.getSurfaces().get('trial')!.dataModel;
      model.set('/rows/0/value', 5);
      expect(model.get('/rows')).toEqual([
        { label: '产品团队', value: 5 },
        { label: '文档团队', value: 7 }
      ]);
    } finally {
      processor.dispose();
    }
  });
  it('accepts actual bound data and does not mutate the protocol', () => {
    const jsonl = stream([
      { label: '甲', value: 2 },
      { label: '乙', value: 5 }
    ]);
    expect(() => validateA2uiJsonl(jsonl)).not.toThrow();
    expect(() => validateA2uiJsonl(stream([]))).not.toThrow();
  });
  it('rejects malformed or excessive bound data and does not pretend Chart is in the basic catalog', () => {
    expect(() => validateA2uiJsonl(stream([{ label: '甲', value: '2' }]))).toThrow();
    expect(() =>
      validateA2uiJsonl(stream(Array.from({ length: 1001 }, () => ({ label: '甲', value: 1 }))))
    ).toThrow();
    expect(() =>
      validateA2uiJsonl(
        stream(
          [{ label: '甲', value: 2 }],
          'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json'
        )
      )
    ).toThrow();
  });
});

describe('A2UI final surface and server actions', () => {
  const messages = (action: unknown): unknown[] => [
    { version: 'v0.9', createSurface: { surfaceId: 'form', catalogId: sessionA2uiCatalogId } },
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'form',
        components: [
          { id: 'root', component: 'Button', child: 'caption', action },
          { id: 'caption', component: 'Text', text: '继续' }
        ]
      }
    }
  ];
  const encode = (values: unknown[]) => values.map((value) => JSON.stringify(value)).join('\n');

  it('refuses a stream whose last visible surface was deleted', () => {
    const values = messages({ event: { name: 'session.input' } });
    values.push({ version: 'v0.9', deleteSurface: { surfaceId: 'form' } });
    expect(() => validateA2uiJsonl(encode(values))).toThrow();
  });

  it('collects only final button server events, including template buttons', () => {
    const initial = messages({ event: { name: 'obsolete' } });
    const final = messages({ event: { name: 'session.input', context: { text: '原文' } } });
    expect(validateA2uiJsonl(encode([...initial, final[1]]))).toEqual({
      eventNames: ['session.input']
    });
    const template = [
      ...final,
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'form',
          components: [
            {
              id: 'root',
              component: 'Column',
              children: { componentId: 'choice', path: '/choices' }
            },
            {
              id: 'choice',
              component: 'Button',
              child: 'caption',
              action: { event: { name: 'session.input' } }
            }
          ]
        }
      },
      { version: 'v0.9', updateDataModel: { surfaceId: 'form', path: '/choices', value: [] } }
    ];
    expect(validateA2uiJsonl(encode(template))).toEqual({ eventNames: ['session.input'] });
  });

  it('allows standard local functions without inventing a server event', () => {
    expect(
      validateA2uiJsonl(
        encode(
          messages({
            functionCall: { call: 'openUrl', args: { url: 'https://a2ui.org/' } }
          })
        )
      )
    ).toEqual({ eventNames: [] });
  });
});
