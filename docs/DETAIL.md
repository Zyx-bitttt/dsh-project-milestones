# Project milestones

项目级 + 会话级的里程碑看板：AI 自行把工作拆成「阶段 → 子步骤」，每完成一个子步骤或阶段就自行更新进度并向你汇报。

## 两级作用域

1. **项目级**（需求）：`project_create` 一个需求一个项目，绑定当前会话，彼此独立。
2. **会话级**（对话）：`task_create` 给当前对话一个自己的轻量任务清单，不依赖项目、不影响任何项目。

左栏「项目里程碑」面板中两组分开显示，点击任一条目只看它自己的阶段/步骤。

## 工具

| 项目级 | 会话级 | 说明 |
|---|---|---|
| `project_create` | `task_create` | 建项目 / 建本会话任务 |
| `project_open` | — | 绑定已有项目到当前会话 |
| `project_plan` | `task_plan` | 写入/替换完整的两级计划 |
| `project_complete_step` | `task_complete_step` | 签核当前阶段或子步骤并推进 |
| `project_status` | `task_status` | 读计划与进度 |
| `project_report` / `project_list` | — | 生成汇报 / 列出所有项目 |
| `project_remove` | `task_clear` | 删除项目 / 清除本会话任务 |
| — | `task_adopt` | 按需从会话日志补录任务（默认一次模型调用） |
| `project_close` / `project_reopen` | — | 用户确认后关闭 / 重开项目（关闭仅冻结、不删除） |
| `project_notes` | — | 更新跨会话共享上下文（摘要/下一步/决策/阻塞/文件） |
| — | `wait_for_user` / `unlock_plan` | 声明在等用户 / 写明理由解除超时锁（v0.7.0，原计划步骤能力） |

- 进度只能通过签核推进：plan 不允许把新项直接标成 completed。
- 上述未签核守卫可由 `guardUnsignedCompletions` 关闭（默认开）。
- 阶段要等它的子步骤全部完成才能签核；子步骤必须按顺序签核；重复签核被拒绝。
- 未完成时每轮结束宿主提醒 agent 签核或说明等待原因。
- `wait_for_user` 后的本轮结束不拉回；下一轮自动失效。`task_clear` 会清除等待与锁。
- 任务计划工具（`task_*`）、`wait_for_user`、`unlock_plan` 与 `run_code` 在锁定时仍可调用。
- **设置页**：插件管理器里项目里程碑的配置页有 5 个可即时生效的选项（见 README 表格）；`restorePanel` 因任务持久化在 `projects.json` 而无对应项。
- **预计耗时**：项目与会话任务可选 `estimateMinutes`（整数分钟）；工具、报告、共享简报和面板/列表/dock 均可读写；面板保存走 `POST /project-milestones/estimate`（同源 + UI 头，关闭项目只读）。
- **已知差异**：任务状态不在会话日志里，不随日志回退/折叠重放；不搬 `complete_step` 工具行外观；`task_clear` 代替 `abandon_plan`。

## 生命周期

- **会话任务**绑定自己的会话：会话归档（`workspace/session-archived`）、移入回收站（`$DSH_HOME/session-trash/` 下按 `<UTC时间戳>-<编码会话目录段>` 命名的目录）或永久删除（`workspace/session-deleted`）时，插件自动删除该会话的任务（永久删除时也清理其项目绑定），卡片关闭；其他会话与所有项目不受影响。启动/面板轮询/活动期间按 `$DSH_HOME/storages/workspace.json` 的归档集合与 `session-trash/` 目录补充清理遗漏；`api-session/removed` 只触发核验式清扫，不直接删除任务。已归档或在回收站的会话不能被补录、不显示在补录列表。取消归档或从回收站恢复不恢复任务。
- **项目**只由用户在面板点击并二次确认（`POST /project-milestones/lifecycle`，需同源头与确认信息），或用户在对话里明确指示 AI 调用 `project_close`（`confirmed=true` 并记录确认原话）后关闭。完成 100% 不会触发关闭。关闭后 plan/签核被拒绝、保留可读，并写入 `closedAt` / `closedBy` / `closeConfirmed` 和历史；`project_reopen` 或面板「重新打开」可恢复。关闭不动任何会话、归档状态或项目绑定。

## 数据

`$DSH_HOME/project-milestones/projects.json`：`projects[]`（含 `closedAt` / `closedBy` / `closeConfirmed` / `context`，步骤与阶段可含 `result`）、`bindings{}`（会话→项目）、`sessionTasks{}`（会话→任务）。卸载不删数据。

## 跨会话共享上下文

- 新会话未绑定项目时，`agent/pre-step` 注入一次活跃项目索引（≤6 个，按 `updatedAt` 倒序），提示模型延续已有需求时先 `project_open`，不要重复建项目。
- `project_open` / `project_status` / `project_report` 返回同一份共享简报：目标、状态、进度、当前项、下一步、摘要、决策、阻塞、文件、计划及每项完成结果。
- `project_notes` 局部更新 `context.*`；有校验与大小上限；关闭的项目只读。每次更新记入项目历史。
- `project_complete_step` 的结果写入该项 `result` 与历史；读取时旧记录从历史回填，不迁移旧数据。
- 面板可直接编辑共享上下文：`POST /project-milestones/notes` 接受 `{ project, summary?, next?, decisions?, blockers?, files? }`（同源 + UI 头），复用同一校验；作者记为 user/panel。关闭项目只读。
- 全部完成的未关闭项目在详情顶部显示关闭提示（仍需二次确认，不自动关闭）。项目列表顶部有搜索框；活跃项目超过 30 天未更新时折叠显示（仅展示分组，不改变状态）。
