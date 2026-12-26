import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Input, InputNumber, Select, Switch } from '@keeco/components/basic';
import { Validator, type OutputUnit, type Schema } from '@cfworker/json-schema';
import './PluginConfigEditor.css';

const SCHEMA_TYPE_LABELS: Record<string, string> = {
  string: '文本',
  integer: '整数',
  number: '数字',
  boolean: '布尔值',
  object: '对象',
  array: '列表',
  null: '空值'
};

function decodePointerSegment(segment: string): string {
  return decodeURIComponent(segment).replace(/~1/g, '/').replace(/~0/g, '~');
}

function schemaAt(schema: unknown, pointer: string): unknown {
  if (!pointer.startsWith('#')) return undefined;
  let current: unknown = schema;
  for (const raw of pointer.slice(1).split('/').filter(Boolean)) {
    const key = decodePointerSegment(raw);
    if (current === null || typeof current !== 'object') return undefined;
    if (Array.isArray(current)) {
      const index = Number(key);
      current = Number.isInteger(index) ? current[index] : undefined;
    } else {
      current = (current as Record<string, unknown>)[key];
    }
  }
  return current;
}

function fieldLabel(schema: unknown, instanceLocation: string): string {
  const segments = instanceLocation
    .replace(/^#\/?/, '')
    .split('/')
    .filter(Boolean)
    .map(decodePointerSegment);
  let node: unknown = schema;
  let label = '';
  for (const segment of segments) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      node = undefined;
      if (!/^\d+$/.test(segment)) label = segment;
      continue;
    }
    const record = node as Record<string, unknown>;
    const properties = record.properties;
    const child =
      properties && typeof properties === 'object' && !Array.isArray(properties)
        ? (properties as Record<string, unknown>)[segment]
        : undefined;
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      const title = (child as Record<string, unknown>).title;
      label = typeof title === 'string' && title.trim() ? title.trim() : segment;
      node = child;
    } else if (/^\d+$/.test(segment)) {
      node = record.items;
    } else {
      label = segment;
      node = undefined;
    }
  }
  return label || segments[segments.length - 1] || '';
}

function declaredProperty(schema: unknown, keywordLocation: string, name: string): boolean {
  const parent = schemaAt(schema, keywordLocation.replace(/\/[^/]+$/, ''));
  if (!parent || typeof parent !== 'object' || Array.isArray(parent)) return false;
  const record = parent as Record<string, unknown>;
  const properties = record.properties;
  if (properties && typeof properties === 'object' && name in properties) return true;
  const patterns = record.patternProperties;
  if (!patterns || typeof patterns !== 'object') return false;
  return Object.keys(patterns).some((pattern) => {
    try {
      return new RegExp(pattern, 'u').test(name);
    } catch {
      return false;
    }
  });
}

/** Validator output is English diagnostic text; only known keywords become UI copy. */
function describeSchemaError(schema: unknown, item: OutputUnit): string | undefined {
  const field = fieldLabel(schema, item.instanceLocation);
  const withField = (phrase: string) =>
    field ? interfaceCopy('{{v0}}：{{v1}}', { v0: field, v1: phrase }) : phrase;
  const limit = (): string => {
    const value = schemaAt(schema, item.keywordLocation);
    return value === undefined ? '' : String(value);
  };
  switch (item.keyword) {
    case 'properties':
    case 'patternProperties':
    case 'false':
    case 'allOf':
    case 'anyOf':
    case 'oneOf':
    case 'not':
    case 'if':
      return undefined;
    case 'additionalProperties':
    case 'unevaluatedProperties': {
      const name = /"([^"]+)"/.exec(item.error)?.[1];
      if (!name || declaredProperty(schema, item.keywordLocation, name)) return undefined;
      return interfaceCopy('未声明的配置项「{{v0}}」', { v0: name });
    }
    case 'required': {
      const name = /required property "([^"]+)"/.exec(item.error)?.[1];
      return name
        ? interfaceCopy('缺少必填项「{{v0}}」', { v0: name })
        : interfaceCopy('缺少必填项');
    }
    case 'type': {
      const expected = schemaAt(schema, item.keywordLocation);
      const types = Array.isArray(expected) ? expected : [expected];
      const labels = types
        .filter((type): type is string => typeof type === 'string')
        .map((type) => interfaceCopy(SCHEMA_TYPE_LABELS[type] ?? type));
      return labels.length
        ? withField(interfaceCopy('应为{{v0}}', { v0: labels.join(interfaceCopy('或')) }))
        : undefined;
    }
    case 'minimum':
      return withField(interfaceCopy('不能小于 {{v0}}', { v0: limit() }));
    case 'maximum':
      return withField(interfaceCopy('不能大于 {{v0}}', { v0: limit() }));
    case 'exclusiveMinimum':
      return withField(interfaceCopy('必须大于 {{v0}}', { v0: limit() }));
    case 'exclusiveMaximum':
      return withField(interfaceCopy('必须小于 {{v0}}', { v0: limit() }));
    case 'multipleOf':
      return withField(interfaceCopy('必须是 {{v0}} 的倍数', { v0: limit() }));
    case 'minLength':
      return withField(interfaceCopy('长度不能少于 {{v0}}', { v0: limit() }));
    case 'maxLength':
      return withField(interfaceCopy('长度不能超过 {{v0}}', { v0: limit() }));
    case 'minItems':
    case 'minProperties':
      return withField(interfaceCopy('数量不能少于 {{v0}}', { v0: limit() }));
    case 'maxItems':
    case 'maxProperties':
      return withField(interfaceCopy('数量不能超过 {{v0}}', { v0: limit() }));
    case 'pattern':
    case 'format':
      return withField(interfaceCopy('格式不符合要求'));
    case 'enum':
      return withField(interfaceCopy('取值必须是允许的选项之一'));
    case 'const':
      return withField(interfaceCopy('取值必须是 {{v0}}', { v0: limit() }));
    case 'uniqueItems':
      return withField(interfaceCopy('不能包含重复项'));
    case 'dependentRequired':
    case 'dependencies': {
      const match = /has "([^"]+)" but does not have "([^"]+)"/.exec(item.error);
      return match
        ? withField(interfaceCopy('「{{v0}}」还需要「{{v1}}」', { v0: match[1], v1: match[2] }))
        : undefined;
    }
    case 'propertyNames':
      return withField(interfaceCopy('属性名称不符合要求'));
    default:
      return undefined;
  }
}

