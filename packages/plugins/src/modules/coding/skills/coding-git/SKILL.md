---
name: coding-git
description: 核对分支、变更和暂存范围，在当前授权下执行版本管理。
metadata:
  version: 1.0.4
  cn.ac.tlaic.keeco.i18n: '{"defaultLocale":"zh-CN","translations":{"zh-CN":{"name":"Git
    版本管理","description":"核对分支、变更和暂存范围，在当前授权下执行版本管理。","tags.0":"开发"},"en":{"name":"Git
    version control","description":"Check branches, changes and staging scope
    before authorized version control operations.","tags.0":"Development"}}}'
---

# Git 版本管理

从当前项目读取 Git 状态、分支、变更和历史；按需发现 project.git.status/diff/log 及当前实际提供的写操作。目录名、UI 标签、模型摘要都不能替代真实仓库状态。区分已暂存、未暂存、未跟踪、重命名、删除、冲突和游离 HEAD；文件名按原样处理，不从显示箭头或空格切分路径。

暂存与提交使用共享的条件操作：先调用 project.git.review，view=index 查看可暂存／取消暂存路径，以其 revision 调用 project.git.index_update；再用 view=commit 读取实际暂存范围、身份和限制，以新 revision、已观察或用户提供的作者调用 project.git.commit_staged。后者只提交已暂存内容，不自动选择文件；暂存区若含无关改动，先向用户核对范围。不要猜作者、将旧 revision 用于另一操作，或退回自动暂存并提交的兼容工具绕过检查。

分支先用 view=branches 读取，再按同一 revision 调用 project.git.branch_change。冲突先用 view=conflict 和精确 path 读取三方及已保存内容，用版本化文件工具完成编辑后重新读取，再用 project.git.conflict_resolve 确认；保留冲突标记必须有明确意图。进行中的操作用 view=operation 复核，以 project.git.operation 继续或取消；取消会影响列出的文件，必须在用户授权范围内明确确认。paused／unknown、同步冲突、拒绝路径或截断均不能报告为完成，先读取现状，不自动重试写入。

执行前确定用户要求的范围。只审阅时不修改暂存区或仓库。暂存、取消暂存、提交和切换分支使用当前可用的受控操作及最新观察版本；能力缺失时明确说明，不能退回未经授权的 shell。技能本身不授权推送、强制更新、重置、清理、删除分支或改变提交历史。

提交前审阅实际暂存内容、当前分支、身份和项目要求。只提交约定范围，不能自动 add 全部工作区。保留与任务无关的暂存和未暂存内容，不将编辑器未保存草稿当作已保存代码。观察过期或锁冲突先刷新核对；操作失败不自动改用强制参数。签名、钩子或未完成合并等要求未支持时保留明确限制。

操作后读取真实状态和历史验证结果；网络中断或响应丢失先查任务回执/提交，不重复执行。使用账号连接克隆时，核对连接授权和选定目录。用户要将公开仓库放入已绑定本机项目的子目录时，可发现 shell.run，在批准的 HTTPS 主机范围内运行 git clone，并用 shell.wait 读取结果。核对目标目录和提交。凭据仅通过授权的连接使用。远端地址和分支从经验证的仓库信息取得，不能自行换仓库或默认推送。

交付说明操作了哪个仓库与分支、包含哪些实际变更、结果提交或任务标识，以及保留的其他修改。未验收的远端认证、子模块、LFS、签名或平台行为必须与本次已观察结果区分。

创建合并请求使用已授权的仓库连接及 create-pull 操作，先读取当前远端分支并确认来源、目标、标题、说明及是否为草稿。该操作目前用于同一仓库中已经推送的分支；本地提交不等于远端分支已更新。请求携带观察到的两端提交和稳定 commandKey，重复查询必须保留同一内容与 key。pending／unknown 表示尚未确认，不是失败证明，不得换 key 自动重发；通过 pull-submissions 与远端合并请求列表核对。明确拒绝后才修改内容重新提交。创建成功不代表合并或审查通过，提交期间分支变化须重新读取实际差异。技能不会自动授予连接写权限或授权对外发布。

远端更新先发现当前宿主实际提供的 fetch、compare、compare-file 操作，获取稳定仓库身份及确切提交后审阅共同祖先到远端的文件差异。获取并不合并或同步工作文件；无共同历史、审阅截断和超大文件的限制不能省略。只有任务明确要求合入且当前连接已授予写操作，才使用 integrate-review 返回的本地分支、文件范围和修订调用 integrate；同时保留 expectedComparisonRevision、localCommit、remoteCommit，不替换为分支名推测值。

合入前处理已有的工作文件、暂存修改和编辑器草稿，不自动 stash、reset 或丢弃内容。可快进时直接更新到已审阅提交；分叉时停止在合并结果，使用既有项目 Git 操作审阅、冲突编辑、暂存与继续／取消能力完成，不自动制造未审阅的合并提交。paused 表示仍有 Git 操作，unknown 或响应丢失时先读取当前分支、状态和进行中的操作，不能重复发送旧请求或绕过修订校验。合入不会推送到远端，也不改变上游配置。
