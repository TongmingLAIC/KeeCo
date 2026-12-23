import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 150,
  value: {
    module: 'git',
    entrypoint: '@keeco/plugins/git',
    owner: 'packages/plugins/src/modules/git',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/git', name: 'Git' },
        capabilities: [
          'git.status',
          'git.diff',
          'git.log',
          'git.commit',
          'git.review',
          'git.index_update',
          'git.commit_staged',
          'git.branch_change',
          'git.conflict_resolve',
          'git.operation'
        ]
      }
    ],
    zh: {
      'git.commit': ['提交代码', '将选定的代码变更保存为一次版本提交。'],
      'git.review': ['检查 Git 操作', '读取暂存区、提交范围、分支、冲突或进行中操作的最新状态。'],
      'git.index_update': ['调整暂存区', '按已核对的版本暂存或取消暂存指定文件。'],
      'git.commit_staged': [
        '提交已暂存内容',
        '按已核对的暂存范围和身份创建提交，不自动暂存或推送。'
      ],
      'git.branch_change': ['创建与切换分支', '按已核对的状态创建或切换本地分支，保留未提交修改。'],
      'git.conflict_resolve': ['确认冲突处理', '核对已保存文件并将指定冲突标记为解决。'],
      'git.operation': [
        '继续或取消 Git 操作',
        '按最新状态继续或明确取消合并、变基等进行中的操作。'
      ],
      'git.diff': ['查看代码变更', '比较文件修改前后的差异。'],
      'git.log': ['查看提交历史', '查阅当前仓库的版本提交记录。'],
      'git.status': ['查看代码状态', '了解当前仓库中已修改、已暂存和未跟踪的文件。']
    },
    en: {
      'git.commit': [
        'Commit project changes',
        'Save selected code changes in a version control commit.'
      ],
      'git.review': [
        'Inspect Git operations',
        'Read staging, branches, conflicts and operations in progress.'
      ],
      'git.index_update': [
        'Update the staging area',
        'Stage or unstage specified files using verified versions.'
      ],
      'git.commit_staged': [
        'Commit staged changes',
        'Commit the verified staging area without automatically staging or pushing.'
      ],
      'git.branch_change': [
        'Create or switch branches',
        'Create or switch a local branch while preserving uncommitted changes.'
      ],
      'git.conflict_resolve': [
        'Confirm conflict resolution',
        'Verify saved files and mark specified conflicts as resolved.'
      ],
      'git.operation': [
        'Continue or abort a Git operation',
        'Continue or explicitly abort a merge or rebase using current state.'
      ],
      'git.diff': ['Read code changes', 'Compare files before and after edits.'],
      'git.log': ['Read commit history', 'Read the current repository’s commit history.'],
      'git.status': ['Read Git status', 'Inspect modified, staged and untracked files.']
    }
  } satisfies ToolCatalogContribution
};
