# 项目里程碑（dsh-project-milestones）

按需求划分的**项目级**阶段看板，外加每个对话自己的**会话级**任务清单。AI 自行把工作拆成「阶段 → 子步骤」，每完成一个子步骤或阶段就自行更新进度并向你汇报。

v0.7.0 起内置了原「计划步骤」（dsh-plan-steps）的执行约束：等待用户（`wait_for_user`）、久未更新提醒、超时锁（`unlock_plan`）、未签核守卫与插件设置页；项目与会话任务还可记录可选的**预计耗时**（`estimateMinutes`）。不再需要也不应同时启用 `dsh-plan-steps`。

## 两级作用域

- **项目级**：一个需求 = 一个独立项目。`project_create` 建项目并绑定当前会话；不同会话绑定不同项目，互不干扰；新会话可用 `project_open` 接回旧需求。**项目同时是跨会话共享记忆**（见下）。
- **会话级**：每个对话可有一个自己的轻量任务清单（`task_*` 工具），不依赖项目、也不影响任何项目；适合小任务或「当前对话自己的步骤」。两个会话的会话任务互不可见。

项目列表与会话任务在左栏「**项目里程碑**」面板中分组显示，点击左侧任一条目即可只看该项目的阶段/步骤详情；当前会话的 dock 条同时显示绑定项目和本会话任务。

## 数据模型

每个项目 / 会话任务：`{ stages[], history[], estimateMinutes? }`；项目另有 `context{ summary, next[], decisions[], blockers[], files[], updatedAt, updatedBy }`。阶段（里程碑）：`{ id, content, status, result?, steps[] }`；子步骤：`{ id, content, status, result? }`。状态 `pending / in_progress / completed`，任何时刻只有一个「当前项」：深度优先——先做第一个未完成阶段里的子步骤，全部完成后该阶段成为当前项等待签收，签收后才进入下一阶段。`result` 是该阶段/步骤完成时 `*_complete_step` 记录的「实际做了什么/验证结果」，旧记录没有该字段时从 `history` 读取，无需迁移。`estimateMinutes` 是可选的预计耗时（正整数分钟，1–1,000,000），旧记录没有即为未设置，不需要迁移。

数据存 `$DSH_HOME/project-milestones/projects.json`（原子写入）；`bindings[sessionId] = projectId` 记录会话与项目的绑定，`sessionTasks[sessionId]` 记录会话任务。

## 工具

**项目级**：`project_create` / `project_open` / `project_notes` / `project_plan` / `project_complete_step` / `project_status` / `project_report` / `project_list` / `project_remove`

**会话级**：`task_create` / `task_plan` / `task_complete_step` / `task_status` / `task_clear` / `task_adopt`

**执行约束（v0.7.0，原计划步骤能力）**：`wait_for_user`（声明在等用户，本轮结束时不再被拉回）、`unlock_plan`（写明理由解除超时锁，不改列表）。

**生命周期**：`project_close` / `project_reopen`（项目关闭/重开，两者都必须由用户确认；关闭不是删除会话或归档）。

**按需 AI 补录**：`task_adopt` 会读取会话日志（当前会话或指定 session），用**一次模型调用**重建阶段计划并写入；仅在你调用它或点面板「AI 补录」按钮时发生，不会自动运行。面板左侧「未记录计划的会话 · 按需补录」可选择一个会话补录。

**缺少计划时的提醒**：系统提示词要求任何预计 ≥3 次工具调用的工作（含排查/兼容性检查/安装）开工前必须先建项目或会话任务；如果已经做了 3 次以上工具调用仍无计划，下一轮会注入一次确定性提醒（不额外调用 AI）。

规则：`project_plan` / `task_plan` 不能把新项直接标成 completed（必须走 `*_complete_step`；受 `guardUnsignedCompletions` 开关控制，默认开）；只允许签核当前项；阶段必须等其子步骤全部完成后才能签核；子步骤必须按顺序签核；重复签核被拒绝。

**预计耗时**：`project_create` / `project_plan` / `task_create` / `task_plan` 可传 `estimateMinutes`（正整数分钟）；传 `null` 清除，省略则保持原值。它出现在 `project_status` / `project_report` / `task_status` / `project_open` 的简报、`project_list` 与新会话项目索引中，也显示在项目列表、详情摘要下方和 dock 条上。面板里点「添加预计耗时 / 修改」可按小时+分钟填写（0–59 分钟），或点「清除」；保存走 `POST /project-milestones/estimate`。这只是估计，不是截止日期，不参与进度计算。

## 设置（插件管理器 → 项目里程碑 → 配置）

