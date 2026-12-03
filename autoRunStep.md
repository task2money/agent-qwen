# 自动运行步骤说明

当任务开启 **自动运行（auto_run）** 时，本镜像会按下列顺序执行：

1. **容器启动与换票** — 向任务云登记可达性（`register-reachability`），`exchange-refresh` → `refresh-access` 换取运行期令牌，启动心跳。
2. **任务详情与引导克隆** — 拉取 `task-detail` 与 `repo-clone-credentials`，把任务关联仓库克隆到引导可写层，并按需切换工作分支；克隆进度通过 `git-clone-progress` 回传。
3. **功能参数** — 拉取 `feature-params-env`，写入进程环境与 `~/.qwen/settings.json`（模型供应商/模型 ID/最大步数），密钥只驻留环境变量。
4. **首条 Agent 指令** — 将任务标题与描述作为第一条 qwen-code headless 指令执行（`qwen -p … --output-format stream-json --approval-mode=yolo`），步骤实时写入任务轨迹。
5. **完成后交付**（仅当首指令成功结束）— 若工作区有变更：按仓库 Git 身份提交，并在任务配置了 `target_branch` 时使用任务克隆凭证推送。推送失败会写入运行事件，便于在任务详情重试。

> 说明：若自动运行关闭，或引导最终失败，则不会执行第 4、5 步。
> 若首次引导因仓库凭证未齐中止，凭证恢复后可重新克隆并在同一容器内重试。
> 本文档路径固定为 `/app/autoRunStep.md`；镜像市场注册时会抽取本文件供容器未启动时预览。