type Field = {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  enum?: (string | number | boolean)[];
  writeOnly?: boolean;
};

/** Public plugin schema describes the form; the real Cordis Config still
 * validates the composition on the server. No package-name-specific fields. */
export function PluginConfigEditor({
  name,
  schema,
  initialValue,
  onChange,
  onValidityChange
}: {
  name: string;
  schema?: Readonly<Record<string, unknown>>;
  initialValue: unknown;
  onChange: (value: Record<string, unknown>) => void;
  onValidityChange: (valid: boolean) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const id = useId();
  const [value, setValue] = useState<unknown>(initialValue ?? {});
  const [source, setSource] = useState(() => JSON.stringify(initialValue ?? {}, null, 2));
  const [parseError, setParseError] = useState(false);
  const validation = useMemo(() => {
    if (!schema) return {};
    try {
      const declaration = structuredClone(schema) as Schema;
      const draft =
        typeof schema.$schema === 'string' && schema.$schema.includes('draft-07') ? '7' : '2020-12';
      return { validator: new Validator(declaration, draft, false) };
    } catch {
      return { unavailable: true };
    }
  }, [schema]);
  const fields = Object.entries((schema?.properties ?? {}) as Record<string, Field>);
  const simple =
    fields.length > 0 &&
    fields.every(
      ([, field]) =>
        field &&
        typeof field === 'object' &&
        ['string', 'number', 'integer', 'boolean'].includes(field.type ?? '') &&
        !('$ref' in field) &&
        !('oneOf' in field) &&
        !('anyOf' in field)
    );
  const object = value !== null && typeof value === 'object' && !Array.isArray(value);
  const result = useMemo(() => {
    try {
      return validation.validator?.validate(value);
    } catch {
      return undefined;
    }
  }, [validation, value]);
  const unavailable = validation.unavailable || (validation.validator && !result);
  const valid = !parseError && object && !unavailable && (result?.valid ?? true);
  const schemaErrors = useMemo(() => {
    if (unavailable || valid || !result) return [];
    const seen = new Set<string>();
    for (const item of result.errors) {
      const described = describeSchemaError(schema, item);
      if (described) seen.add(described);
    }
    return [...seen];
  }, [result, schema, unavailable, valid]);
  const error =
    parseError || !object
      ? interfaceCopy('请输入有效的 JSON 对象。')
      : !unavailable && !valid
        ? schemaErrors.length
          ? interfaceCopy('配置不符合插件声明：{{v0}}', { v0: schemaErrors.join('；') })
          : interfaceCopy('配置不符合插件声明，请检查字段取值。')
        : undefined;
  const notify = useRef(onValidityChange);
  notify.current = onValidityChange;
  useEffect(() => {
    notify.current(Boolean(valid));
  }, [valid]);
  const update = (next: Record<string, unknown>) => {
    setValue(next);
    setSource(JSON.stringify(next, null, 2));
    setParseError(false);
    onChange(next);
  };
  const textEditor = (
    <label>
      {interfaceCopy('配置（JSON）')}
      <Input.TextArea
        aria-label={interfaceCopy('{{v0}} 会话配置', { v0: name })}
        autoSize={{ minRows: 3, maxRows: 16 }}
        value={source}
        spellCheck={false}
        onChange={(event) => {
          setSource(event.target.value);
          try {
            const next: unknown = JSON.parse(event.target.value);
            setValue(next);
            setParseError(false);
            if (next && typeof next === 'object' && !Array.isArray(next))
              onChange(next as Record<string, unknown>);
          } catch {
            setParseError(true);
          }
        }}
      />
    </label>
  );
  return (
    <div className="keeco-plugin-config-editor">
      {typeof schema?.description === 'string' ? <p>{schema.description}</p> : null}
      {simple ? (
        fields.map(([key, field]) => {
          const current = object ? (value as Record<string, unknown>)[key] : undefined;
          const fieldId = `${id}-${key}`;
          const required = Array.isArray(schema?.required) && schema.required.includes(key);
          const set = (next: unknown) => {
            const record = object ? { ...(value as Record<string, unknown>) } : {};
            if (next === undefined || next === null) delete record[key];
            else record[key] = next;
            update(record);
          };
          const placeholder =
            field.default === undefined ? undefined : `默认值：${String(field.default)}`;
          return (
            <div key={key} className="keeco-plugin-config-editor__field" data-kind={field.type}>
              <label htmlFor={fieldId}>
                {field.title ?? key}
                {required ? interfaceCopy('（必填）') : ''}
              </label>
              {field.writeOnly ? (
                <p>{interfaceCopy('此字段应通过插件凭据配置管理，不能写入会话组合。')}</p>
              ) : field.enum ? (
                <Select
                  id={fieldId}
                  aria-required={required}
                  aria-describedby={field.description ? `${fieldId}-description` : undefined}
                  aria-label={field.title ?? key}
                  allowClear
                  placeholder={placeholder}
                  value={current === undefined ? undefined : JSON.stringify(current)}
                  options={field.enum.map((option) => ({
                    value: JSON.stringify(option),
                    label: String(option)
                  }))}
                  onChange={(option) => set(option === undefined ? undefined : JSON.parse(option))}
                />
              ) : field.type === 'boolean' ? (
                <Switch
                  id={fieldId}
                  aria-required={required}
                  aria-describedby={field.description ? `${fieldId}-description` : undefined}
                  aria-label={field.title ?? key}
                  checked={Boolean(current ?? field.default ?? false)}
                  onChange={set}
                />
              ) : field.type === 'number' || field.type === 'integer' ? (
                <InputNumber
                  id={fieldId}
                  aria-required={required}
                  aria-describedby={field.description ? `${fieldId}-description` : undefined}
                  aria-label={field.title ?? key}
                  value={typeof current === 'number' ? current : null}
                  placeholder={placeholder}
                  min={field.minimum}
                  max={field.maximum}
                  onChange={set}
                />
              ) : (
                <Input
                  id={fieldId}
                  aria-required={required}
                  aria-describedby={field.description ? `${fieldId}-description` : undefined}
                  aria-label={field.title ?? key}
                  value={typeof current === 'string' ? current : ''}
                  placeholder={placeholder}
                  onChange={(event) => set(event.target.value)}
                />
              )}
              {field.description ? <p id={`${fieldId}-description`}>{field.description}</p> : null}
              {field.default !== undefined ||
              field.minimum !== undefined ||
              field.maximum !== undefined ? (
                <small>
                  {[
                    field.default !== undefined
                      ? interfaceCopy('默认 {{v0}}', {
                          v0:
                            typeof field.default === 'boolean'
                              ? interfaceCopy(field.default ? '开启' : '关闭')
                              : String(field.default)
                        })
                      : '',
                    field.minimum !== undefined
                      ? interfaceCopy('最小 {{v0}}', { v0: field.minimum })
                      : '',
                    field.maximum !== undefined
                      ? interfaceCopy('最大 {{v0}}', { v0: field.maximum })
                      : ''
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              ) : null}
            </div>
          );
        })
      ) : (
        <p>{interfaceCopy('请按字段说明填写 JSON。')}</p>
      )}
      {unavailable ? (
        <StatusNotice as="p" tone="warning" role="alert">
          {interfaceCopy('插件配置声明暂时无法解析，请检查插件版本与说明。')}
        </StatusNotice>
      ) : null}
      {simple ? (
        <Disclosure>
          <Disclosure.Summary>{interfaceCopy('高级配置（JSON）')}</Disclosure.Summary>
          {textEditor}
        </Disclosure>
      ) : (
        textEditor
      )}
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </div>
  );
}