| 配置项 | 默认 | 作用 |
|---|---:|---|
| `guardUnsignedCompletions` | 开 | 不允许用 plan 重写把新项标成完成，必须逐项签核 |
| `holdOpenList` | 开 | 一轮要结束时若还有未完成任务，自动拉回来继续（每轮一次）；旧配置 `holdOpenProject: false` 仍可整体关闭 |
| `remindStalePlan` | 开 | 计划连续 `stalePlanSteps` 步没有更新且还有未完成项时，向请求注入一句提醒（阈值同时是冷却间隔） |
| `stalePlanSteps` | 8（最小 2） | 久未更新阈值（步） |
| `lockStalePlan` | 关 | 到达阈值时冻结除任务计划工具（`task_*`、`wait_for_user`、`unlock_plan`）和 `run_code` 外的全部工具，直到签核、改计划、清除、等待或解锁 |

设置页改的是 volatile 字段，立即生效，无需重载；配置文件里的同名字段作为部署默认。`restorePanel` 不需要开关：会话任务持久化在 `projects.json`，每轮自然存在。

**等待与锁的行为**：`wait_for_user` 只对本轮有效，下一轮 `turn/start` 自动清除；`task_clear` 会清除等待、锁和计时；成功的 `task_plan` / `task_create`（内容有变化）或 `task_complete_step` 会重置计时并解锁，提交完全相同的计划或失败的调用不会解锁；关闭 `lockStalePlan` 立即释放已锁会话。锁只作用于会话任务；绑定项目仍按项目规则运行。

## 完成与关闭

- **完成 ≠ 关闭**：项目或会话任务进度到 100% 后仍保持打开，卡片不会自己消失。
- **会话任务 · 自动关闭**：任务只属于它自己的会话。该会话被归档、移入回收站（如 `@xrn1997/dsh-session-delete` 的 `$DSH_HOME/session-trash/`）或永久删除时，插件自动删除对应的会话任务，卡片随之关闭并从面板与 dock 消失；不会影响项目，也不会删除对话本身。插件会监听 DSH 的 `workspace/session-archived`、`workspace/session-deleted` 与 `api-session/removed` 事件，并在启动/轮询/活动时对照归档记录（`storages/workspace.json`）与回收站目录（`session-trash/`）做核验式补充清理：只有确认会话确实已归档或在回收站的任务才会被删除，即使归档/删除发生在插件未运行时也会清掉。取消归档或从回收站恢复会话不会恢复已删除的会话任务。
- **项目 · 用户确认后关闭**：只有两种途径 —— ① 用户在面板点「关闭项目 → 确认关闭」；② 用户明确指示 AI 关闭（AI 调 `project_close` 并传 `confirmed=true` 和用户的确认原话）。**AI 不能因为项目完成就自行关闭**。关闭后项目仍保留在面板「已关闭的项目」中可查看，计划只读；用户可「重新打开」（或让 AI 调 `project_reopen`）。关闭不归档、不删除任何会话或绑定；项目仍可被新会话打开查看（只读）。关闭与重开都写入项目历史（谁确认、何时、来源）。
- 归档或移入回收站一个会话不会关闭它绑定的项目（绑定也保留）：项目是需求级，跨会话存在；归档/回收站只隐藏会话。

## 跨会话共享上下文（无需交接文档）

项目的状态保存在插件自己的 `projects.json` 里，而不是某一段对话里；任何新会话都可以直接读到：

1. **新会话自动索引**：会话还没有绑定项目时，插件在第一步注入一次「已有跨会话项目」清单（最多 6 个活跃项目，按最近更新排序，含进度、当前项、摘要预览），并明确要求模型：若用户请求延续/涉及其中某个项目，**先 `project_open` 再规划**，不要重复建项目；无关则忽略。同一会话只注入一次，已有绑定的会话不注入。这一步不调用模型、不创建项目，只加一小段提示；只在存在活跃项目时发生。
2. **`project_open` 返回完整简报**：目标、打开/关闭状态、进度、当前项、下一步、摘要、决策、阻塞、文件，以及带每项完成结果的完整计划；并把当前会话绑定到该项目。`project_status` 返回同一份简报。
3. **`project_notes` 维护共享上下文**：只替换传入的字段（`summary` / `next[]` / `decisions[]` / `blockers[]` / `files[]`），未传字段保留；传空数组清空列表。上限：摘要 6000 字符，其余每条 800 字符、列表 20/40/20/40 条，整体 20000 字符。关闭的项目拒绝写入；重开后可继续写。提示词要求 AI 在有意义的进展、决策、阻塞、下一步变化后主动更新，不要记流水账，不要写密钥。
4. **完成结果持久化**：`project_complete_step` 的 `result` 同时写到阶段/步骤记录本身，进入 `project_open` / `project_status` / `project_report` 的简报，后续会话能看到每项实际产出与验证证据；旧项目从历史记录回填。
5. **面板展示与手动编辑**：选中项目时「跨会话共享上下文」卡片显示摘要、下一步、决策、阻塞、文件与更新时间；阶段/步骤完成结果也直接显示；dock 中可展开查看。卡片右上角「编辑」打开表单：摘要一个多行文本框，下一步 / 已定决策 / 阻塞 / 文件各一个「每行一条」的多行文本框；保存走 `POST /project-milestones/notes`（同源 + `x-project-milestones-ui: confirm` 头），复用与 `project_notes` 相同的校验，历史记 `by: user, via: panel`。关闭的项目只读，重开后可编辑。保存后原地刷新，不丢当前选中和搜索词。

