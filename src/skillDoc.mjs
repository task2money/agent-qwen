export function skillMarkdown() {
  return `# Qwen Agent Online Service Skill

容器内运行时：Express 服务（默认 8765）+ qwen-code CLI（headless）。SaaS inbound 契约与
\`docs/skills/saas-container/saas-machine-container.md\`（v1）一致；本文件是容器侧的 API 说明。

## 环境变量

- \`ACCESS_TOKEN\`：容器访问令牌；\`?access_token=\` / \`X-Access-Token\` / \`Authorization: Bearer\` 均可。
- \`TaskApiEndPoint\`（或 \`TASK_API_ENDPOINT\`）：必须为 \`…/api/tenant/{tid}/workspace/{wid}/task/{taskId}/comment/{cid}/cloud\`。
- \`COMMENT_ID\` / \`CONTAINER_NAME\`：评论级 CSC 作用域。
- \`QWEN_HOME\`：qwen-code 配置目录（默认 \`/app/qwen-home\`）。
- \`STATE_ROOT\` / \`LAYERS_ROOT\`：状态与可写层目录（默认 \`/app/onlineProject_state\`、\`/app/onlineProject/layers\`）。

## 公开端点（无需令牌）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | \`/skill.md\` | 本说明（Markdown）。 |
| GET | \`/healthz\` | 探活：\`{status, token_bootstrap, phase, clone_done}\`。 |

## 受保护 API（\`/api/*\`）

网关会把 scoped 前缀 \`/api/tenant/{t}/workspace/{w}/task/{task}\` 原样转发到容器；
服务自动去掉该前缀后再路由。

### 配置

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | \`/api/config\` | 返回 \`{path, yaml, source}\`。 |
| POST | \`/api/config\` | multipart 字段 \`file\` 或 JSON \`{yaml}\`；写入 \`service_config.yaml\`。 |

### 仓库

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | \`/api/repos/clone\` | JSON：\`url\`（必填）、\`branch\`、\`depth\`、\`parent_layer_id\`；在新层内异步 clone，返回 202。 |
| GET | \`/api/repos/clone-status/:layer_id\` | 克隆状态。 |
| GET | \`/api/repos/clone-log/:layer_id\` | 克隆日志文本。 |
| GET | \`/api/repos/bootstrap-clone-log\` | 引导批量克隆日志；\`{text, segments}\`。 |
| POST | \`/api/repos/reclone\` | 单仓重克隆：\`repo_url\`、\`clone_alias\`、\`parent_repo_url\`。 |

### 可写层

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | \`/api/layers\` | \`{layers, layers_root, bootstrap_layer_id}\`。 |
| GET | \`/api/layers/empty-root\` | 空层锚点 \`{layer_id}\`。 |
| POST | \`/api/layers\` | \`{parent_layer_id, name}\` 复制父层创建子层。 |
| DELETE | \`/api/layers/:layer_id\` | 删除层及其子层。 |
| GET | \`/api/layers/:layer_id/files?max_files=\` | 扁平文件列表 \`{files, truncated, max_files}\`。 |
| GET | \`/api/layers/:layer_id/files/*\` | 读取单文件 \`{path, size, binary, content}\`。 |
| GET | \`/api/layers/:layer_id/children?dir=&offset=&limit=\` | 目录子项分页。 |
| GET | \`/api/layers/:layer_id/diff/parent/files\` | 相对父层变动 \`{changes:[{path,status}], change_count, ...}\`。 |
| GET | \`/api/layers/:layer_id/diff/parent/file?path=\` | 单文件 unified diff。 |

### 层内 Git

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | \`/api/layers/:id/git/log?path=&limit=\` | \`{text, commits, is_repo_root, current_branch}\`。 |
| POST | \`/api/layers/:id/git/commit\` | \`{message}\`；多仓逐个 \`git add -A && git commit\`。 |
| POST | \`/api/layers/:id/git/push\` | 使用任务克隆凭证推送。 |
| POST | \`/api/layers/:id/git/merge\` | \`{target_branch, source_ref}\`；冲突 409。 |
| POST | \`/api/layers/:id/git/add\` / \`unstage\` | \`{path}\`。 |
| POST | \`/api/layers/:id/git/diff-log\` | \`{files|path, staged, context_lines}\`。 |
| GET | \`/api/layers/:id/git/repo-identities\` | 各仓 \`user.name\`/\`user.email\`/\`repo_match_key\`。 |
| POST | \`/api/layers/:id/git/repo-identities/sync\` | \`{repos:[{repo_match_key,user_name,user_email}]}\`。 |

### 任务（指令）

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | \`/api/jobs\` | \`{command, command_kind: qwen\\|shell, parent_job_id?, repo_layer_id?}\`；二者必须且只能给一个。 |
| GET | \`/api/jobs\` | \`{jobs}\`。 |
| GET | \`/api/jobs/:job_id\` | 单条任务。 |
| GET | \`/api/jobs/:job_id/parent\` | \`{parent}\`。 |
| GET | \`/api/jobs/:job_id/steps?after_step=&limit=\` | 步骤分页。 |
| POST | \`/api/jobs/:job_id/interrupt\` | SIGTERM 中断。 |
| DELETE | \`/api/jobs/:job_id\` | 删除任务及其创建的可写层。 |
| POST | \`/api/jobs/reset\` | 清空任务并删除全部可写层。 |
| POST | \`/api/jobs/:job_id/redo\` / \`continue\` | 501（未实现）。 |

### 生命周期与事件

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | \`/api/task-lifecycle/shutdown\` | 中断任务 → 层图上报 → 请求释放机器 → 退出（202）。 |
| POST | \`/api/task-lifecycle/closing-soon\` | 关闭窗口预告（202）。 |
| GET | \`/api/events/stream?access_token=\` | SSE：\`job_created\`/\`job_updated\`/\`job_step\`/\`layer_graph_changed\`。 |
| GET | \`/api/requirements/task-gate\` | \`{clone_done}\`。 |
| GET | \`/api/ui/agent-render-hints\` | 步骤渲染声明。 |

## 出站 SaaS（容器 → SaaS）

见 \`docs/skills/saas-container/saas-machine-container.md\`。本服务实现：
\`exchange-refresh\`、\`refresh-access\`、\`task-detail\`、\`repo-clone-credentials\`、
\`register-reachability\`、\`heartbeat\`、\`git-clone-progress\`、\`boot-progress\`、
\`runtime-event\`、\`feature-params-env\`、\`layer-graph-push\`、\`request-machine-release\`。
`;
}
