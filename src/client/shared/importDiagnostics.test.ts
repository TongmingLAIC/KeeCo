import { describe, expect, it } from 'vitest';
import {
  importDiagnosticLabel,
  importInspectionCheckLabel,
  importResolutionMessage
} from './importDiagnostics';

describe('importDiagnostics', () => {
  it('names known diagnostic codes in Chinese instead of echoing the raw code', () => {
    expect(importDiagnosticLabel('source_node_llm_unsupported')).toBe('LLM 节点缺少模型绑定');
    expect(importDiagnosticLabel('source_schema_unknown_field')).toBe('存在无法识别的字段');
    expect(importDiagnosticLabel('git_native_manifest_missing')).toBe('缺少 AgentSpec 清单');
    expect(importDiagnosticLabel('source_node_llm_unsupported')).not.toContain(
      'source_node_llm_unsupported'
    );
  });

  it('translates server resolution messages instead of showing English', () => {
    expect(
      importResolutionMessage(
        'source_schema_unknown_field',
        'Source export contains a field outside the pinned schema.'
      )
    ).toBe('源导出文件包含固定结构之外的字段。');
    expect(
      importResolutionMessage('source_start_cardinality_unsupported', 'unrecognized message')
    ).toBe('开始节点数量不符');
  });

  it('falls back to Chinese copy for unknown codes and messages', () => {
    expect(importDiagnosticLabel('unknown_future_code')).toBe(
      '导入内容中有无法自动转换的部分，请按路径核对导出文件。'
    );
    expect(importResolutionMessage('unknown_future_code', 'Unmapped english text.')).toBe(
      '导入内容需要核对，请按路径检查导出文件。'
    );
    expect(importDiagnosticLabel('unknown_future_code')).not.toContain('unknown_future_code');
  });

  it('names build inspection checks and scopes in Chinese', () => {
    expect(importInspectionCheckLabel('sbom', 'native-declaration-only')).toBe(
      '依赖清单（仅原生声明检查）'
    );
    expect(importInspectionCheckLabel('conformance', 'native-graph-static-plan-only')).toBe(
      '规范检查（仅原生图静态计划检查）'
    );
    expect(importInspectionCheckLabel('unknown', 'unknown-scope')).toBe('构建检查');
  });
});
