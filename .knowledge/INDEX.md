# Tau Knowledge Index

`updated: 2026-12-13`

知识库记录当前架构、已做的决定和容易破坏的不变量。源码和测试是实现证据。[MVP 设计稿](../docs/design/mvp.md)描述 MVP 要做成什么样。[内核 v2 设计稿](../docs/design/kernel-v2.md)已冻结，只留指向 kb 页的链接。[v2 执行清单](../docs/plan/kernel-v2-checklist.md)记录按什么顺序做。

源码在 `src/`，测试在 `test/`，入口见[总览](kb-overview.md#入口)。已有模块页的模块，细节以模块页为准；还没有模块页的，以设计稿为准。每实现一个模块，就为它建一页 kb，并把设计稿里对应的章节改成指向这一页的链接。

## 按任务找入口

| 你要解决的问题 | 先读 |
|---|---|
| 初次接手 | [AGENTS.md](../AGENTS.md)，再读[总览的认知模型](kb-overview.md#认知模型) |
| 判断一个功能该不该做、放在内核还是上层 | [kb-extending.md 的取舍顺序](kb-extending.md#取舍顺序)和[核心原则 8（给上层的自由度）](kb-extending.md#核心原则)，AGENTS.md 的“准入规则”，设计稿的 [MVP 不做](../docs/design/mvp.md#mvp-不做)，[D46 v2 也不做的](kb-decisions.md#d46-v2-也不做的)，上层的做法 [kb-extras.md](kb-extras.md) |
| 加功能：接在哪里，按什么原则接 | [kb-extending.md 的推导顺序](kb-extending.md#推导顺序) |
| 某个设计为什么是这样，当初放弃过什么 | [决策记录](kb-decisions.md) |
| 想加一个看起来合理的机制（压缩、wait 工具、只读 bash 审查、按项目存数据） | 先读 [Pi Web 的教训](kb-piweb-lessons.md) |
| 改纯函数层：类型、`decide`、`fork` 的复制规则、会话配置（`reconfigure`、待换配置）、上下文文件的系统提示词和启动检查、流程、换段和换段阈值、快到阈值的提醒、旧段的简略视图、任务和通知的规则、用量估算、投影的字段 | [kb-kernel.md](kb-kernel.md) |
| 改存储：表、处理输入的事务、库内工具的结果、上下文视图的读取 | [kb-store.md](kb-store.md) |
| 改执行器、看任务（汇报、对账、7 天清理）、启动恢复、崩溃注入测试；升级 pi-ai | [kb-executor.md](kb-executor.md)、[升级 pi-ai](kb-executor.md#升级-pi-ai) |
| 改 `read`、`write`、`edit`、`bash`、`job_wait`、`job_stop`：路径、编码、shell、任务文件和判定、放手、结束任务、输出；改工具定义的格式、读取和运行（标准输入、text 和 content 输出、带图的结果，契约原文） | [kb-tools.md](kb-tools.md) |
| 改服务、线协议（含 `fork`、`reconfigure`、`backup`、`prune`、`remove`、`sweep`、`job_stop`）、CLI、`tau ps` 的文字、正常退出 | [kb-service.md](kb-service.md) |
| 改记忆：接口、上限、视图格式、版本号 | [kb-memory.md](kb-memory.md) |
| 改内核契约、判断一个改动算不算改契约 | [kb-contract.md](kb-contract.md) |
| 做上层建筑（`extras/`） | [kb-extras.md](kb-extras.md) |
| 接新供应商的认证、登录、登出、凭据文件（`~/.tau/auth.json`）、OAuth 令牌刷新 | [kb-service 的启动脚本和入口](kb-service.md#启动脚本和入口)、[kb-extras 的认证](kb-extras.md#认证)、[D83](kb-decisions.md#d83-tau-自己的凭据文件读写支持-oauth不再用-pi-的) |
| 给模型目录补模型、改上限；Copilot、Codex 的模型列表跟着账号走 | [kb-service 的模型补充文件](kb-service.md#模型补充文件d105)、[kb-extras 的 Copilot 的模型列表](kb-extras.md#copilot-的模型列表)、[Codex 的模型列表](kb-extras.md#codex-的模型列表)、[D105](kb-decisions.md#d105-模型补充文件copilot-的模型列表跟着账号走)、[D119](kb-decisions.md#d119-codex-的模型列表跟着账号走) |
| 做图形界面（调度台） | [界面设计稿](../docs/design/gui.md)，再读 [kb-gui.md](kb-gui.md) 和 [kb-extras.md](kb-extras.md)；按什么顺序做见[界面执行清单](../docs/plan/gui-checklist.md) |
| 改预设的格式和读取规则 | [设计稿第 2 节](../docs/design/mvp.md#2-预设) |
| v2 为什么这样设计、冻结了什么、每个原语为什么在内核 | [kb-contract.md](kb-contract.md)、[D47](kb-decisions.md#d47-v2-的来由六个缺口和-v1v2-的对照) |
| 管理运行环境：重启、查库、备份恢复、清理、排错 | [运维入口](kb-ops.md) → [运维步骤](kb-ops-guide.md) |
| 下一步做什么 | [目标执行清单](../docs/plan/goal-checklist.md)（已上线，剩真模型验收，D123：目标和步骤清单）；[任务执行清单](../docs/plan/jobs-checklist.md)（D117）；[v2 执行清单](../docs/plan/kernel-v2-checklist.md)已完成 |
| 目标、步骤清单、自动续跑 | [D123](kb-decisions.md#d123-目标和步骤清单弱模型做到自己结束为止)（为什么、每种结束）、[kb-extras 的目标](kb-extras.md#目标d123)（文件、工具、续跑循环）、[界面设计稿 5.5](../docs/design/gui.md#55-目标) |

## 每类事实由谁负责

一个事实只写在负责它的文件里，其它地方用链接。

| 文件 | 负责的事实 |
|---|---|
| [AGENTS.md](../AGENTS.md) | 用词、必须遵守的规则、准入规则、依赖和工具链、工作习惯、完成门槛 |
| [设计稿](../docs/design/mvp.md) | 还没有模块页的模块细节：预设（含读取规则）、总体结构、自省的内容；“MVP 不做”清单；风险 |
| [内核 v2 设计稿](../docs/design/kernel-v2.md) | 已冻结，只留链接：每节标题保留，指向负责的 kb 页。不负责任何事实 |
| [界面设计稿](../docs/design/gui.md) | 图形界面（调度台，上层）的定位和前端用什么、布局、各块的规则、弹窗、视觉、交互和动效、每块数据从哪来、界面还没接或内核给不了的数据 |
| [v2 执行清单](../docs/plan/kernel-v2-checklist.md) | v2 的步骤顺序、每步的任务和验收、当前进度 |
| [界面执行清单](../docs/plan/gui-checklist.md) | 图形界面的步骤顺序、每步的任务和验收、要用户点头的地方、当前进度 |
| [任务执行清单](../docs/plan/jobs-checklist.md) | D117（命令从出生就是任务）的步骤顺序、每步的任务和验收、要用户点头的地方、牵连清单、当前进度。设计和理由在 [D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来) |
| [目标执行清单](../docs/plan/goal-checklist.md) | D123（目标和步骤清单）的步骤顺序、每步的任务和验收、要用户点头的地方、当前进度。设计和理由在 [D123](kb-decisions.md#d123-目标和步骤清单弱模型做到自己结束为止) |
| [MVP 执行清单](../docs/plan/mvp-checklist.md) | 已完成，留作记录 |
| [kb-overview.md](kb-overview.md) | 产品边界、运行循环、状态分层、最小心智模型（含模型知道事情的三个入口）、源码入口 |
| [kb-kernel.md](kb-kernel.md) | 纯函数层的类型（含段里消息的 `tau`、进程的 `since` 和 `next`）、预设的 `options`、换段信、会话配置（`reconfigure` 的 `decide` 规则、换段时采用待换配置、会话快照的比较 `snapshot.ts`）、换段时的旧段简略视图（D103）、快到阈值的提醒（D113）、任务和通知（D117：`Process.jobs`、`jobResult` 和 `jobStop`、`decide` 的 10 条规则、通知的文字）、上下文文件在纯函数层的部分（系统提示词、启动检查）、`start`、`fork`、`decide`、`effectOf`、`buildContext`、`observe` 和投影的字段（含 `self.pending`）、派生值、常量、工具描述、第 5 节的流程、纯函数层不变量 |
| [kb-store.md](kb-store.md) | 库的位置、表结构和 PRAGMA、八个存储事务（含 fork、三个删除和写记忆的事务；`send` 带 `from`），工具定义声明的库内动作、图片（`blobs`）的存取、待办副作用表的同步、处理一条输入读什么（含 `fresh` 何时算）、上下文视图的拼法、存储层不变量、库内工具的参数、结果和文字格式 |
| [kb-executor.md](kb-executor.md) | 待办副作用表一行的一生、执行器的三个事务、中止和催、看任务（看着的任务表、汇报、启动对账、7 天清理）、失败怎样变成结果、模型和库外工具的调用、启动恢复、崩溃窗口、崩溃注入和竞态测试 |
| [kb-memory.md](kb-memory.md) | `Memory` 接口的语义和契约、谁有记忆库、四个上限和 `set` 的检查顺序、视图的格式（索引）、版本号、键和值的编码 |
| [kb-tools.md](kb-tools.md) | 工具定义（`~/.tau/tools/`）的格式、读取、大小上限和运行（标准输入、text 和 content 输出、带图的结果、声明库内动作的 `call` 项，契约原文）；`read`、`write`、`edit`、`bash`、`job_wait`、`job_stop` 的接口、行为和结果文本；参数被 pi-ai 改写的方式；路径解析；编码和换行；bash 用哪个 shell、包装脚本、任务文件和判定（锁、身份、退出码）、等待和放手、中止、怎样结束任务、输出上限、7 天清理的文件层 |
| [kb-service.md](kb-service.md) | 服务的启动顺序、`pump`、观察者和最终回复、线协议和请求校验、`inspect`、`check`、`memory`、`memory_write`、调用方定的 ID、`watch` 的追加消息和流式种类、`fork` 请求（参数、拒绝的情形、回执）、`reconfigure` 请求（校验、新快照的构造、回执）、`backup` 请求、删除请求（`prune`、`remove`、`sweep`）、`job_stop` 请求、历史和订阅、图片的入口检查和 `blob` 请求、进程 ID、流式文本、CLI 的命令、输出和退出码、`tau ps` 的文字格式、启动脚本、正常退出、凭据文件 `~/.tau/auth.json` 的读写、锁和原子写、模型补充文件 `~/.tau/models/` 的格式和读法 |
| [kb-gui.md](kb-gui.md) | 图形界面的代码在哪、怎么启动、HTTP 桥的路由和接口、界面数据文件的键、页面的模块划分和数据流、界面的测试 |
| [kb-decisions.md](kb-decisions.md) | 决定的理由、核实过的事实、放弃的方案、未确认的默认值；v2 的来由和六个缺口（D47）、核实时对照的文档估算和需求来源（D48）；v2 也不做的三张表（D46） |
| [kb-piweb-lessons.md](kb-piweb-lessons.md) | Pi Web 的实测问题，以及 tau 对应的规则 |
| [kb-contract.md](kb-contract.md) | 冻结的内核契约清单、目标和不变量、每个原语为什么在内核、参与启动检查的量、改契约的程序、不算改契约的事、推导测试的做法、风险表 |
| [kb-extras.md](kb-extras.md) | 上层建筑（`extras/`）放在哪、依赖规则、Pi Web 功能在 v2 上的做法和代价、上层命令行 `tx`（给用户和外部 harness 的主 Agent 用；命令、约定、退出码）、多 Agent 等待、任务（内置 `bash` 的事，上层怎样看、等、结束）、目标（文件、三个工具、续跑循环）、派工隔离的配方（git worktree）、工具库（含[浏览器](kb-extras.md#浏览器)、换段以后查旧段的提示）、技能库（`~/.agents/skills`）、领地（`~/.tau/extras/home/`）、备份脚本和计划任务、认证（登录脚本和凭据库的拷贝）、Copilot 和 Codex 的模型列表（生成模型补充文件）、HTTP 桥的检查 |
| [kb-extending.md](kb-extending.md) | 扩展的核心原则、取舍顺序（放内核还是上层）、加功能的推导顺序、大致方向 |
| [kb-ops.md](kb-ops.md) | 主管开段必读的运维规则、哪些操作先问用户 |
| [kb-ops-guide.md](kb-ops-guide.md) | 运维步骤：服务和桥怎么起、改代码后重启什么、怎么只读查库、备份和恢复的顺序、清理的入口、排错顺序 |
| [_template.md](_template.md) | 新页模板 |

已建立的模块页：`kb-kernel.md`、`kb-store.md`、`kb-executor.md`、`kb-memory.md`、`kb-tools.md`、`kb-service.md`、`kb-contract.md`、`kb-extras.md`。计划中的模块页都已建立。预设和自省没有单独的模块页，细节留在设计稿第 2 节和第 9 节。

## 维护规则

- 每个长期主题只有一个负责的文件。其它文件只写本层的不变量，并链接过去。
- 新增、删除、重命名页面，或改变章节结构时，同步本索引和相关链接。
- 不写短期进度、单次测试数量、临时性能数字。保留仍然影响决策的原因和失败边界。
- 实现和设计稿冲突时，先明确写出差异，再决定改哪一边。不能用整理文档的方式悄悄撤销一条规则。