因此不需要用户手动写/粘贴交接文档：新会话会自动得到项目索引，AI 打开对应项目就掌握全部已持久化的情况和结果（前提是此前会话按规则调用了 `project_notes` 和带内容的 `project_complete_step`；没有记录过的对话细节不会凭空存在）。

## 面板

- 左栏「项目里程碑」入口 → 主面板：顶部有项目搜索框（按项目名或目标过滤，不区分大小写，进行中与已关闭一起筛，搜索时自动忽略折叠）；左侧分「进行中的项目」「已关闭的项目」「会话任务」三组列表（带进度 %、状态与当前项），点击任一项在右侧查看其阶段/子步骤与进度条。每 3 秒刷新。项目详情右上角有「关闭项目 / 重新打开」按钮，第一次点击只是询问，第二次确认才会执行。
- **完成提示**：未关闭的项目全部阶段和步骤都完成时，详情顶部出现一条虚线提示「这个项目的全部阶段和步骤都已完成。要把它关闭吗？」并带「关闭项目 → 确认关闭」按钮；它只是提示，不会自动关闭，项目仍留在进行中分组，只有你确认才关。
- **久未更新的项目折叠**：活跃项目超过 30 天没有更新（按 `updatedAt`）会收进「▸ 展开 N 个 30 天以上未更新的项目」的折叠行，点一下展开/收起。折叠只是界面分组，项目仍是打开状态，`project_list` 和新会话索引仍包含它；搜索时折叠自动失效，直接显示匹配项。
- 会话输入框上方 dock：显示当前会话绑定项目和/或本会话任务，可点击展开阶段列表。
- 数据接口：`GET /project-milestones/progress`，返回 `{ projects, bindings, sessionTasks }`；`POST /project-milestones/notes` 保存面板编辑的共享上下文。

## 自动更新与汇报

- agent 每完成一个子步骤或阶段就调 `*_complete_step`，宿主写入后工具返回「进度 X%（阶段 a/b、步骤 c/d）+ 下一项」——汇报素材。
- agent 结束时若项目或会话任务还有未完成项，插件会温和提醒一次（每轮最多一次）。
- 系统提示词引导 agent 建项目/会话任务 → 写计划 → 完成时签核并汇报。

## 限制（v0.7.0）

- 只做里程碑本身，不做多智能体派工、不做 worktree 隔离。
- 会话任务状态存在 `projects.json`，**不随会话日志回退/折叠/分支重放**（原计划步骤是日志投影，这是合并后的已知差异）。原 `dsh-plan-steps` 留下的旧 `todo/write` 记录不会删除，卸载后旧会话可能重新出现内置 todo 面板，与本插件并存但不冲突。
- 不搬原计划步骤的 `complete_step` 工具行美化（纯外观）；不提供 `abandon_plan`，由已有的 `task_clear` 承担（清除任务同时清除等待与锁）。
- 面板每 3 秒轮询接口，不是 WebSocket 推送。
- 项目名必须唯一；重命名暂未提供。
- 数据只在本机 `$DSH_HOME` 下，卸载插件不会删除数据。
- 关闭/重开项目与清理会话任务只修改插件自己的 `projects.json`，不删除或修改 DSH 的会话日志、归档状态或工作区文件。

## 安装

**方式一 · 从 GitHub 安装（推荐）**：

```sh
dsh plugin add github:Zyx-bitttt/dsh-project-milestones
```

**方式二 · 本地 link 开发**：把仓库 clone 到任意目录后，在插件管理器里用 `install_bundle` 指向该目录（link 安装时客户端半需从 npm/GitHub 安装，浏览器才能取到 `client.js`）。安装后重启/重载，可见左栏「项目里程碑」入口。
