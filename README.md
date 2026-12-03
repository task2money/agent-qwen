# qwen-agent

**Qwen Code 的 SaaS 容器运行时**：把 [QwenLM/qwen-code](https://github.com/QwenLM/qwen-code)
包装成可入住 [provider.daydaymoney.com](https://provider.daydaymoney.com/) 的机器容器镜像，
提供 `saas-machine-container` v1 契约的入站 API 与出站 SaaS 调用。

与 `trae-agent` 的角色相同（平台镜像 + 容器控制面），Agent 内核换成 qwen-code：

- **控制面**：Node 22 + Express，监听 `:8765`（与平台容器约定一致）
- **Agent**：`qwen -p … --output-format stream-json --approval-mode=yolo`（headless）
- **可写层**：每个任务/指令一个目录层；子任务从父层复制，支持差异浏览与层内 Git
- **镜像产物**：`crpi-072yxtdg2bzlynb0.cn-hongkong.personal.cr.aliyuncs.com/daydaymoney/qwen-ide`

## 架构

```
                       ┌──────────────────────────── browser / SaaS gateway ───────────────────────────┐
                       │ GET|POST /api/cloud/compute/{action}/…  →  taskContainerGateway  →  容器 :8765 │
                       └───────────────────────────────────┬────────────────────────────────────────────┘
                                                           │ scoped: /api/tenant/{t}/workspace/{w}/task/{k}/…
┌──────────────────────────────────────────────────────────▼─────────────────────────────────────────────┐
│ qwen-agent container                                                                                    │
│  ┌───────────────┐   ┌───────────────┐   ┌────────────────┐   ┌────────────────┐   ┌──────────────────┐ │
│  │ auth + scope  │ → │ routes /api/* │ → │ jobs runtime   │ → │ qwen-code CLI  │   │ layers (writable)│ │
│  └───────────────┘   └───────┬───────┘   └────────┬───────┘   └────────────────┘   └──────────────────┘ │
│                              │                    │                                                      │
│  ┌───────────────────────────▼────────────────────▼───────────────┐   ┌───────────────────────────────┐ │
│  │ bootstrap: exchange-refresh → refresh-access → reachability    │   │ SSE /api/events/stream         │ │
│  │            task-detail → repo-clone-credentials → clone        │   │ healthz / skill.md / /ui/:tok  │ │
│  │            feature-params-env → ~/.qwen/settings.json          │   └───────────────────────────────┘ │
│  └───────────────────────────────┬────────────────────────────────┘                                      │
└──────────────────────────────────┼───────────────────────────────────────────────────────────────────────┘
                                   │ POST {TaskApiEndPoint}/server-container-token/{action}/
                                   ▼
        taskCredentialService（凭证面） + taskCloudService（运行面：心跳/进度/事件/释放）
```

### 引导时序

1. 端口 `:8765` 立即监听（不阻塞平台探活）。
2. `exchange-refresh` 用启动令牌换 refresh token，再 `refresh-access` 拿运行期 access token（落盘 `runtime/container_refresh_token.json`）。
3. `register-reachability` 写入 `server_url` / `business_api_endpoint`，随后启动心跳循环（默认 20s，带 seq/ack）。
4. `task-detail` 拉任务与关联仓库，`repo-clone-credentials` 拉每仓 OAuth 凭证，克隆到 **bootstrap 可写层**；多仓并行进度经 `git-clone-progress` 回传。
5. `feature-params-env` 写入进程环境，并生成 `$QWEN_HOME/settings.json`（`modelProviders` + `security.auth.selectedType` + `model.name`）。
6. `auto_run` 开启时，把任务标题+描述作为首条 qwen 指令执行；成功后提交变更并在有 `target_branch` 时推送。
7. 层图快照周期上报 `layer-graph-push`（默认 30s）并随任务/层变化即时推送。

## 入站 API（容器 → 浏览器）

完整的契约见容器 `GET /skill.md`（源码：`src/skillDoc.mjs`）。要点：

- 鉴权：`access_token`（query / `X-Access-Token` / `Authorization: Bearer`）；启动令牌在换票后失效，平台使用新令牌。
- 网关会带 scoped 前缀 `/api/tenant/{t}/workspace/{w}/task/{k}/…`，服务自动剥离后再路由。
- 公开端点：`/healthz`、`/skill.md`、`/ui/:access_token`。
- 主要资源：
  - `POST /api/jobs`（`command`、`command_kind: qwen|shell`、`parent_job_id` / `repo_layer_id` 二选一）
  - `GET /api/jobs`、`GET /api/jobs/:id/steps?after_step=&limit=`、`POST /api/jobs/:id/interrupt`、`DELETE /api/jobs/:id`
  - `GET /api/layers`、`POST /api/layers`、`GET /api/layers/:id/files`、`GET /api/layers/:id/diff/parent/files`
  - `POST /api/layers/:id/git/commit|push|merge|add|unstage|diff-log`、`GET|POST …/git/repo-identities`
  - `POST /api/repos/clone`、`GET /api/repos/bootstrap-clone-log`
  - `POST /api/task-lifecycle/shutdown`、`GET /api/events/stream`

## 出站 SaaS（容器 → 平台）

接口清单与鉴权以 `docs/skills/saas-container/saas-machine-container.md`（v1）为准。本仓库实现：

| action | 用途 |
|--------|------|
| `exchange-refresh` / `refresh-access` | 令牌轮换 |
| `task-detail` / `repo-clone-credentials` | 引导输入 |
| `register-reachability` / `heartbeat` | 可达地址与存活 |
| `git-clone-progress` / `boot-progress` | 进度回传 |
| `runtime-event` | 运行事件（软失败） |
| `feature-params-env` | 模型供应商与功能参数 |
| `layer-graph-push` | 层图快照 |
| `request-machine-release` | 终态释放机器 |

所有请求 body 含 `access_token`；有 `COMMENT_ID` / `CONTAINER_NAME` 时附加评论级 CSC 作用域。

## 快速开始

```bash
npm install
npm test                      # 单元 + mock SaaS 集成测试
npm start                     # http://127.0.0.1:8765/healthz（本地模式，无 TaskApiEndPoint）
```

Docker：

```bash
./buildDocker.sh                              # 构建 qwen-ide:local
ACCESS_TOKEN=dev-local-token ./run.sh         # :8765
```

真实平台启动时由 UserData / 启动脚本注入：

```bash
TaskApiEndPoint='https://<api>/api/tenant/<t>/workspace/<w>/task/<k>/comment/<c>/cloud'
ACCESS_TOKEN='<容器令牌>'
COMMENT_ID='<c>'
CONTAINER_NAME='task_<k>_<c>'
PUBLIC_IP='<宿主机公网 IP>'
```

## 构建与推送镜像

```bash
# 默认目标仓库：crpi-072yxtdg2bzlynb0.cn-hongkong.personal.cr.aliyuncs.com/daydaymoney/qwen-ide
docker login crpi-072yxtdg2bzlynb0.cn-hongkong.personal.cr.aliyuncs.com
DOCKER_PUSH=1 ./buildDocker.sh                # x86_64-<UTC 时间戳> + x86_64-latest
DOCKER_PUSH=1 DOCKER_PLATFORMS=all ./buildDocker.sh
```

可选构建参数：`QWEN_CODE_VERSION`（默认 `0.29.3`）、`NPM_REGISTRY`、`ENABLE_CODE_SERVER=1`（内置 code-server，IDE 入口）。

## 入住 provider.daydaymoney.com

1. 推送镜像到上面的 ACR 仓库（`buildDocker.sh` 已按 `<arch>-latest` + 时间戳打标）。
2. 在厂商门户注册该镜像：SaaS inbound 版本选 **v1**；平台会抽取镜像内
   `/app/imageSkills.yaml`（技能列表）与 `/app/autoRunStep.md`（自动运行说明）。
3. 用该镜像创建任务/评论级容器。平台注入 `TaskApiEndPoint`、`ACCESS_TOKEN` 等，
   容器按上文时序登记可达地址、心跳、克隆仓库并执行首条指令。
4. 浏览器通过任务详情/层图使用 `container-*` compute action；网关按 CSC 选实例转发到容器 `:8765`。

## 目录

```
src/
  server.mjs         Express 入口：鉴权、scope 重写、启动引导与层图推送
  routes.mjs         /api/* 路由
  bootstrap.mjs      换票 → 可达性 → 任务详情 → 克隆 → 功能参数 → auto_run
  saasClient.mjs     出站 SaaS 客户端（含心跳循环）
  jobs.mjs           任务注册表与生命周期
  agent.mjs / agentStream.mjs   qwen-code headless 启动与 stream-json 解析
  layers.mjs         可写层（复制、文件树、diff、Git 快照）
  gitOps.mjs         git 命令、克隆凭证（GIT_ASKPASS）、提交/推送/合并
  qwenSettings.mjs   feature-params → settings.json
  skillDoc.mjs       GET /skill.md 内容
test/                单元 + mock SaaS 集成测试
docker/              容器入口脚本
Dockerfile           镜像定义
buildDocker.sh       构建/推送
run.sh               本地 Docker 运行
imageSkills.yaml     镜像技能目录（平台抽取）
autoRunStep.md       自动运行说明（平台抽取）
```

## 已知限制 / 后续

- `POST /api/jobs/:id/redo|continue` 返回 501（与 trae 镜像一致，未实现）。
- 自动运行交付只做「提交 + 推送」；未创建 GitHub/GitLab PR（可用 `layer-github-oauth-access-tokens` 扩展）。
- 闲置回收（`instruction_idle`）与 STS 释放未接线；`request-machine-release` 已实现。
- 层差异按（大小, mtime）快速比较，超大仓库可改为 `git diff --no-index`。
