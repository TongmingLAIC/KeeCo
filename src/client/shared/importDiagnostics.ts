import { interfaceCopy } from './interfaceCopy';

/**
 * 外部工作流导入（Coze/BISHENG）与 Git 智能体导入的诊断词表。
 * 服务端返回的 diagnosticCodes / resolutionItems.message / 构建检查摘要都是英文，
 * 这里统一翻成中文；未知项给通用中文提示，不把原始码或英文原文透到界面。
 */
const diagnosticCodeLabels: Record<string, string> = {
  artifact_supply_chain_pending: '等待供应链凭证',
  design_annotation_connected: '注释节点仍连接连线',
  design_annotation_ignored: '已忽略独立注释',
  git_artifact_build_plan_required: '产物依赖缺少构建计划',
  git_artifact_dependency_count_invalid: '构建计划的产物依赖数量不符',
  git_native_manifest_invalid: 'AgentSpec 清单未通过检查',
  git_native_manifest_missing: '缺少 AgentSpec 清单',
  source_branch_port_unsupported: '分支端口无法转换',
  source_branch_unsupported: '分支节点无法转换',
  source_canvas_version_required: '画布缺少版本声明',
  source_canvas_version_unsupported: '画布版本不支持',
  source_composite_block_unsupported: '组合块无法转换',
  source_edge_cardinality_unsupported: '连线数量不符',
  source_edge_form_unsupported: '连线类型无法转换',
  source_edge_handles_ignored: '已忽略连线句柄',
  source_edge_unsupported: '连线无法保留',
  source_end_cardinality_unsupported: '结束节点数量不符',
  source_entry_cardinality_unsupported: '入口节点数量不符',
  source_entry_output_unsupported: '入口输出无法转换',
  source_exit_cardinality_unsupported: '出口节点数量不符',
  source_exit_value_unsupported: '出口引用无法转换',
  source_expression_metadata_unsupported: '表达式元数据无法转换',
  source_expression_unsupported: '表达式无法转换',
  source_group_parameter_unsupported: '参数组无法转换',
  source_node_condition_unsupported: '条件节点无法转换',
  source_node_duplicate: '节点标识重复',
  source_node_identity_unsupported: '节点标识不符合要求',
  source_node_llm_unsupported: 'LLM 节点缺少模型绑定',
  source_node_presentation_metadata_ignored: '已忽略节点展示元数据',
  source_node_unsupported: '节点类型无法转换',
  source_node_version_required: '节点缺少版本声明',
  source_node_version_unsupported: '节点版本不支持',
  source_node_wrapper_metadata_ignored: '已忽略包装展示元数据',
  source_output_shape_unsupported: '输出结构无法转换',
  source_parameter_field_unsupported: '参数展示字段无法转换',
  source_schema_name_unsupported: '名称不符合单元契约',
  source_schema_required: '缺少必需的声明字段',
  source_schema_type_mismatch: '结构类型不匹配',
  source_schema_type_unsupported: '结构类型不支持',
  source_schema_unknown_field: '存在无法识别的字段',
  source_schema_unsupported: '嵌套结构无法转换',
  source_start_cardinality_unsupported: '开始节点数量不符',
  source_structure_limit_exceeded: '超出导入遍历上限',
  source_unit_contract_unsupported: '单元契约不符合要求',
  source_variable_ref_required: '变量引用缺少必需字段',
  source_variable_ref_unsupported: '变量引用无法转换',
  source_schema_invalid: '导出文件结构无效',
  construction_source_invalid: '导入来源无效',
  construction_adapter_unavailable: '导入适配器暂不可用',
  artifact_build_unavailable: '构建环境暂不可用',
  artifact_build_evidence_invalid: '构建凭证无效',
  construction_draft_version_conflict: '草稿版本已变化',
  construction_persistence_unavailable: '导入记录保存失败',
  construction_invalid: '导入请求无效',
  construction_candidate_ineligible: '候选版本不符合发布条件',
  source_snapshot_binding_conflict: '来源快照与当前导入不一致'
};

