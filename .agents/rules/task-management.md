# 通用规则 - 任务管理

## 任务语义识别

根据用户意图自动映射到对应工作流命令：
- “分析 issue #123” -> `import-issue`
- “分析任务 TASK-20260306-143022” -> `analyze-task`
- “审查需求分析” -> `review-analysis`
- “设计方案” -> `plan-task`
- “审查方案/审查技术方案” -> `review-plan`
- “实施/实现” -> `code-task`
- “审查代码/代码审查” -> `review-code`
- “修复审查问题” -> `code-task`

## 任务状态管理

- 每次执行工作流命令后，必须立即更新对应任务的 `task.md`
- 至少同步 `current_step`、`updated_at`、`assigned_to`、`agent_infra_version`，以及本轮产物引用
- 更新 `agent_infra_version` 前，先读取 `.agents/rules/version-stamp.md`
- Activity Log 只能追加，不能覆盖历史记录

## 合作者 token 规范

`--agent` 取值必须收敛到标准 AI 合作者 token，禁止填入 OS 系统用户名（如 `devuser`）或 git 用户名（如 `季聿阶`）。标准集合（短名为活动日志唯一事实来源）：

- AI 短名：`claude` / `codex` / `antigravity` / `opencode` / `cursor` / `traecli`
- 长名映射（写入前归一化为短名）：`claude-code` → `claude`、`antigravity-cli` → `antigravity`
- 人工步骤例外：无论使用哪个 Agent，只要是人做的决定，统一声明 `human`

六个内部命令（`task-event` / `task-lifecycle` / `task-finalization` / `platform-issue` / `platform-comment` / `platform-pr`）对 `--agent` 做白名单硬校验：接受短名、长名或 `human`，非标准值返回对应 `*_PAYLOAD_INVALID` 错误；长名在落库/透传前归一化为短名。渲染端 `ai task log` 对无法识别的 token 保留 `human` 归类并附加 `(unknown)` 标记。

## 状态快照与完成验证入口

- 运行时 SKILL 需要记录 git、任务目录和 task.md tail 证据时，统一调用 `agent-infra-internal task-snapshot {task-id} --format text`；不得自行解析短号、扫描 workspace 或重新拼接三段状态命令。
- 运行时 SKILL 需要执行完成门禁时，统一调用 `agent-infra-internal task-verify {task-id} <verification-event> [--artifact <artifact>] --format text`；业务事件到 skill、workspace、gate/check 顺序和产物族的映射由 typed verification catalog 唯一维护。
- `task-verify` 在进程内执行 typed catalog/check registry；SKILL 只声明业务事件，不传 task-dir、skill 名或特殊 check 序列。
- 两个入口均保持只读；验证退出码固定为 `0=pass`、`1=fail`、`2=blocked`，网络或平台阻塞不得降格为成功。

任务正规受控 rebase 前，先停止当前角色对任务的写操作，并执行 `ai task status --task {task-id}` 确认普通 workflow 为 idle；状态为 unknown、in-progress 或无法确认时停止。对已开始的当前轮次，用对应的 `task-verify` 核实真实 completed；若已有非完成的合法终态，则依据现有原生结构化状态记录核对，证据不明确时停止。报告 finalized 不等于 completed。另执行 `agent-infra-internal task-activity {task-id} pr-review-inspect` 检查 PR review 是否仍 open；按现有流程完成或合法终止，不修改他人记录或历史，并确认没有未明的当前写回后才 rebase。无需整个任务 completed，也无需完成尚未开始的后续阶段或无关 deferred；此规则约束受控流程，不拦截直接执行的 Git 命令。

## 平台结果与技能阻塞边界

平台写入或 `task-verify` 返回 `blocked` 表示对应操作/校验尚未完成，不表示网络中断、用户必须介入或成功。技能按当前交付目标读取结构化摘要，保留 blocked 与恢复条件；只继续不依赖该阻塞的独立工作，不自行重放平台写入。平台写入的排队、恢复和幂等由 typed core 执行。

- `import-issue`：源 Issue 读取失败时停止导入。
- `create-pr`：PR 未创建或无法确认其身份时停止创建流程。
- `review-pr`：PR 或被审 head 无法读取时停止审查；本地审查完成后，评论或正式 Review 写入失败按技能记录待恢复事实，不阻断已完成的本地审查。
- `cancel-task`：按技能的完整取消标准判断；必要的 Issue 同步失败时不得宣称取消全部完成。
- `complete-task`：按技能的完整完成标准判断；归档前收敛待恢复操作，必要的远端事实未确认时不得宣称任务完成。

其他技能按各自的本地交付目标继续处理可延后写入。`create-task` 已在本地创建任务、但伴生 Issue 创建失败时，保留本地任务并记录失败，不停止后续可独立执行的工作。

## 常见命令的状态更新要求

