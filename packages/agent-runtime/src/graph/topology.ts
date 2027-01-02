import type { ControlEdge, NodeSpec } from '@keeco/contracts/graph-definition';
import {
  graphControlInputs,
  graphControlOutputs,
  graphJoinBranches,
  isGraphLoop
} from './ports.js';
import {
  GraphPlanBudget,
  planFail,
  type GraphDefinition,
  type GraphJoinRegion,
  type GraphLoopRegion
} from './plan-types.js';

export interface GraphTopology {
  nodes: Map<string, NodeSpec>;
  incoming: Map<string, ControlEdge[]>;
  outgoing: Map<string, ControlEdge[]>;
  order: string[];
  loops: GraphLoopRegion[];
  joins: GraphJoinRegion[];
  available: Map<string, Set<string>>;
  edgeAvailable: Map<ControlEdge, Set<string>>;
  owners: Map<string, string[]>;
}

const controlError = (id: string, message: string): never =>
  planFail('graph_plan_control', `/graph/nodes/${id}`, message);
const intersection = (sets: readonly ReadonlySet<string>[]): Set<string> =>
  new Set([...(sets[0] ?? [])].filter((id) => sets.every((set) => set.has(id))));

export function compileGraphTopology(
  spec: GraphDefinition,
  budget: GraphPlanBudget
): GraphTopology {
  const { graph } = spec;
  if (!graph.nodes.length || graph.nodes.length > 1024 || graph.controlEdges.length > 4096)
    planFail('graph_plan_budget', '/graph', '图必须包含 1–1024 个节点且最多 4096 条边');
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  if (nodes.size !== graph.nodes.length) controlError('', '节点 id 重复');
  const starts = graph.nodes.filter((node) => node.kind === 'Start');
  if (starts.length !== 1 || starts[0]!.id !== graph.entryNodeId)
    controlError(graph.entryNodeId, '入口必须是唯一的 Start 节点');
  if (!graph.nodes.some((node) => node.kind === 'End')) controlError('', '缺少 End 节点');
  const incoming = new Map(graph.nodes.map(({ id }) => [id, [] as ControlEdge[]]));
  const outgoing = new Map(graph.nodes.map(({ id }) => [id, [] as ControlEdge[]]));
  const continuation = (edge: ControlEdge) =>
    edge.to.port === 'continue' && isGraphLoop(nodes.get(edge.to.nodeId)!);
  for (const edge of graph.controlEdges) {
    budget.spend();
    const from = nodes.get(edge.from.nodeId),
      to = nodes.get(edge.to.nodeId);
    if (!from || !to) controlError('', '边引用了不存在的节点');
    if (
      !graphControlOutputs(from!).includes(edge.from.port) ||
      !graphControlInputs(to!).includes(edge.to.port)
    )
      controlError(from!.id, '边使用了未声明的控制端口');
    outgoing.get(from!.id)!.push(edge);
    incoming.get(to!.id)!.push(edge);
  }
  for (const node of nodes.values()) {
    const ports = graphControlOutputs(node);
    if (new Set(ports).size !== ports.length) controlError(node.id, '控制端口重复');
    for (const port of ports) {
      budget.spend(outgoing.get(node.id)!.length);
      if (outgoing.get(node.id)!.filter((edge) => edge.from.port === port).length !== 1)
        controlError(node.id, `控制输出 '${port}' 必须恰好有一条边`);
    }
    const inputs = graphControlInputs(node);
    if (new Set(inputs).size !== inputs.length) controlError(node.id, '控制输入重复');
    if (
      isGraphLoop(node) &&
      incoming.get(node.id)!.filter((edge) => edge.to.port === 'continue').length !== 1
    )
      controlError(node.id, '循环需要恰好一条继续边');
    if (node.kind === 'Join')
      for (const port of inputs)
        if (incoming.get(node.id)!.filter((edge) => edge.to.port === port).length !== 1)
          controlError(node.id, `汇合输入 '${port}' 必须恰好有一条边`);
  }
  const normalEdges = graph.controlEdges.filter((edge) => !continuation(edge));
  const degrees = new Map(
    graph.nodes.map(({ id }) => [
      id,
      incoming.get(id)!.filter((edge) => !continuation(edge)).length
    ])
  );
  const queue = graph.nodes.filter(({ id }) => degrees.get(id) === 0).map(({ id }) => id);
  const order: string[] = [];
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index]!;
    order.push(id);
    for (const edge of outgoing.get(id)!) {
      budget.spend();
      if (continuation(edge)) continue;
      degrees.set(edge.to.nodeId, degrees.get(edge.to.nodeId)! - 1);
      if (!degrees.get(edge.to.nodeId)) queue.push(edge.to.nodeId);
    }
  }
  if (order.length !== nodes.size) controlError('', '结构化继续之外的循环');
  const walk = (start: string, stop?: string): Set<string> => {
    const found = new Set<string>();
    const pending = [start];
    for (let index = 0; index < pending.length; index++) {
      budget.spend();
      const id = pending[index]!;
      if (id === stop || found.has(id)) continue;
      found.add(id);
      for (const edge of outgoing.get(id)!) if (!continuation(edge)) pending.push(edge.to.nodeId);
    }
    return found;
  };
  if (walk(graph.entryNodeId).size !== nodes.size) controlError('', '不可达节点');
  const loops: GraphLoopRegion[] = [];
  for (const node of nodes.values()) {
    if (!isGraphLoop(node)) continue;
    const bodyEdge = outgoing.get(node.id)!.find((edge) => edge.from.port === 'body')!;
    const doneEdge = outgoing.get(node.id)!.find((edge) => edge.from.port === 'done')!;
    const body = walk(bodyEdge.to.nodeId);
    const back = incoming.get(node.id)!.find((edge) => edge.to.port === 'continue')!;
    if (body.has(node.id) || body.has(doneEdge.to.nodeId) || !body.has(back.from.nodeId))
      controlError(node.id, '循环体必须返回其继续点且不能逃逸到 done');
    for (const id of body) {
      if (nodes.get(id)!.kind === 'End') controlError(id, 'End 不能终止活跃循环体');
      for (const edge of incoming.get(id)!) {
        budget.spend();
        if (!body.has(edge.from.nodeId) && edge !== bodyEdge)
          controlError(id, '循环体存在外部控制入口');
      }
      for (const edge of outgoing.get(id)!) {
        budget.spend();
        if (!body.has(edge.to.nodeId) && edge !== back)
          controlError(id, '循环体在其继续点之外退出');
      }
    }
    loops.push({
      nodeId: node.id,
      body: order.filter((id) => body.has(id)),
      continueFrom: back.from.nodeId
    });
  }
  const owners = new Map(
    order.map((id) => [
      id,
      loops
        .filter((loop) => loop.body.includes(id))
        .sort((a, b) => b.body.length - a.body.length)
        .map((loop) => loop.nodeId)
    ])
  );
  for (const node of nodes.values()) {
    if (node.kind !== 'Break' && node.kind !== 'Continue') continue;
    const owner = owners
      .get(node.id)!
      .filter((id) => nodes.get(id)!.kind !== 'ToolLoop')
      .at(-1);
    const edge = outgoing.get(node.id)![0]!;
    if (
      !owner ||
      (node.kind === 'Continue' && (edge.to.nodeId !== owner || edge.to.port !== 'continue'))
    )
      controlError(node.id, `${node.kind} 必须指向最内层集合循环的继续点`);
  }
  const joins: GraphJoinRegion[] = [];
  const usedSources = new Set<string>();
  for (const node of nodes.values()) {
    if (node.kind !== 'Join') continue;
    const config = node.config.join;
    const source = nodes.get(config.sourceNodeId);
    const branches = source && graphJoinBranches(source);
    if (
      !source ||
      !branches ||
      branches.length !== config.branches.length ||
      !branches.every((name) => config.branches.includes(name))
    )
      controlError(node.id, '汇合节点与其分支来源不匹配');
    if (usedSources.has(source!.id)) controlError(node.id, '分支来源存在多个汇合节点');
    usedSources.add(source!.id);
    if (source!.kind === 'Parallel' && source!.config.parallel.joinNodeId !== node.id)
      controlError(node.id, '并行与汇合节点必须互相引用');
    if (source!.kind !== 'Parallel' && config.mode !== 'any')
      controlError(node.id, '排他分支汇合不能等待全部分支');
    const occupied = new Set<string>();
    const regions = config.branches.map((name) => {
      const first = outgoing.get(source!.id)!.find((edge) => edge.from.port === name)!;
      const region = walk(first.to.nodeId, node.id);
      const tailEdge = incoming.get(node.id)!.find((edge) => edge.to.port === name)!;
      if (first.to.nodeId === node.id ? first !== tailEdge : !region.has(tailEdge.from.nodeId))
        controlError(node.id, `汇合分支 '${name}' 的尾部来自外部`);
      for (const id of region) {
        if (occupied.has(id) || nodes.get(id)!.kind === 'End')
          controlError(id, '分支重叠或在汇合前终止');
        occupied.add(id);
        for (const edge of incoming.get(id)!) {
          budget.spend();
          if (!region.has(edge.from.nodeId) && edge !== first)
            controlError(id, '分支存在外部控制入口');
        }
        for (const edge of outgoing.get(id)!) {
          budget.spend();
          if (!region.has(edge.to.nodeId) && edge !== tailEdge)
            controlError(id, '分支绕过了其匹配的汇合输入');
        }
      }
      return { name, nodes: order.filter((id) => region.has(id)), tail: tailEdge.from.nodeId };
    });
    joins.push({ nodeId: node.id, sourceNodeId: source!.id, mode: config.mode, branches: regions });
  }
  for (const node of nodes.values())
    if (node.kind === 'Parallel' && !usedSources.has(node.id))
      controlError(node.id, '并行节点需要匹配的结构化汇合');

  const available = new Map<string, Set<string>>();
  const edgeAvailable = new Map<ControlEdge, Set<string>>();
  for (const id of order) {
    const predecessors = incoming.get(id)!.filter((edge) => !continuation(edge));
    const sets = predecessors.map((edge) => edgeAvailable.get(edge)!);
    budget.spend(sets.reduce((sum, set) => sum + set.size, 0));
    const join = joins.find((region) => region.nodeId === id);
    const before =
      join?.mode === 'all' ? new Set(sets.flatMap((set) => [...set])) : intersection(sets);
    available.set(id, before);
    const node = nodes.get(id)!;
    for (const edge of outgoing.get(id)!) {
      budget.spend(before.size + 1);
      const after = new Set(before);
      if (edge.from.port !== 'error' && !(isGraphLoop(node) && edge.from.port === 'body'))
        after.add(id);
      edgeAvailable.set(edge, after);
    }
  }
  // Every continuation must originate within its owner's compiled region.
  if (graph.controlEdges.length - normalEdges.length !== loops.length)
    controlError('', '无归属的继续边');
  return { nodes, incoming, outgoing, order, loops, joins, available, edgeAvailable, owners };
}