const resolutionMessageLabels: Record<string, string> = {
  'A Git build plan requires exactly one artifact dependency.':
    'Git 构建计划需要恰好一个产物依赖。',
  'An artifact dependency requires a Dockerfile or Buildpacks build plan.':
    '产物依赖需要提供 Dockerfile 或 Buildpacks 构建计划。',
  'BISHENG unit import requires exactly one declared native value schema.':
    'BISHENG 单元导入需要恰好声明一个原生值结构。',
  'Branch condition must declare conditions.': '分支条件需要声明条件列表。',
  'Branch condition must declare logic.': '分支条件需要声明逻辑关系。',
  'Branch must declare its condition.': '分支需要声明条件。',
  'Branch ports require an explicit native predicate mapping.':
    '分支端口需要显式映射原生判断条件。',
  'Canvas loop schema version is outside the explicit conversion set.':
    '画布循环结构版本不在支持转换的范围内。',
  'Canvas must declare the pinned loop schema version.': '画布需要声明固定的循环结构版本。',
  'Canvas versions shape is outside the explicit conversion set.':
    '画布版本结构不在支持转换的范围内。',
  'Comment nodes may be ignored only when they have no edge.': '注释节点只有在没有连线时才能忽略。',
  'Composite block must declare a bounded identity.': '组合块需要声明有界标识。',
  'Composite block must declare a type.': '组合块需要声明类型。',
  'Composite block must declare data.': '组合块需要声明 data。',
  'Composite block must declare nested blocks.': '组合块需要声明嵌套块。',
  'Composite block must declare the pinned schema version.': '组合块需要声明固定的结构版本。',
  'Composite block schema version is outside the explicit conversion set.':
    '组合块结构版本不在支持转换的范围内。',
  'Composite source blocks require explicit native reconstruction.':
    '组合源块需要显式重建为原生节点。',
  'Condition must declare a left operand.': '条件需要声明左操作数。',
  'Condition must declare an operator.': '条件需要声明运算符。',
  'Condition nodes require explicit native predicates and branches.':
    '条件节点需要显式映射原生判断与分支。',
  'Detached design annotation was not added to the native graph.': '独立的注释内容未加入原生图。',
  'Edge must declare bounded id, source, sourceHandle, target, and targetHandle.':
    '连线需要声明有界的 id、source、sourceHandle、target 和 targetHandle。',
  'Edge must declare bounded sourceNodeID and targetNodeID fields.':
    '连线需要声明有界的 sourceNodeID 和 targetNodeID 字段。',
  'End supports only the declared unit output scaffold.': '结束节点只支持已声明的单元输出结构。',
  'Entry must declare exactly one scalar output.': '入口节点需要声明恰好一个标量输出。',
  'Entry output must declare bounded name, required, and type fields.':
    '入口输出需要声明有界的 name、required 和 type 字段。',
  'Entry output name cannot form a native unit contract.': '入口输出名称无法构成原生单元契约。',
  'Entry output schema type is outside the scalar conversion set.':
    '入口输出结构类型不在标量转换范围内。',
  'Executable data must declare a bounded identity.': '可执行数据需要声明有界标识。',
  'Executable data must declare group_params.': '可执行数据需要声明 group_params。',
  'Executable data must declare its node type.': '可执行数据需要声明节点类型。',
  'Executable data must declare its schema version.': '可执行数据需要声明结构版本。',
  'Executable data.id must be bounded and match the graph node identity.':
    '可执行数据 id 需要有界并与图节点标识一致。',
  'Executable source node identity must be unique.': '可执行源节点标识必须唯一。',
  'Exit expression must be a direct block-output reference.': '出口表达式必须是直接引用块输出。',
  'Exit input schema must match the referenced Entry output.':
    '出口输入结构必须与引用的入口输出一致。',
  'Exit input schema type is outside the scalar conversion set.':
    '出口输入结构类型不在标量转换范围内。',
  'Exit must declare exactly one direct Entry output reference.':
    '出口需要声明恰好一个直接引用入口输出的引用。',
  'Exit parameter must declare a bounded name.': '出口参数需要声明有界名称。',
  'Exit parameter name cannot form a native unit contract.': '出口参数名称无法构成原生单元契约。',
  'Exit reference must resolve the converted Entry output.':
    '出口引用必须能对应到已转换的入口输出。',
  'Exit value must declare the complete direct reference structure.':
    '出口值需要声明完整的直接引用结构。',
  'Expression union must declare a type.': '表达式联合需要声明类型。',
  'Git AgentSpec manifest must pass the canonical compiler.':
    'Git 仓库中的 AgentSpec 清单必须通过规范编译器检查。',
  'Git source requires a platform-native AgentSpec manifest.':
    'Git 来源需要提供平台原生的 AgentSpec 清单。',
  'Graph node must declare executable data.': '图节点需要声明可执行数据。',
  'Graph node must declare its wrapper identity.': '图节点需要声明包装标识。',
  'Graph wrapper presentation metadata was not used for native execution.':
    '图包装的展示元数据未用于原生执行。',
  'Group parameter must declare a description.': '参数组需要声明描述。',
  'Group parameter must declare a key.': '参数组需要声明 key。',
  'Group parameter must declare a name.': '参数组需要声明名称。',
  'Group parameter must declare a type.': '参数组需要声明类型。',
  'Group parameter must declare a value union.': '参数组需要声明值联合。',
  'Group parameter must declare params.': '参数组需要声明 params。',
  'Input parameter must declare a name.': '输入参数需要声明名称。',
  'Input parameter must declare its input union.': '输入参数需要声明输入联合。',
  'Input schema type is outside the scalar conversion set.': '输入结构类型不在标量转换范围内。',
  'Input union must declare a schema type.': '输入联合需要声明结构类型。',
  'Input union must declare an expression value.': '输入联合需要声明表达式值。',
  'LLM nodes require an explicit platform model binding.': 'LLM 节点需要显式绑定平台模型。',
  'Nested input schema requires explicit native reconstruction.':
    '嵌套输入结构需要显式重建为原生结构。',
  'Nested output schema requires explicit native reconstruction.':
    '嵌套输出结构需要显式重建为原生结构。',
  'Nested source input schemas require explicit native reconstruction.':
    '嵌套源输入结构需要显式重建为原生结构。',
  'Nested source output schemas require explicit native reconstruction.':
    '嵌套源输出结构需要显式重建为原生结构。',
  'Node must declare a bounded identity.': '节点需要声明有界标识。',
  'Node must declare its blocks inventory.': '节点需要声明块清单。',
  'Node must declare its data.': '节点需要声明 data。',
  'Node must declare its type.': '节点需要声明类型。',
  'Node must declare the pinned schema version.': '节点需要声明固定的结构版本。',
  'Node schema version is outside the explicit conversion set.':
    '节点结构版本不在支持转换的范围内。',
  'Output must declare a name.': '输出需要声明名称。',
  'Output must declare a type.': '输出需要声明类型。',
  'Output must declare whether it is required.': '输出需要声明是否必填。',
  'Output schema type is outside the scalar conversion set.': '输出结构类型不在标量转换范围内。',
  'Pinned source presentation metadata was not copied into native execution.':
    '源文件中固定的展示元数据未复制到原生执行。',
  'Source branch requires an explicit native predicate mapping.':
    '源分支需要显式映射原生判断条件。',
  'Source edge cannot be retained without exact native endpoints and handles.':
    '源连线缺少精确的原生端点与句柄，无法保留。',
  'Source edge cannot be retained without exact native endpoints and ports.':
    '源连线缺少精确的原生端点与端口，无法保留。',
  'Source edge handles were validated as presentation metadata and not copied into native ports.':
    '源连线的句柄仅作为展示元数据校验，未复制到原生端口。',
  'Source edge type metadata requires an explicit native mapping.':
    '源连线类型元数据需要显式映射为原生类型。',
  'Source export contains a field outside the pinned schema.': '源导出文件包含固定结构之外的字段。',
  'Source export must declare edges.': '源导出文件需要声明连线。',
  'Source export must declare nodes.': '源导出文件需要声明节点。',
  'Source expression metadata requires explicit native reconstruction.':
    '源表达式元数据需要显式重建为原生结构。',
  'Source expression requires explicit native reconstruction.': '源表达式需要显式重建为原生结构。',
  'Source graph must contain exactly one Entry node.': '源图必须包含恰好一个入口节点。',
  'Source graph must contain exactly one Exit node.': '源图必须包含恰好一个出口节点。',
  'Source graph must contain exactly one direct Entry-to-Exit edge.':
    '源图必须包含恰好一条从入口到出口的直接连线。',
  'Source graph must contain exactly one direct start-to-end edge.':
    '源图必须包含恰好一条从开始到结束的直接连线。',
  'Source graph must contain exactly one end node.': '源图必须包含恰好一个结束节点。',
  'Source graph must contain exactly one start node.': '源图必须包含恰好一个开始节点。',
  'Source node identity must be unique.': '源节点标识必须唯一。',
  'Source node schema version is outside the explicit conversion set.':
    '源节点结构版本不在支持转换的范围内。',
  'Source node type is outside the explicit conversion set.': '源节点类型不在支持转换的范围内。',
  'Source output shape requires explicit native reconstruction.':
    '源输出结构需要显式重建为原生结构。',
  'Source parameter group requires explicit native reconstruction.':
    '源参数组需要显式重建为原生结构。',
  'Source parameter presentation fields require explicit native reconstruction.':
    '源参数展示字段需要显式重建为原生结构。',
  'Source structure exceeds the bounded import traversal.': '源结构超出可导入的遍历上限。',
  'Source variable reference is missing a required member.': '源变量引用缺少必需成员。',
  'Source variable reference requires explicit native reconstruction.':
    '源变量引用需要显式重建为原生结构。',
  'Start supports only the declared unit input scaffold.': '开始节点只支持已声明的单元输入结构。',
  'The isolated build and supply-chain evidence stage must complete.':
    '需要等待隔离构建与供应链凭证阶段完成。',
  'Variable reference must declare node_id.': '变量引用需要声明 node_id。',
  'Variable reference must declare variable.': '变量引用需要声明 variable。'
};