- `create-task`：创建 `branch`、`workflow`、`status`、`created_at`、`updated_at`、`assigned_to`、`agent_infra_version`
- `import-issue`：更新 `current_step`、`updated_at`、`assigned_to`、`agent_infra_version`
- `import-codescan`：更新 `current_step`、`updated_at`、`assigned_to`、`agent_infra_version`
- `import-dependabot`：更新 `current_step`、`updated_at`、`assigned_to`、`agent_infra_version`
- `restore-task`：更新 `status`、`updated_at`、`assigned_to`、`agent_infra_version`
- `analyze-task`：更新 `current_step`、`updated_at`、`assigned_to`、`agent_infra_version`
- `review-analysis`：更新 `current_step`、`updated_at`、`agent_infra_version`
- `plan-task`：更新 `current_step`、`updated_at`、`agent_infra_version`
- `review-plan`：更新 `current_step`、`updated_at`、`agent_infra_version`
- `code-task`：更新 `current_step`、`updated_at`、`agent_infra_version`
- `review-code`：更新 `current_step`、`updated_at`、`agent_infra_version`
- `create-pr`：通过 `pr_delivery_fact` writer 更新 PR 绑定事实、`updated_at`、`agent_infra_version`
- `commit`：更新 `updated_at`、`agent_infra_version`；必要时更新 `current_step`（详见 `commit/reference/task-status-update.md`）
- `complete-task`：更新 `status`、`current_step`、`completed_at`、`updated_at`、`agent_infra_version`
- `block-task`：更新 `status`、`blocked_at`、`updated_at`、`agent_infra_version`
- `cancel-task`：更新 `status`、`cancelled_at`、`cancel_reason`、`updated_at`、`agent_infra_version`

## Activity Log started / done 双标记约定（单一事实源）

`analyze-task`、`review-analysis`、`plan-task`、`review-plan`、`code-task`、`review-code` 必须通过 `agent-infra-internal task-event` 声明业务事件；事件核心统一生成 `current_step`、`assigned_to`、`updated_at`、`agent_infra_version` 和下述日志文本。其余尚未迁移的生命周期 SKILL 继续遵循本节文本协议。

> 本节定义日志行的格式。业务状态以结构化事实为准；日志不可安全追加时保留业务结果并报告诊断。

**行语法不变**：started 与 done 都沿用既有条目语法
`- {YYYY-MM-DD HH:mm:ss±HH:MM} — **{action}** by {agent} — {note}`，因此解析正则
（`log.ts:ENTRY_RE` 与 verification activity parser）无需改动。

- **started 行**（步骤开始时写）：action 在既有基名末尾加后缀 ` [started]`，note 用 `started`：
  `- {time} — **{基名} [started]** by {agent} — started`
- **done 行**（步骤完成时写，与现状一致）：action 即基名本身：
  `- {time} — **{基名}** by {agent} — {完成说明}`
- **Commit 执行边界**：commit 技能不得手写 task Activity Log、review anchor、receipt 或 checkpoint。commit core 固定使用 direct execution；task-bound 调用方按 `local` checkpoint 或 `push` delivery 选择交付方式。taskless direct 只在 `TASK_CONTEXT_NOT_FOUND` 时允许，且不产生任务状态副作用。
- `{基名}` 指该 SKILL 既有 done 条目的 action 文本，含 `(Round {N})`（如 `Plan Task (Round 1)`）。
  started 与 done 共用同一 `{基名}` 才能配对。

**配对与渲染**（`ai task log`）：按 `{基名}` 把 started 与其后最近的同名 done 配成一行（同基名多次执行按时间升序 FIFO 配对）。STARTED 列显示 started 时间、DONE 列显示 done 时间；只有 started 无 done = 进行中（DONE 显示 `(in progress)`）；只有 done 无 started（历史日志）= 单态完成行。三种形态都合法、不报错。

**人工计数**（`ai task log`）：审查步骤行把两项人工计数并入 NOTE 的 verdict 文本，逗号分隔、紧随 `blockers/major/minor`，固定英文标签 `Manual-validation: {e}, Human-decision: {h}`。`Human-decision`（`{h}`）按 canonical 步骤名前缀（`Review Analysis` / `Review Plan` / `Review Code`）映射到 `analysis` / `plan` / `code`，统计 `## 审查分歧账本` 中对应阶段 `status = needs-human-decision` 的当前待裁决数量，不包含已 `human-decided` 的行；`Manual-validation`（`{e}`）解析 review done note 中的 `Manual-validation: {n}` 源字段（展示时归一化为同一字段），缺失为 `0`。非审查步骤不附加人工计数。

**写 started 的 SKILL**：所有**会向某个任务的 `## 活动日志` 追加条目**的工作流 SKILL 都写 started，保证 `ai task log` 整张表的 STARTED 列一致完整。两种写法按技能是否已有 task.md 区分：

- **常规写法（task.md 已存在）**——在「该轮实质工作开始时」（前置条件确认后、第一个产出动作前）追加 started 行，完成时写 done 行：
  `analyze-task`、`plan-task`、`code-task`、`review-analysis`、`review-plan`、`review-code`、`commit`、`complete-task`、`create-pr`、`watch-pr`、`block-task`、`cancel-task`、`restore-task`、`close-codescan`、`close-dependabot`。
- **延迟补写（本技能创建 task.md，开始时无文件可写）**——开始执行前先在内存记录 `started_at`，最后写活动日志时**一次性补两条**（started 行用 `started_at`、done 行用完成时间）：
  `create-task`、`import-issue`、`import-codescan`、`import-dependabot`。

- **宿主解析后写入**——`review-pr` 只有在唯一任务宿主、canonical round 与被审 head 确定后才通过 `task-activity pr-review-start` 写 started；成功以 `pr-review-complete` 闭合，已知未发布的受控失败或 head 漂移以 `pr-review-terminate` 写 `aborted` / `superseded` 终态。同一 task/round/head/terminal payload 重放为 no-op；一次性检视不写任务日志。

**例外**：`check-task` 等只读巡检类、不代表实质工作推进的技能不写 started。无 task.md 上下文的纯操作（如无关联任务的 `commit`）同样跳过。
