---
name: create-plugin
description: 组装插件成员、引用、入口与权限。
---

# 插件创建

1. 明确每个公开操作的用途、输入类型和边界、输出形状、错误条件以及真实副作用。纯计算不申请网络、文件或凭据权限。
2. 原生代码操作沿用宿主的 plugin 示例：package.json 的 type 为 module，main 指向包内真实 JavaScript 入口；导出的插件写 kernel: true 和 inject: ['tools']，apply(ctx) 内用 ctx.tools.bind(操作名, async (args) => 结果) 绑定清单契约，参数、输出和副作用直接来自清单，不再重复手写两份 schema。kernel: true 时 ctx 只有 tools 和 effect；沿用 ctx.tools.register 或其他 Cordis 服务的插件省略它。
3. keeco.yaml 的 spec.patches.insert[].name 与 package.json.name 一致，操作 entry 对应 insert[].id，操作名称与注册的 name 一致。不得使用 ctx.registerTool、run、handler 等猜测的 API。若沿用已有 ctx.tools.register，parameters、output.schema、sideEffect、permissions 必须与清单生成的契约完全一致，包括 description、minimum、maximum、required 数组顺序等细节。
4. 清单 input/output 是 KeeCo schema：必填字段使用 requiredFields。JavaScript 注册的 parameters/output.schema 是 JSON Schema：使用 required。不要混用。优先使用 bind，避免两套 schema 漂移。清单 effect 与代码 sideEffect 对应，纯计算都是 none。
   对象数组使用 type: array 和 items（可嵌套 properties）。仅 input 可用 minimum、maximum、minLength、maxLength、pattern。output 仅用类型、结构、必填字段与描述，数值范围和格式由 handler 保证。枚举、数组长度和重复 ID 在 handler 中校验，清单不使用 enum、minItems、maxItems。
5. 校验入口实际接收的输入。宿主在 number 类型字段进入 handler 前可能把数字字符串规范化为数字，契约和 README 不应承诺区分已规范化的值。数值任务要拒绝无效数值，说明舍入时机和可表示范围，不用固定有效位数截断原始精度。用正常、边界、非法输入样例说明行为。
6. dependencies、permissions、operations 是对象映射，不是数组。没有依赖、权限或成员就省略对应字段，不添加猜测的 npm 包或运行时导入。
7. 完整实现业务逻辑，异常给出可操作的信息。README 说明安装后如何调用、样例、限制；不能宣称未执行的测试已经通过。