const inspectionCheckLabels: Record<string, string> = {
  sbom: '依赖清单',
  provenance: '来源证明',
  signature: '包签名',
  vulnerability: '漏洞扫描',
  license: '许可证扫描',
  conformance: '规范检查'
};

const inspectionScopeLabels: Record<string, string> = {
  'native-declaration-only': '仅原生声明检查',
  'native-graph-static-plan-only': '仅原生图静态计划检查'
};

const fallbackDiagnostic = '导入内容中有无法自动转换的部分，请按路径核对导出文件。';
const fallbackMessage = '导入内容需要核对，请按路径检查导出文件。';

export function importDiagnosticLabel(code: string): string {
  const label = diagnosticCodeLabels[code.trim()];
  return interfaceCopy(label ?? fallbackDiagnostic);
}

export function importResolutionMessage(code: string, message: string): string {
  const trimmed = message.trim();
  const label = resolutionMessageLabels[trimmed];
  if (label) return interfaceCopy(label);
  const byCode = diagnosticCodeLabels[code.trim()];
  return interfaceCopy(byCode ?? fallbackMessage);
}

export function importInspectionCheckLabel(key: string, summary?: string): string {
  const label = inspectionCheckLabels[key.trim()];
  const scope = summary ? inspectionScopeLabels[summary.trim()] : undefined;
  if (label && scope) return `${interfaceCopy(label)}（${interfaceCopy(scope)}）`;
  if (label) return interfaceCopy(label);
  if (scope) return interfaceCopy(scope);
  return interfaceCopy('构建检查');
}
