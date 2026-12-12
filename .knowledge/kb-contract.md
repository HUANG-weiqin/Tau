# 内核契约

`updated: 2026-12-12`

## 这个模块是干什么的

本页负责四件事：冻结了哪些东西、每个原语为什么在内核、怎样改契约、怎样证明文档足够让人把新功能放对地方。

- 冻结的内核契约：清单、参与启动检查的量、改契约的程序、不算改契约的事。
- 目标和不变量：契约的底座，也是[取舍顺序](kb-extending.md#取舍顺序)判断“推翻不推翻”的依据。
- 原语和它在内核的理由：每个原语上层做的代价。
- 推导测试的做法。
- 风险表。

本页只写“冻结什么”和“怎样改”。每一项的细节在定义它的页，这里只链接，不重抄。

本页不负责：功能放内核还是上层（[kb-extending](kb-extending.md)）、上层的做法（[kb-extras](kb-extras.md)）、每个常量为什么是这个值（各模块页和[决策记录](kb-decisions.md)）。

“内核”是 tau 自己：`src/` 的代码，加上它的文件格式、协议和 CLI。和它相对的是“上层”。

## 架构

### 目标

1. 冻结内核契约。以后 Pi Web 那类功能都在上层做，不再改内核。
2. 功能放在上层，不因此变差：仍然原子、持久、看得见，崩溃后说得清。
3. 内核只做上层做不了、或者做了要付出代价的事（[取舍顺序](kb-extending.md#取舍顺序)）。
4. 功能仍然遵守 YAGNI。原语有两种来由：为真实用过的功能加的；补齐内核对上层的四类自由度的（事实可读、控制对称、动作可组合、参数可传），按类给，不要求用过（[D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作)、[kb-extending 的核心原则 8](kb-extending.md#核心原则)）。
5. 判据：推导测试通过（见[推导测试的做法](#推导测试的做法)）。只读文档的 Agent（Sonnet、Haiku 级别）能把文档没写过的新功能放对地方。

### 不变量

这是 v2 实现以后的样子，已经含 v2 自己的新增和例外。[取舍顺序](kb-extending.md#取舍顺序)按这张表判断，下面的契约清单把它冻结。

1. 3 个阶段：`idle`、`awaitingModel`、`awaitingTool`。
2. 2 种副作用：调用模型、运行工具。工具分库内和库外。`bash` 启动的命令可以比等它的那次调用活得久：这时它是任务，记在进程记录里，不是第三种副作用（[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)）。
3. `effects` 表和信箱的结构。
4. 一条输入一个事务。`decide`、`effectOf`、`observe` 是纯函数。
5. 崩溃后，库外动作报“被中断”，不自动重做。任务不随服务死：重启后对账，每个任务按磁盘上的事实恰好汇报一次（[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)）。
6. 会话快照：进程出生时，预设读成一份快照。之后它是这个会话自己的配置，不随预设文件变，只经 `reconfigure` 改（[D71](kb-decisions.md#d71-会话配置reconfigure会话快照可改)）。调用参数（`thinking`、`options`、`handoff`）立即生效；结构性字段（其余所有键，如 `prompt`、`tools`、`model`、`workdir`、`context`、`memory`）在换段时生效，待换的配置存在 `Process.next`。`id` 不能改。
7. 回信只在一轮结束时寄出，每个进程一封（[kb-kernel 的回信](kb-kernel.md#回信)）。信的 `replyTo` 并进哪一轮（并进 `turn` 的规则也在那里），就由那一轮结束时回，之后的几轮不回。信还在排队时这一轮异常结束，也在这一轮结束时回。
8. 换段是唯一缩短上下文的办法。例外只改一次请求，库不变：旧图成批省略（[D40](kb-decisions.md#d40-第-6-步前一半的选择)）；交接请求超过上限时缩掉末尾的工具结果和最后几步；算出的阈值下只有最后一步贴着最坏情况才超过，没写出说明的重发上限更紧（[D118](kb-decisions.md#d118-handoff-能写到窗口的九成交接请求放不下时只缩请求)、[D120](kb-decisions.md#d120-默认阈值给交接说明只留-8192)）。
9. 处理一条输入不读旧段，也不读别的进程的工作段。`fork` 不是处理一条输入：它是协议请求，读源进程的当前段，和 `history` 一样（[D49](kb-decisions.md#d49-fork-进内核)）。读别的东西的例外有三处，都是同步的，在事务里：`post`、`stop_process` 还读收件人的进程记录，`spawn` 还读预设文件、它用到的工具定义文件和模型补充文件（[D36](kb-decisions.md#d36-第-4-步第二部分进程之间的工具的执行和两处例外)、[D105](kb-decisions.md#d105-模型补充文件copilot-的模型列表跟着账号走)）；开段读上下文文件，开段是建进程、换段被接受、`reconfigure` 直接采用（[D72](kb-decisions.md#d72-上下文文件开段重读)）。
10. 内核不自己删数据。旧段、进程、图片只经三个删除原语删，由上层调用（[D59](kb-decisions.md#d59-删除原语旧段和空闲进程)）。删除原语不碰记忆：记忆的键只经 `Memory` 接口的 `delete` 删，入口是库内工具 `memory_delete`（模型调用或工具定义声明）和协议的 `memory_write`（[D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作)）。
11. 服务只在命名管道上监听。

另外不变的规矩：`src/` 的依赖白名单（`extras/` 的依赖不在其中，见 [D63](kb-decisions.md#d63-上层的依赖随便加)）；代码量预算 5400 行（D64 从 3000 放宽，D87、D88、D89、D90、D92、D103、D104、D105、D108、D109、D112、D113、D114、D116、D117 各加一次；都在 [AGENTS.md](../AGENTS.md#小而硬规矩)）。

### 原语和它在内核的理由

v2 的原语都按[取舍顺序](kb-extending.md#取舍顺序)第 4 条第 3 支进内核：上层做不到，或者上层做会不原子、丢数据。每个原语写出“上层做的代价”。写不出来，它就放上层（[D47](kb-decisions.md#d47-v2-的来由六个缺口和-v1v2-的对照)）。表末 D64 的四行不同：它们按 [kb-extending 的核心原则 8](kb-extending.md#核心原则) 按类给，不经取舍顺序判；代价一列只说明上层为什么补不上。

| 原语 | 负责的页 | 上层做的代价 |
|---|---|---|
| 信件和发送者 | [kb-kernel 的信的头和合并](kb-kernel.md#信的头和合并) | 做不到。信怎样写进工作段，只有 `decide` 能决定 |
| 安全点投递 | [kb-kernel 的安全点投递](kb-kernel.md#安全点投递) | 做不到。什么时候把信写进段，只有 `decide` 能决定 |
| 进程之间：`post`、`spawn`、`stop_process`、回信、跳数 | [kb-store 的进程之间的工具](kb-store.md#进程之间的工具)、[kb-kernel 的回信](kb-kernel.md#回信) | 不原子：用工具定义运行 `tau send`、`tau start`、`tau stop`，也能寄信、建进程、停进程。但它们是库外工具，在做完和写结果之间崩溃，模型看到“被中断”，再做一次。信就重复，子进程就多一个，停止就可能停掉对方后来的一轮。重做有害，所以不放上层。丢数据：回信要和一轮的结束在同一个事务里寄出。上层只能盯着 `watch`，它没在运行时，回信就漏了 |
| 主动换段 | [kb-kernel 的主动换段](kb-kernel.md#主动换段handoff) | 做不到。换段只能由 `decide` 发起 |
| 工具定义 | [kb-tools 的工具定义](kb-tools.md#工具定义) | 做不到。模型能调用哪些工具，只由内核给的工具描述决定。没有工具定义，上层的功能只能让模型自己拼 bash 命令：没有参数说明，没有 bash 的预设也用不了 |
| 任务：`bash` 启动的命令、放手、通知、`job_wait`、`job_stop` | [kb-tools 的 bash](kb-tools.md#bash)、[kb-kernel](kb-kernel.md)、[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来) | 做不到、丢数据：命令是内核启动的，结果由内核外面的脚本寄回来时，只能是一封信。信会催正在等的调用，会被当成人的话，只能靠文字认，还会丢。任务不在状态里，就没人管它的死活，没法结束它，换段以后没人记得它。“等它”也说不出来：模型只能 `sleep`，或者结束这一轮；等回信的进程结束这一轮，回信就提前寄出了。D90 的做法（转后台、claim 文件、通知脚本）按这一条换掉 |
| 内容块和图片 | [kb-service 的图片](kb-service.md#图片)、[kb-store 的图片](kb-store.md#图片)、[kb-kernel 的请求里的图片](kb-kernel.md#请求里的图片) | 做不到。上层没有办法把图片放进模型的上下文 |
| 思考级别 | [kb-executor 的调用模型](kb-executor.md#调用模型actionsts) | 做不到。它是调用模型的参数 |
| 重试 | [kb-executor 的调用模型](kb-executor.md#调用模型actionsts) | 做不到。失败的回复不进段，上层看不到；等这一轮出错结束再寄“继续”，回信已经寄出，新的一轮没有 `replyTo`，等回信的父进程拿不到结果。所以拿到成功的响应之前的重试交给 pi-ai，之后的失败由内核重发，连续最多 `RETRIES_PER_REPLY` 次（[D92](kb-decisions.md#d92-弱模型兜底可恢复的模型失败重试不结束这一轮)） |
| 累计用量 | [kb-kernel 的累计用量](kb-kernel.md#累计用量) | 丢数据。交接回复和没写进段的回复，用量哪里都没存，上层从段里算不全。上层盯着 `watch` 累加，它没在运行时就漏了 |
| fork（含换角色） | [kb-kernel 的 fork](kb-kernel.md#fork)、[kb-service 的线协议](kb-service.md#线协议srcprotocolts)、[D49](kb-decisions.md#d49-fork-进内核)、[D52](kb-decisions.md#d52-fork-带-preset给进程换角色) | 做不到。上层只能 `history` 读出再 `start`，第一封信最多 `MESSAGE_MAX_BYTES`（32 KiB），带不过去完整的段。本机的 Pi Web 用过 4 次（[D49](kb-decisions.md#d49-fork-进内核)）。带 `preset` 的换角色：上层只能让新进程按需 `history` 读回旧段，慢而且失真，见 [D52](kb-decisions.md#d52-fork-带-preset给进程换角色) |
| 协议：`history`、`blob`、`watch` | [kb-service 的线协议](kb-service.md#线协议srcprotocolts)、[历史和订阅](kb-service.md#历史和订阅) | 做不到：上层只能通过协议看内核，读不了历史，就做不了历史检索；拿不到流式文本，页面就看不到实时输出。慢：没有 `watch`，上层只能反复 `ps`，`ps` 读全部进程，随年头变慢 |
| 删除：`prune`、`remove`、`sweep` | [kb-store 的删除](kb-store.md#删除)、[kb-service 的删除](kb-service.md#删除)、[D59](kb-decisions.md#d59-删除原语旧段和空闲进程) | 做不到。库里的东西只有内核能删；上层停服务直接改库，就绕开了事务和存储层不变量 |
| 会话配置：`reconfigure`、待换配置 `next` | [kb-kernel 的流程：会话配置](kb-kernel.md#流程会话配置reconfigure)、[换段时采用待换配置](kb-kernel.md#换段时采用待换配置)、[kb-service 的会话配置](kb-service.md#会话配置reconfigure)、[D71](kb-decisions.md#d71-会话配置reconfigure会话快照可改) | 做不到。进程记录里的快照只有内核能写，模型和上层都改不了。绕开的办法都有代价：`fork` 带 `preset` 要换 ID，旧段、累计用量、`parent` 全断；上层自己记“逻辑 Agent = 一串进程 ID”，上层没在运行时映射就丢，回信和用量仍指着旧 ID |
| 上下文文件 | [kb-kernel 的上下文文件](kb-kernel.md#上下文文件开段重读)、[kb-store 的上下文文件视图](kb-store.md#上下文文件视图)、[D72](kb-decisions.md#d72-上下文文件开段重读) | 丢数据：上层只能在文件变了时，给每个用它的会话推一次 `reconfigure`，上层没在运行时就漏了，会话从此是旧的。拼进预设提示词的内容出生时就定了 |
| `backup` | [kb-service 的备份](kb-service.md#备份backup)、[D73](kb-decisions.md#d73-backup-请求) | 做不到：上层不读库，不停服务拿不到一致的备份。停服务复制会打断在跑的动作，它们变成“被中断” |
| 模型补充文件 | [kb-service 的模型补充文件](kb-service.md#模型补充文件d105)、[D105](kb-decisions.md#d105-模型补充文件copilot-的模型列表跟着账号走) | 做不到：服务查模型只看进程里的模型目录，目录是启动时用 pi-ai 的 `builtinModels` 建的。上层没法让服务认目录外的模型，也改不了目录里模型的上限 |
| 事实可读：`inspect`、限度和 `check`、段里消息的 `tau`、`since`、`watch` 推追加的消息、流式预览的种类 | [D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作) | 做不到：快照、排队的信、`replyTo`、跳数只在记录里，上层不读库；阈值要内部常量，抄一份就漂移。丢数据：信并进段以后只剩文字。慢：每走一步都要再读一次段 |
| 控制对称：`memory`、`memory_write`、换段信、`send` 带 `from` 和 `reply`、调用方定的进程 ID | [D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作) | 做不到：记忆只能让模型读写；换段只能请模型调 `handoff`，它可以不照做。丢数据、不原子：一轮的结果要上层盯着转寄；回执丢了再重试，会多建一个进程 |
| 动作可组合：工具定义在结果里声明库内动作 | [D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作) | 不原子：工具里用 `tau send/start/stop`，崩溃后模型重做，信就重复，子进程就多一个（同“进程之间”一行） |
| 参数可传：预设的 `options` | [D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作) | 做不到：它是调用模型的参数，同思考级别 |

### 契约清单

冻结以后，下面这些是契约。每一项只写冻结什么，定义在右边那页。

| 冻结什么 | 定义在 |
|---|---|
| 上面的不变量 | 本页 |
| 类型：`Input`、`Letter`、`Sender`、`Phase`、`Turn`、`Effect`、`ToolResultContent`、`Limits`，`Process`、`PresetSnapshot`、`Projection` 的字段，段里消息的 `tau` 结构。内容块用 pi-ai 的类型（升级 pi-ai 时怎样确认它们没变，见 [kb-executor 的升级 pi-ai](kb-executor.md#升级-pi-ai)）。D64 加的字段见 [D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作)。D71、D72 加的：`Input` 的 `reconfigure`、`Process.next`、`Env.fresh`、`segment.contextView`、快照的 `context`、`Projection` 的 `self.pending`，见 [D71](kb-decisions.md#d71-会话配置reconfigure会话快照可改)、[D72](kb-decisions.md#d72-上下文文件开段重读)。D78 加的：`Projection` 的 `sameDir`、`running`，见 [D78](kb-decisions.md#d78-self-多看同目录和全局的进程)。D117 加的：`Process.jobs`、`Turn.notices`、`Input` 的 `jobResult` 和 `jobStop`、工具结果的 `job`、段里消息 `tau` 的 `jobs`（通知）和 `job`（工具结果）、`Projection` 的 `self.jobs` 和阶段的 `n`；D90 加的 `self.bgJobs` 删掉了，见 [D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)。D103 加的：段里消息 `tau` 的 `brief`，见 [D103](kb-decisions.md#d103-换段时带上旧段的简略视图)。D112 加的：`PresetSnapshot.memory`、`ProcessView.memory`，见 [D112](kb-decisions.md#d112-预设工作目录与记忆库解耦自由组合长期-agent)。D113 加的：段里消息 `tau` 的 `near`，见 [D113](kb-decisions.md#d113-快到换段阈值时提醒模型)。D116 加的：段里消息 `tau` 的 `note`、`users`、`usersOmitted`，见 [D116](kb-decisions.md#d116-新段第一条带用户原话块交接指令改短提醒线-09) | [kb-kernel 的状态](kb-kernel.md#状态)、[输入、副作用、环境](kb-kernel.md#输入副作用环境)、[投影与命令](kb-kernel.md#投影与命令) |
| `decide` 的输出：新记录、追加的消息、回信 | [kb-kernel 的函数](kb-kernel.md#函数) |
| 行为：回信的时机和正文的算法，`replyTo` 和 `hops` 并进 `turn` 的规则，`endTurn` 的顺序，排队的信的处理（`done` 时合并并开新一轮，只取这批信的 `replyTo` 和 `hops`；不是 `done` 时合并写进段、停在 `idle`） | [kb-kernel 的回信](kb-kernel.md#回信)、[流程：两个辅助步骤](kb-kernel.md#流程两个辅助步骤) |
| 行为：安全点投递 | [kb-kernel 的安全点投递](kb-kernel.md#安全点投递) |
| 行为：换段阈值和预设的 `handoff`（D118）。没写用 T0，给交接说明留 m = min(窗口的 1/8, 8,192)（D120）。写了用它，最多到 min(窗口的九成, 窗口 − 4,096 − m)。交接请求超过“窗口 − 4,096 − m”时只缩请求，段不变，上一次没写出说明而重发时超过“窗口 − 4,096 − 窗口的 1/8”就缩；请求的输出上限随请求缩小，不小于 m。占位行的措辞不冻结 | [kb-kernel 的换段阈值](kb-kernel.md#换段阈值)、[D118](kb-decisions.md#d118-handoff-能写到窗口的九成交接请求放不下时只缩请求) |
| 行为：同样的错误连续 `LOOP_NOTE_AT` 步时，用途 `turn` 的请求末尾加一条不入库的提示（D108）。一步是一条带工具调用的助手消息加它的结果；两步相同是工具名依次相同、结果依次相同且有错误，不比参数。`LOOP_NOTE_AT` 的值和提示的措辞不冻结，规则冻结；不停这一轮，D92 的提示优先 | [kb-kernel 的 buildContext](kb-kernel.md#函数)、[D108](kb-decisions.md#d108-同样的错误连续出现时提醒模型换做法) |
| 行为：可恢复的模型失败重发（D92）。空回复（`stop` 或 `toolUse`，没有非空白文字也没有工具调用）、`length`、换段回复没写出说明（最后一次重发时，`handoff` 调用参数里的字符串也算说明，`toolUse` 而调用全是 `handoff` 也算写出了说明，D110；换段的第一次回复是 `length` 时带文字也算没写出，D120）、`stopReason` 是 `error`：不结束这一轮，重发同一个请求，失败的回复不入段，次数用完才是原来的结束处理（空回复仍写入并 `done`）；`stop` 带工具调用和 `toolUse` 一样进 `awaitingTool`；`aborted`、`pending`、`deferred` 不重发。重发的提示（`EMPTY_REPLY_NOTE`、`LENGTH_NOTE`、`HANDOFF_RETRY`）不入库，只在请求末尾 | [kb-kernel 的重发](kb-kernel.md#重发d92)、[D92](kb-decisions.md#d92-弱模型兜底可恢复的模型失败重试不结束这一轮) |
| 行为：`fork` 复制什么（当前的预设快照，不含待换配置 `next`；当前段的前缀或全部；记忆视图和上下文视图；不复制 `parent`、用量、旧段、`jobs`；副作用编号接着源进程的编，D117），新进程的阶段，什么时候拒绝（没有进程、`before` 越界或不是用户消息、不带 `before` 而源进程不是 `idle`、启动检查不通过）。带 `preset` 是换角色：快照、记忆视图和上下文视图用新预设的；新模型不收图片时图片换成 `IMAGE_UNSUPPORTED`；不带锚点的估算要低于新预设的换段阈值，否则拒绝（[D52](kb-decisions.md#d52-fork-带-preset给进程换角色)）。D112 起 `fork` 可另带可选 `workdir`、`memory`（`null` 卸下记忆）；不带 `preset` 只覆盖 `workdir`/`memory` 时经 `overridePreset` 保留源快照的 `toolDefs` 和模型信息、不重读盘（[D112](kb-decisions.md#d112-预设工作目录与记忆库解耦自由组合长期-agent)）。事务：读源进程和当前段、建新进程、写消息，一个事务，抛错回滚 | [kb-kernel 的 fork](kb-kernel.md#fork)、[kb-store 的存储事务](kb-store.md#存储事务) |
| 行为：删除原语。`prune` 删段号小于 `before` 的旧段，当前段永不删，`before` 大于当前段号拒绝。`remove` 在进程不是 `idle`、进程还有任务（D117）、信箱里有它的输入、有进程的 `parent` 是它、它在 `turn.replyTo` 或排队的信的 `replyTo` 里、执行器还有它的动作没收尾时拒绝，拒绝时什么都不删。`sweep` 的引用收自三处：全部进程的全部段、信箱、进程记录里的 `turn.queued`。`history` 读已删的段回 `error`。`remove` 先推 `removed` 再回执 | [kb-store 的删除](kb-store.md#删除)、[kb-service 的删除](kb-service.md#删除) |
| 行为：停止的语义、跳数怎样增加 | [kb-kernel 的流程](kb-kernel.md#流程每种输入)、[kb-store 的进程之间的工具](kb-store.md#进程之间的工具) |
| 行为：`bash` 一组（D117）。`bash` 先等 `timeout` 秒（默认 60，上限 600，0 不等，非负整数）：跑完就返回输出和退出码；没跑完就放手，命令照常运行，成为任务，工具立刻返回，结果末尾是固定的一段（任务号、输出文件、怎么接着等、怎么结束）。进程已有 `JOBS_MAX` 个任务时不启动。`job_wait` 接着等，`job_stop` 结束任务。等的时候进程有排队的信（`hurried(p)`），最多再等 `HURRY_MS` = 1 秒就返回，`bash` 和 `job_wait` 都一样（[D104](kb-decisions.md#d104-bash-前台等待时有信排队最多再等-1-秒就转后台)）；通知不催。启动了命令的 `bash` 结果都带任务号（`job`），并标着 `own`（只有启动它的这次调用自己的结果有，`job_wait`、`job_stop` 的结果没有）；参数错误、任务数到上限、启动失败的没有。正常结束时不结束命令留下的进程；任务不随服务死 | [kb-tools 的等待、放手和中止](kb-tools.md#等待放手和中止)、[`job_wait`](kb-tools.md#job_wait)、[`job_stop`](kb-tools.md#job_stop)、[结果文本](kb-tools.md#结果文本) |
| 行为：任务和通知（D117）。`decide` 的 10 条规则：任务什么时候记进 `jobs`、什么时候拿掉；一轮在等 `bash` 时结束，命令记成任务（被停止的标上 `stopping`）；`jobResult` 每个任务只算一次；通知什么时候写进段、什么时候叫醒进程（上一轮正常结束才叫醒）；通知在安全点和 `endTurn` 先于排队的信写；通知不催；`fork` 不复制 `jobs`，换段不动 `jobs`；`jobStop` 只标 `stopping`。执行器看任务：每个任务按磁盘上的事实恰好汇报一次，重启后对账 | [kb-kernel 的任务和通知](kb-kernel.md#任务和通知d117)、[kb-executor 的看任务](kb-executor.md#看任务d117) |
| 文件格式：任务文件（D117）。目录 `~/.tau/extras/shell/<进程 ID>.<createdAt>/`，四个文件 `<n>.log`（输出）、`<n>.lock`、`<n>.id`、`<n>.exit`（退出码，完整匹配 `^-?\d+\n$` 才算）。上层靠目录名和文件名读命令的输出；不进库、不备份、7 天清理。锁和身份文件的内容是内部的 | [kb-tools 的任务文件和判定](kb-tools.md#任务文件和判定) |
| 行为：换段信什么时候生效、什么时候作废；工具定义声明的库内动作在哪个事务里、按什么条件和顺序执行、能声明哪些；`send` 带 `from` 的信怎样构造、什么时候拒绝；调用方定的进程 ID 的字符集和“已存在”的拒绝；`check` 和 `start` 走同一条读预设的路径（读预设时的拒绝只加在 `loadPreset`、`loadToolDefs`、`startError` 里；D112 起省略 `workdir` 的通用预设做 `check` 时允许 `workdir` 为空串返回 `error: null`，有 `workdir` 时仍与 `start` 一致） | [D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作)、[D112](kb-decisions.md#d112-预设工作目录与记忆库解耦自由组合长期-agent) |
| 行为：`reconfigure`。调用参数（`thinking`、`options`、`handoff`）立即生效，任何阶段都一样。结构性字段（其余所有键，含 D112 的 `memory`，`pendingFields` 按 `memoryNs` 归一比较）：和当前的相同就取消待换配置；空闲、当前段里没有助手消息，新模型收图或段里没有图，并且段放得下新快照（不带锚点的估算低于新快照的换段阈值，`>=` 算放不下，和 `fork` 带 `preset` 一样）时直接采用，重取开段视图；否则存进 `next`，换段被接受时采用（段里有图而新模型不收图时，换段时带过去的图换成 `IMAGE_UNSUPPORTED`）。采用 `next` 的交接，在新段一开头到阈值时丢弃 `next`、沿用旧快照。不写消息，不发回信，不改阶段，不开轮。`fork` 不复制 `next`。`id` 不能改。服务先算新快照 S，S 和立即生效的那份（当前快照带上 S 的调用参数）都过启动检查，出错回 `error`、什么都不改；只改调用参数时不重读文件、不查模型目录 | [kb-kernel 的流程：会话配置](kb-kernel.md#流程会话配置reconfigure)、[换段时采用待换配置](kb-kernel.md#换段时采用待换配置)、[kb-service 的会话配置](kb-service.md#会话配置reconfigure) |
| 行为：开段读上下文文件。视图在建进程、换段被接受、`reconfigure` 直接采用时读，存进 `segment.contextView`，这一段里不变。每个文件一节，整个视图（标题行、段间空行、说明都计入）不超过 `CONTEXT_VIEW_MAX_BYTES`，读不到、被截、额度用完都写一行说明，绝不抛错。系统提示词是固定部分、上下文一节、记忆一节。声明了 `context` 才多一项启动检查；没声明时，所有现有的数字和报错文字一字不变 | [kb-store 的上下文文件视图](kb-store.md#上下文文件视图)、[kb-kernel 的上下文文件](kb-kernel.md#上下文文件开段重读) |
| 行为：换段时新段第一条带旧段的简略视图（D103）。有这一块：预算（`BRIEF_MAX_BYTES`、新段离提醒线剩下空间的一半（D116 起；之前离阈值，另有第一条剩下的字节一项），两个里最小的，算整块；第一条自己的字节已超过 `MESSAGE_MAX_BYTES` 时两个块都不写）放得下固定文字加一行就写，放不下就不写；放在用户原话块之后、交接说明块之前（D116 起；之前在交接说明之后）；`tau.brief` 记它的起止位置，带过去的信的 `at` 跟着平移；上层只能用 `tau.brief` 找到它，不许解析里面的行。每行怎么写、截多少、怎么取、省略行的文字和 `BRIEF_MAX_BYTES` 的值是内部的，不在这一项里 | [kb-kernel 的旧段的简略视图](kb-kernel.md#旧段的简略视图d103)、[D103](kb-decisions.md#d103-换段时带上旧段的简略视图) |
| 行为：快到换段阈值时提醒模型（D113）。`continueTurn` 里，用途是 `turn`、用量到预警线、当前段里还没有提醒、写进以后用量仍低于阈值时，写一条用户消息，`tau` 是 `{ letters: [], near: true }`；每段最多一次，从段算；不计步；接受交接时段末带过去的用户消息里不带它；`finalReply` 跳过它。上层只能用 `tau.near` 认它。预警线的比例 `NEAR_RATIO`、提醒的措辞、简略视图怎么跳过它是内部的，不在这一项里 | [kb-kernel 的快到阈值的提醒](kb-kernel.md#快到阈值的提醒d113)、[D113](kb-decisions.md#d113-快到换段阈值时提醒模型) |
| 行为：`backup`。不是输入，不改任何状态，不开写事务，不调 `pump`。同步执行 `VACUUM INTO`，`user_version` 保留到备份里。服务不先查目标存不存在：目标是已有的库或别的非空文件时 SQLite 拒绝，已存在的 0 字节文件会被覆盖（已知细节）。`path` 的检查：1 到 1024 个字符，无控制字符，Windows 绝对路径，不以空格或点结尾，第 2 个字符之后没有冒号 | [kb-service 的备份](kb-service.md#备份backup) |
| 演进：`Process`、`PresetSnapshot`、`Letter`、`Turn`、`Request`、`Reply` 和段里消息的 JSON 只加可选键，客户端忽略不认识的键 | [D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作) |
| 事务清单，以及每个事务做什么（D64 加第 8 个 `writeMemory`；`handleNext` 先执行工具结果里声明的库内动作） | [kb-store 的存储事务](kb-store.md#存储事务)、[处理一条输入](kb-store.md#处理一条输入)、[kb-executor 的一行的一生](kb-executor.md#一行的一生) |
| `effects` 和 `mailbox` 的规则 | [kb-store 的同步副作用](kb-store.md#同步副作用)、[存储层不变量](kb-store.md#存储层不变量)、[kb-executor 的一行的一生](kb-executor.md#一行的一生) |
| 线协议：管道名和分帧，包括“客户端不能半关闭”；`Request`（含 `fork`、`prune`、`remove`、`sweep`，D64 的 `inspect`、`check`、`memory`、`memory_write` 和各请求新加的可选字段，D71 的 `reconfigure`，D73 的 `backup`，D117 的 `job_stop`，D112 的 `start`/`check`/`fork`/`reconfigure.fields` 的可选 `memory` 和 `fork` 的可选 `workdir`）、`Reply`（含 `removed`、`swept`，D64 的 `process`、`inspected`、`check`、`memory`、`namespaces`、`memory_written`、`memory_rejected`，D71 的 `reconfigured`，D73 的 `backed_up`）；`fork` 的回执在提交之后、订阅的 `update` 之后；`history` 每行的消息格式和结束行；`watch` 的推送规则（先快照后增量；`update` 只带 `self`；流式文本带进程和编号；不推最终回复；写缓冲超限就断开） | [kb-service 的线协议](kb-service.md#线协议srcprotocolts)、[历史和订阅](kb-service.md#历史和订阅)、[坑点](kb-service.md#坑点) |
| 表结构。索引不算（见[不算改契约](#不算改契约)） | [kb-store 的表](kb-store.md#表) |
| 文件格式：预设（含 D64 的 `options`，D72 的 `context` 及它的写法条件，D112 的 `workdir` 改为可选默认值、新增可选 `memory`，见下面的入口条件） | [设计稿第 2 节](../docs/design/mvp.md#2-预设) |
| 文件格式：工具定义 | [kb-tools 的工具定义](kb-tools.md#工具定义) |
| 文件格式：模型补充文件 `~/.tau/models/<provider>.json`，和它的读法：内核查的字段和条件（含不许绕过输出上限的三条）、读前去掉 BOM，同 `id` 替换、新 `id` 加入、坏条目跳过、坏文件忽略，每次查模型现读（D105） | [kb-service 的模型补充文件](kb-service.md#模型补充文件d105) |
| 工具定义的运行（原文在这一节），含 D64 的 `call` 项 | [kb-tools 的运行工具定义](kb-tools.md#运行工具定义) |
| 环境变量：`TAU_PROCESS`、`TAU_PIPE` | [kb-tools 的包装脚本](kb-tools.md#包装脚本)、[kb-service 的启动脚本和入口](kb-service.md#启动脚本和入口) |
| CLI：v1 的命令、输出和退出码，加上 `TAU_PIPE`。入口是仓库里的 `tau`、`tau.cmd` 和 `node src/main.ts` | [kb-service 的 CLI](kb-service.md#clisrcclimaints)、[启动脚本和入口](kb-service.md#启动脚本和入口) |
| 行为：换段时新段第一条带用户原话块（D116）。第一条依次是：用户原话块、简略视图、交接说明块（`HANDOFF_HEADER` + 说明）、带过去的信（`CARRY_HEADER` + 正文）、最后一行 `HANDOFF_FINAL`。原话块收用户和其他进程的话，原文一字不改，从新往旧取、放不下就停、不钉住最早一条，任务的通知不收（库里旧段的后台任务退出信也不收）；预算取三项最小，算整块，放不下标题加一条就不写；每封带过去的信至少记一条（位置丢了或没有文字时，有图片写 `[图片]`，否则写 `（原文没能保留）`）。条目存进 `tau.users`（省略的条数在 `tau.usersOmitted`），不管块渲染没渲染都存，往下带读它，不解析文字；`tau.note` 记交接说明正文的起止位置。第一条的 `clip` 上限是 `MESSAGE_MAX_BYTES` 加上开头两块的字节数。上层只能用 `tau.note`、`tau.brief` 切第一条。库里旧格式的第一条（`LEGACY_HANDOFF_HEADER` 开头，没有 `tau.note`）往下带时仍认。单条、整块、存储的字节上限（`USER_ENTRY_MAX_BYTES`、`USERS_MAX_BYTES`、`USERS_STORE_MAX_BYTES`）和 `（原文见上）` 的措辞是内部的，不在这一项里 | [kb-kernel 的新段第一条的结构](kb-kernel.md#新段第一条的结构d116)、[D116](kb-decisions.md#d116-新段第一条带用户原话块交接指令改短提醒线-09) |
| `decide` 写进段的固定文字：信的头、结束原因的文字、D25 的说明、`HANDOFF_HEADER`（D116 起是“【接着做】……”）、`LEGACY_HANDOFF_HEADER`（只认旧的第一条）、`USERS_TITLE`、`HANDOFF_FINAL`（D116）、`CARRY_HEADER`、`BRIEF_HEADER`、`BRIEF_END`（D103）、`INTERRUPTED`、`SKIPPED`、图片的占位行；通知的文字（括号里一行结论、`命令：`、`输出文件：`、输出的最后几行）和 `LOST_TEXT`，等 `bash` 时被打断和被停止的两句（D117）。还有系统提示词里上下文一节的标题（和记忆一节的标题、说明行并排，[D72](kb-decisions.md#d72-上下文文件开段重读)）。还有段里消息的 `tau` 结构：上层显示“谁说的”，读它，不解析文字（[D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作)） | [kb-kernel 的信的头和合并](kb-kernel.md#信的头和合并)、[结束原因的文字](kb-kernel.md#结束原因的文字)、[常量](kb-kernel.md#常量)、[请求里的图片](kb-kernel.md#请求里的图片)、[kb-store 的图片](kb-store.md#图片) |
| 内置工具和工具组的名字。工具定义不能和它们重名，所以加一个内置工具，会让用户已有的同名定义启动失败 | [kb-kernel 的工具描述](kb-kernel.md#工具描述) |
| 入口条件：图片检查的全部条件（张数、大小、类型按魔数收 png、jpeg、gif、webp、尺寸） | [kb-service 的图片](kb-service.md#图片) |
| 入口条件：`MESSAGE_MAX_BYTES`、`HOPS_MAX` | [kb-kernel 的常量](kb-kernel.md#常量) |
| 入口条件：`TOOL_DEF_MAX_BYTES`、`TOOL_DEFS_MAX_BYTES`、工具定义 `timeout` 的范围 | [kb-tools 的工具定义](kb-tools.md#工具定义) |
| 入口条件：`MODELS_FILE_MAX_BYTES`（D105） | [kb-service 的模型补充文件](kb-service.md#模型补充文件d105) |
| 入口条件：`CALLS_PER_RESULT`、`OPTIONS_MAX_BYTES`、`options` 的白名单和各键的类型、进程 ID 的字符集 | [D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作) |
| 入口条件：`reconfigure` 的 `fields.tools` 最多 128 项（`TOOLS_FIELD_MAX`，按请求里的个数算）。每个名字都要读一个工具定义文件，所以个数要设限 | [kb-service 的会话配置](kb-service.md#会话配置reconfigure) |
| 入口条件：`context` 的写法：最多 8 项，每项 1 到 260 个字符，不含控制字符，不含逗号，首尾没有空白，是相对路径或 Windows 绝对路径（预设文件和 `reconfigure` 走同一个函数，所以数组形式写进预设文件以后能原样读回）；整个视图的上界 `CONTEXT_VIEW_MAX_BYTES` 见下面“参与启动检查的量” | [设计稿第 2 节](../docs/design/mvp.md#2-预设)、[D72](kb-decisions.md#d72-上下文文件开段重读) |
| 入口条件：预设 ID 和记忆库名的字符集（`checkPresetId`：非空，不含 `/`、`\`、`:`、`..`、空白和 ASCII 控制字符，D112） | [设计稿第 2 节](../docs/design/mvp.md#2-预设)、[D112](kb-decisions.md#d112-预设工作目录与记忆库解耦自由组合长期-agent) |

入口条件的松紧：

- 收紧算改契约，包括删类型、加新的拒绝条件。
- 放宽 `HOPS_MAX`、`TOOL_DEF_MAX_BYTES`、`TOOL_DEFS_MAX_BYTES`、工具定义 `timeout` 的范围、`CALLS_PER_RESULT`、`OPTIONS_MAX_BYTES`、`TOOLS_FIELD_MAX`、`MODELS_FILE_MAX_BYTES`，以及跟着 pi-ai 给 `options` 的白名单加键，不算改契约，先在决策记录写理由。
- 放宽 `MESSAGE_MAX_BYTES` 和图片的条件（含加图片类型），先做下面“参与启动检查的量”里写的检查。

### 参与启动检查的量

启动检查和阈值除了快照，还用到下面这些。它们从代码现取，不在快照里：

- `MESSAGE_MAX_BYTES`、`IMAGES_PER_MESSAGE`、`IMAGE_TOKENS`、`MARGIN_TOKENS`、`BYTES_PER_TOKEN`、`outputMax` 占窗口的比例（1/8）：决定 R 和阈值（[kb-kernel 的换段阈值](kb-kernel.md#换段阈值)）。
- `HANDOFF_REQUEST_MAX_BYTES`（交接指令、空行、重试提示的字节数）：余量要放得下它，`fitCalls` 的预算和换段阈值的证明都用它（D92）。改 `HANDOFF_INSTRUCTION` 或 `HANDOFF_RETRY` 的文字，等于改它。
- 给交接说明留的 8192：决定 T0、写了 `handoff` 时阈值的上限和交接请求的上限（[D120](kb-decisions.md#d120-默认阈值给交接说明只留-8192)）。调大它，启动检查更严。
- `HANDOFF_MAX_RATIO`（0.9）：写了 `handoff` 时阈值最多到窗口的这个比例。调小它，启动检查更严（[D118](kb-decisions.md#d118-handoff-能写到窗口的九成交接请求放不下时只缩请求)）。
- 预设的 `handoff` 不在这一类：它在会话快照里，不是从代码现取。改预设文件只影响新出生的会话，改一个会话自己的 `handoff` 用 `reconfigure`（[D51](kb-decisions.md#d51-预设加-handoff换段阈值只能调低)、[D71](kb-decisions.md#d71-会话配置reconfigure会话快照可改)）。
- `MEMORY_VIEW_MAX_BYTES`：决定启动检查里记忆的上界（[kb-memory](kb-memory.md#上限)）。
- `CONTEXT_VIEW_MAX_BYTES`：整个上下文视图的字节上界（标题行、段间空行、各种说明都计入），决定启动检查里上下文的上界 `contextMax = tokens(CONTEXT_VIEW_MAX_BYTES + 一节标题的字节)`。只有快照声明了非空的 `context` 才算（[D72](kb-decisions.md#d72-上下文文件开段重读)）。放宽或收紧都要先重算启动检查。
- 系统提示词的拼法（工作目录那一行、记忆的标题），内置工具的描述和参数：算进固定部分（[kb-kernel 的启动检查](kb-kernel.md#启动检查和交接以后的检查)）。上下文一节不并进固定部分，单独按上面的 `CONTEXT_VIEW_MAX_BYTES` 算。

改这些量时：

- `BYTES_PER_TOKEN` 调小、其余调大，阈值就降低，或者启动检查更严。已经启动的进程跟着变，原来能启动的预设也可能启动失败。
- 改其中任何一样之前，用现有的预设和库里全部进程的快照重算启动检查，空闲的进程也算。有不通过的，按改契约处理。
- 放宽 `IMAGE_MAX_EDGE`、`IMAGE_MAX_BYTES` 之前，先重量 `IMAGE_TOKENS`（量法见 [D42](kb-decisions.md#d42-第-6-步量-image_tokens核实收图片)，文档估算见 [D48](kb-decisions.md#d48-量-image_tokens-的文档估算和思考级别重试的需求来源)）。
- 调大 `IMAGE_MAX_BYTES` 或 `IMAGES_PER_REQUEST` 之前，先重算请求上界：张数 × 字节上限 × 4/3，再加上文字。结果不能超过在用 provider 的请求上限，例如 Anthropic 的 32 MiB、Google 的 20 MiB。
- 加图片类型之前，先核实在用的模型收它（核实过什么见 [D42](kb-decisions.md#d42-第-6-步量-image_tokens核实收图片)）。

### 改契约的程序

改契约，要先在决策记录里写清两件事：

1. 上层为什么做不到，或者要付出[取舍顺序](kb-extending.md#取舍顺序)里的哪一种代价。
2. 推导测试的结果：按[推导测试的做法](#推导测试的做法)出新题，并通过。

### 不算改契约

- 修 bug。契约里写的行为不算 bug。
- 调内部的常量：没在上面列出的常量都是内部常量，例如 `WATCH_BUFFER_MAX`、`MODEL_RETRIES`、`STEPS_PER_TURN`。`IMAGES_PER_REQUEST` 和每批省略的张数也是；调大前者之前，先按上面重算请求上界。
- 放宽上面写明可以放宽的入口条件。
- 跟着 pi-ai 改适配，消息 JSON 不变时。
- 不改接口的性能优化，包括加索引。索引由 `openDb` 每次打开时用 `CREATE INDEX IF NOT EXISTS` 补上，不提高 `SCHEMA_VERSION`。对 `state_json` 的表达式索引也一样。
- 调旧段简略视图的内部部分：每行怎么写、截多少、怎么取、省略行的文字、`BRIEF_MAX_BYTES` 和几个每行上限的值（[D103](kb-decisions.md#d103-换段时带上旧段的简略视图)）。
- 调快到阈值的提醒的 `NEAR_RATIO` 和措辞（[D113](kb-decisions.md#d113-快到换段阈值时提醒模型)）。D116 把比例从 0.95 调到 0.9、措辞改短，是随新段第一条的改动一起做的，不是靠这一条。
- `ps` 和 `self` 随进程数变慢：`self` 要数空闲的子进程，仍然读全部记录。真的变慢时加索引、改查询。

### 推导测试的做法

推导测试检验文档，不检验代码：只读文档的 Agent，能不能把一个文档没写过的新功能放对地方。第一次是冻结前的最后一步，以后改契约、重测时都照这个做法。

**出题的时机**

- 文档改完、提交，记下提交号，然后再出题。这样文档不会照着题目写。
- 测试时，受试者读的就是记下的那个提交，只多决策记录里 sha256 那一行。
- 出题以后要改文档，这批题作废，改完重新出题。

**题目的要求**

- 写定 5 个功能、每个的正确落点和理由、评分标准。
- 每道题写明本机的使用情况：这个功能和它的各个部分，用没用过、用过几次。受试者查不到会话记录，取舍顺序的第 2 条和第 4 条第 2 支都靠它。使用情况按全部 `.piweb` 目录统计（[D54](kb-decisions.md#d54-使用数据重核)）。
- 题目只出受试者的文件清单里没给过落点的功能。凡是文件清单里的文档写过落点的，都算给过：设计稿第 5、6、8 节（搬走以后，是接手它们的页）、kb-extending 的方向表、决策记录、kb-piweb-lessons、mvp.md 的“MVP 不做”。以前推导测试的题目也算。
- 每次测试都出新题。没通过以后的重测、改契约，都一样。

**题目放哪里**

- 写定的文件放在仓库外。决策记录里先只记它的 sha256。
- 测完再把题目、答卷、判分和结论并进决策记录。并进以后，这些题就作废。

**受试者**

- 受试者是 Claude Code 的子 Agent，Sonnet 和 Haiku 各答一次。不经 tau，不用 pi 的凭据。
- 子 Agent 只给 Read、Grep、Glob，不给 Bash。
- 读取只放行仓库目录：写定的题目和历次审阅的记录都在仓库外。
- 给它的提示只有题目、本机使用情况和文件清单：AGENTS.md、INDEX 和它们链接的文档。

**通过线**

- 每个功能的关键点全对才算推对。
- Sonnet 和 Haiku 都把 5 题全部推对，才算通过。
- 通过线不随题目改。

## 决策

- 契约的范围、不变量合成一张表：[D26](kb-decisions.md#d26-内核-v2-的方向和准入原则)。
- v2 的来由、六个缺口：[D47](kb-decisions.md#d47-v2-的来由六个缺口和-v1v2-的对照)；文档估算和需求来源：[D48](kb-decisions.md#d48-量-image_tokens-的文档估算和思考级别重试的需求来源)。
- 为什么冻结，以及冻结的判据是推导测试：[D26](kb-decisions.md#d26-内核-v2-的方向和准入原则)、[D28](kb-decisions.md#d28-v2-的原语)。
- 推导测试的记录：[D55](kb-decisions.md#d55-推导测试第一次)、[D56](kb-decisions.md#d56-推导测试第二次)没通过，[D57](kb-decisions.md#d57-推导测试第三次)通过，契约从那里起冻结。为 D59 改契约做的：[D60](kb-decisions.md#d60-推导测试第四次)、[D61](kb-decisions.md#d61-推导测试第五次)、[D62](kb-decisions.md#d62-推导测试第六次)没通过，用户决定不等通过就合并（D59 的破例）。为 D64 改契约做的：[D65](kb-decisions.md#d65-推导测试第七次)、[D66](kb-decisions.md#d66-推导测试第八次)没通过，[D67](kb-decisions.md#d67-推导测试第九次)通过。
- 删除原语是冻结以后第一次改契约，见 [D59](kb-decisions.md#d59-删除原语旧段和空闲进程)。第二次是内核的四类自由度，见 [D64](kb-decisions.md#d64-内核的自由度给上层事实对称的控制和可组合的动作)，它也改了目标 4。第三次是会话配置、上下文文件和 `backup`，见 [D71](kb-decisions.md#d71-会话配置reconfigure会话快照可改)、[D72](kb-decisions.md#d72-上下文文件开段重读)、[D73](kb-decisions.md#d73-backup-请求)，它改了不变量 6，给不变量 9 加了一个例外；推导测试见 D75。迁移的规矩是 [D74](kb-decisions.md#d74-迁移的规矩)，不改契约。第四次是记忆视图改成索引，见 [D81](kb-decisions.md#d81-记忆视图改成索引键更新日期字节数摘要)（第一次真迁移），它改了表结构和视图格式；推导测试的受试者换成 deepseek-v4.1-flash，通过，有一处保留，记在 D81 末尾。第五次是加内置工具 `memory_edit`，见 [D89](kb-decisions.md#d89-memory_edit记忆工具的另一半只换一段不重发整个值)：它给内置工具的名单加一个，`Memory` 接口、表、线协议都不变。第六次是 bash 接管后台命令，见 [D90](kb-decisions.md#d90-bash-接管后台命令先等没跑完转后台输出写文件跑完寄信)：bash 的超时语义和 `timeout` 的含义变了（先等，到时间转后台，不再结束命令），内核首次写 `~/.tau/extras/`，新增 `src/tools/notify.ts`，工具描述变了；类型、表、线协议、工具名字都不变。第七次是换段时带上旧段的简略视图，见 [D103](kb-decisions.md#d103-换段时带上旧段的简略视图)：新段第一条多一块，`tau` 多一个可选键 `brief`，多两句固定文字，`HANDOFF_INSTRUCTION` 多两项（`HANDOFF_REQUEST_MAX_BYTES` 跟着变，重算启动检查）；表、线协议、工具名字都不变。第八次是 bash 前台等待时有信排队，最多再等 1 秒就转后台，见 [D104](kb-decisions.md#d104-bash-前台等待时有信排队最多再等-1-秒就转后台)：多一个常量 `HURRY_MS`、一个纯函数 `hurried(p)`、执行器多一个控制 `hurry`，转后台的结果在固定的一段前多一行，bash 的工具描述多一句（重算启动检查）；类型、表、线协议、工具名字、`self` 的字段、固定的一段都不变。第九次是模型补充文件，见 [D105](kb-decisions.md#d105-模型补充文件copilot-的模型列表跟着账号走)：内核多读一种文件 `~/.tau/models/<provider>.json`，给模型目录补模型、改模型；多一个入口条件 `MODELS_FILE_MAX_BYTES`；不变量 9 里 `spawn` 多读一个文件；类型、表、线协议、CLI、工具名字都不变。第十次是同样的错误连续出现时请求末尾加提示，见 [D108](kb-decisions.md#d108-同样的错误连续出现时提醒模型换做法)：新增 `src/kernel/loop.ts`，`buildContext` 多一支不入库的提示，换段阈值证明多一句；类型、表、线协议、工具名字都不变；用户拍板不做推导测试。第十二次是交接请求最后一次重发时放宽，见 [D110](kb-decisions.md#d110-交接请求的最后一次重发写了说明又只调-handoff-也收下)：回复写了说明、调用全是 `handoff`（或把说明写进 `handoff` 的参数）时，最后一次重发收下，调用不执行；只动 D92 那一行里“没写出说明”的定义，固定文字、`HANDOFF_REQUEST_MAX_BYTES`、启动检查的量、类型、表、线协议都不变；用户原话“刹车放内核，改契约，直接做，减少流程，干事情”，不做推导测试。第十一次是弱模型兜底里的工具名解析，见 [D109](kb-decisions.md#d109-弱模型兜底意图唯一就照做结果里说一句)：同步副作用表里“不认识的工具”的范围变小、拒绝文字变了，`self.bgJobs` 的派生认解析后的名字，`handoff` 也解析所以换段的触发 `handoffRequested` 经 `findTool` 判断；类型、表、线协议、工具名字都不变；用户拍板不做推导测试。第十三次是预设、工作目录与记忆库解耦，见 [D112](kb-decisions.md#d112-预设工作目录与记忆库解耦自由组合长期-agent)：`PresetSnapshot` 和 `ProcessView` 加可选 `memory`，预设文件的 `workdir` 改为可选、新增可选 `memory`，`check` 允许省略 `workdir` 的通用预设返回 `workdir: ""`，线协议 `start`/`check`/`fork`/`reconfigure.fields` 加可选 `memory`、`fork` 加可选 `workdir`，`spawn` 加可选 `memory` 并继承父进程 `workdir`，`observe` 的 `siblings` 按记忆库分组，`checkPresetId` 拒绝空白和控制字符；表结构和内置工具名字不变；用户确认推荐方案直接落地，不做推导测试。第十四次是快到换段阈值时提醒模型，见 [D113](kb-decisions.md#d113-快到换段阈值时提醒模型)：`tau` 多一个可选键 `near`，`continueTurn` 多一条写提醒的规则，换段携带和 `finalReply` 跳过它，阈值证明多一句；工具描述、`HANDOFF_INSTRUCTION`、参与启动检查的量、表、线协议、工具名字都不变；推导测试没做，用户选了直接实现。第十五次是新段第一条带用户原话块，见 [D116](kb-decisions.md#d116-新段第一条带用户原话块交接指令改短提醒线-09)：新段第一条的固定文字变了（`HANDOFF_HEADER` 换了，新增 `USERS_TITLE`、`HANDOFF_FINAL`），第一条依次是用户原话块、简略视图、交接说明块、带过去的信、最后一行；`tau` 多三个可选键 `note`、`users`、`usersOmitted`；`HANDOFF_INSTRUCTION` 改短（`HANDOFF_REQUEST_MAX_BYTES` 从 671 变成 618，已用库里全部进程的快照和全部预设重算启动检查，全部通过）；提醒线从阈值的 95% 改成 90%，提醒措辞改短；类型、表、线协议、工具名字都不变；用户拍板“合进主线”，不做推导测试。
- 第十六次是任务，见 [D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)：换掉 D90 的后台命令。不变量 2、5 各加一句；输入从 5 种变 7 种（`jobResult`、`jobStop`）；`Process.jobs`、`Turn.notices`、工具结果的 `job`、段里消息 `tau` 的 `jobs` 和 `job`（`job` 里的 `own` 是第 6 步审阅时补的）、投影的 `self.jobs`（`self.bgJobs` 删掉）和阶段的 `n`；内置工具加 `job_wait`、`job_stop`；线协议加 `job_stop`，`remove` 多一个拒绝条件；任务文件的目录和文件名进契约；执行器多一件事“看任务”；`bash` 的工具描述变了（重算启动检查）。删掉的：claim 文件、`src/tools/notify.ts`、“转入后台”的固定段和完成信。表结构、3 个阶段、回信的规则、`Sender` 和 `Letter`、`HURRY_MS`、CLI 的 v1 命令、环境变量都不变。
- 常量的状态（已定、暂定）只写在 [kb-kernel 的常量](kb-kernel.md#常量)的表里，这里不重复。
- 常量的出处：`IMAGE_TOKENS` 见 [D42](kb-decisions.md#d42-第-6-步量-image_tokens核实收图片)；图片的其余常量和 `HOPS_MAX` 见 [kb-kernel 的常量](kb-kernel.md#常量)和 [kb-service 的图片](kb-service.md#图片)；`MESSAGE_MAX_BYTES` 见 [D22](kb-decisions.md#d22-换段阈值用量估算和记忆上限)；工具定义的两个上限见 [kb-tools 的工具定义](kb-tools.md#工具定义)。
- `WATCH_BUFFER_MAX`、`MODEL_RETRIES` 和 OAuth 订阅（[D83](kb-decisions.md#d83-tau-自己的凭据文件读写支持-oauth不再用-pi-的)，凭据文件不在契约清单里）：[未确认的默认值](kb-decisions.md#未确认的默认值)。

## 认知模型

判断一个改动算不算改契约，按顺序问四个问题：

1. 它动的是[入口条件](#契约清单)里写明可以放宽的量吗？是，先按[入口条件的松紧](#契约清单)做完检查，再在决策记录写理由，不算改契约。这一问是第 2 问的例外，先问它。
2. 它动的东西，在上面的契约清单里吗？在，就是改契约。
3. 它动的是[参与启动检查的量](#参与启动检查的量)吗？是，先用现有的预设和库里全部进程的快照重算启动检查。有不通过的，按改契约处理。
4. 它是内部常量、修 bug、适配 pi-ai 或不改接口的性能优化吗？是，不算。调大 `IMAGES_PER_REQUEST` 之前，先重算请求上界。

拿不准的，按改契约处理：先写决策记录，再做推导测试。

## 投影与命令

本页不新增状态，不新增命令。契约清单里的投影字段和 CLI 的命令，见 [kb-kernel 的投影与命令](kb-kernel.md#投影与命令)和 [kb-service 的 CLI](kb-service.md#clisrcclimaints)。

## 入口

没有源码。契约靠这些测试守住，它们都在[完成门槛](../AGENTS.md#完成门槛)里：

- `npm test` 里的 import 扫描：纯函数层只导入 kernel 内部的文件（[kb-kernel](kb-kernel.md#入口)）。
- 随机序列、崩溃注入、长跑测试：[kb-kernel](kb-kernel.md#入口)、[kb-executor](kb-executor.md#入口)。
- 服务测试：线协议和 CLI 的行为（[kb-service](kb-service.md#入口)）。

## 坑点

- **契约清单里的常量和快照里的量，不是一回事。** 会话快照是进程出生时由预设读成的，之后只经 `reconfigure` 改；启动检查用到的常量从代码现取（见[参与启动检查的量](#参与启动检查的量)）。改常量会让已经启动的进程跟着变。
- **“放宽不算改契约”有边界。** 只有上面逐条写明的量可以放宽。没写明的入口条件，收紧和放宽都算改契约。
- **推导测试的题目不能留在仓库里。** 受试者能读到，下次就不准了。

### 风险表

| 风险 | 对策 |
|---|---|
| 一次设计多个原语，抽象设计错 | 推导测试；按[执行清单](../docs/plan/kernel-v2-checklist.md)逐个实现 |
| 库越长越大：内核不自己删；上层不清理，库照样一直长 | 上层用三个删除原语定清理策略（[D59](kb-decisions.md#d59-删除原语旧段和空闲进程)）。`sweep` 扫全库，期间服务停着。库文件不缩小：删掉的页被新数据复用，要缩小就停服务做 `VACUUM` |
| 安全点投递改变了模型看到的消息形状 | 第 3 步核实在用的模型（[D34](kb-decisions.md#d34-第-3-步真模型核实)），第 7 步再核实带图的工具结果（[D45](kb-decisions.md#d45-第-7-步带图的工具结果的真模型核实)）。换到没核实过的模型，按 [kb-executor 的坑点](kb-executor.md#坑点)核实 |
| `spawn` 的扇出没有上限，进程和花费暴涨 | 跳数只挡循环。只给需要的预设 `agents` 和能运行命令的工具。上层用 `watch` 和 `stop` 尽力而为地停，只能数在运行的后代；本机没出现过失控，Pi Web 的上限只触发过 4 次，都挡在一次有意的大扇出上（[kb-extras](kb-extras.md#pi-web-的功能在-v2-上的做法)） |
| 子预设没有 `agents`，递归也不一定停 | 子预设没有 `agents`，也不能运行它控制的命令时，递归才在它这一层停住。bash、运行模型所给脚本的工具定义（如 codemode）、命令里调用 `tau` 的工具定义、在结果里声明 `spawn` 的工具定义（D64）、运行它能用 `write` 或 `edit` 改的文件的工具定义（如 `npm test`），都能运行 `tau start`，建出不挂在树上的进程 |
| 子进程的模型调用卡住，父进程永远等不到回信 | 模型调用没有超时，这是 v1 已有的行为。用户用 `tau stop` 停掉子进程，父进程收到“被停止”的回信 |
| `spawn` 在事务里读文件。工作目录在网络路径上时，查目录可能卡住几十秒，期间所有进程都等着 | 预设的工作目录用本机路径 |
| 图片文件头完好、数据损坏，进段后每次调用模型都失败 | 用 `history` 读出，再 `start` 一个新进程 |
| `IMAGE_TOKENS` 低于真实值，阈值证明不成立 | 在在用的模型上量（[D42](kb-decisions.md#d42-第-6-步量-image_tokens核实收图片)）；换成没量过的模型先量（用户没许真调用的模型的例外，见 [kb-executor 的坑点](kb-executor.md#坑点)） |
| 目录写着收图片，接口却拒绝 | 第 6 步核实过（[D42](kb-decisions.md#d42-第-6-步量-image_tokens核实收图片)、[D45](kb-decisions.md#d45-第-7-步带图的工具结果的真模型核实)）：在用的模型都没有被拒。换到没核实过的模型或类型，按 [kb-executor 的坑点](kb-executor.md#坑点)核实 |
| 64K 窗口的预设收图片，带图的信赶上换段时图会丢 | [kb-kernel 的坑点](kb-kernel.md#坑点) |
| 固定部分离阈值不到一份交接说明 | 交接以后的检查：每封信只交接一次就出错，报出各部分的数字。卡住的进程用 `reconfigure` 换成缩小了提示词或工具定义的配置、或者大窗口的模型：下一次交接按待换配置检查，通过就换过去（[D71](kb-decisions.md#d71-会话配置reconfigure会话快照可改)）。也可以新启动一个进程。记忆占得多时，可以先用同一预设的另一个进程删掉一些记忆，下一次交接用新的记忆视图 |
| 旧版本不能读新信箱：库里有 `reconfigure` 输入时，换回没有它的旧版本，旧版本不认这种输入，信箱会卡住 | 不降级。真要降级，先停服务，确认 `mailbox` 的 `input_json` 里没有 `reconfigure`（[D71](kb-decisions.md#d71-会话配置reconfigure会话快照可改)）。D71 到 D73 只加可选键，没升 `SCHEMA_VERSION`，所以旧版本不会因为版本号拒绝打开：库能打开，不代表旧版本认得里面的新输入（[D74](kb-decisions.md#d74-迁移的规矩)） |
| pi-ai 的重试只覆盖拿到成功的响应之前的错误 | 流式输出中途的错误，由内核重发，连续最多 `RETRIES_PER_REPLY` 次，用完本轮出错结束（D92）。`error` 重发不分原因，鉴权失败这类必然重复的也会多发几次 |
| 预算路径上回答只剩 1,024 | 算法见 [kb-executor 的调用模型](kb-executor.md#调用模型actionsts)；换模型时先算 |
| 工具定义的 schema 内层不合法，进程第一次调用模型就失败 | 改文件，`start` 新进程。上层的中转生成定义时负责规整 schema |
| 工具定义存在每个 `state_json` 里，`self` 和 `ps` 变慢 | 定义有大小上限；真的变慢时加表达式索引 |
| 旧版本不认信箱里的 `jobResult`、`jobStop`：换回旧版本，信箱会卡住 | 不降级（同 `reconfigure` 那一行，[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)） |
| 锁一直说不清的任务（比如锁文件的权限被改了）永远判成在跑：`job_stop` 结束不了它，进程删不掉 | 有意的取舍：“没留下退出码”一旦报给内核就收不回来，不能靠猜。人去修好权限或删掉任务文件，下一次判定自己纠正（[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)） |
| 结束任务时，故意脱离的原生进程杀不到（父进程已经退出、自己又不在 msys 进程组里，比如 `cmd /c start /b` 起的常驻服务）；结束一次约 1 秒 | 结束进程是先冻住、等不再有新的子孙、再一起杀，只杀能按父子关系或进程组认出来的；脱离的要人自己结束（[kb-tools 的结束进程](kb-tools.md#结束进程)、[D117](kb-decisions.md#d117-任务命令从出生就是任务内核记住它结果走运行循环回来)） |
| `tau.cmd` 把正文里的 `&` 当成命令 | 外部程序直接连管道；bash 里用 `tau` 脚本；计划任务直接运行 node |
| 代码量超出预期 | 每步完成时校准；超出预算（数字只写在 [AGENTS.md](../AGENTS.md#小而硬规矩)）先停下来复查设计 |

## 关联模块

- [AGENTS.md](../AGENTS.md)：摘要和改契约的程序。
- [kb-extending.md](kb-extending.md)：取舍顺序，按本页的不变量判断。
- [kb-kernel.md](kb-kernel.md)、[kb-store.md](kb-store.md)、[kb-executor.md](kb-executor.md)、[kb-tools.md](kb-tools.md)、[kb-service.md](kb-service.md)：契约清单里每一项的定义。
- [kb-decisions.md](kb-decisions.md)：改契约先写在这里；推导测试的题目和结论也并进这里。
